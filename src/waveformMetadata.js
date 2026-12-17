'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/**
 * Pure-JS zero-dependency LZ4 raw block decompressor (for FST_BL_HIER_LZ4 blocks).
 */
function decompressLz4Block(src, uncompressedSize) {
  const dst = Buffer.alloc(uncompressedSize);
  let i = 0;
  let o = 0;
  while (i < src.length && o < uncompressedSize) {
    const token = src[i++];
    let litLen = token >> 4;
    if (litLen === 15) {
      let b;
      do {
        b = src[i++];
        litLen += b;
      } while (b === 255 && i < src.length);
    }
    src.copy(dst, o, i, i + litLen);
    i += litLen;
    o += litLen;
    if (i >= src.length || o >= uncompressedSize) break;

    const offset = src[i] | (src[i + 1] << 8);
    i += 2;
    if (offset === 0 || offset > o) break;

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let b;
      do {
        b = src[i++];
        matchLen += b;
      } while (b === 255 && i < src.length);
    }
    for (let m = 0; m < matchLen && o < uncompressedSize; m++) {
      dst[o] = dst[o - offset];
      o++;
    }
  }
  return dst.subarray(0, o);
}

function readUleb128(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return { value: result, nextOffset: pos };
}

function readCString(buf, offset) {
  let end = buf.indexOf(0, offset);
  if (end === -1) end = buf.length;
  return { str: buf.subarray(offset, end).toString('utf8'), nextOffset: Math.min(buf.length, end + 1) };
}

function formatFstTimescale(exp) {
  const map = {
    '2': '100s', '1': '10s', '0': '1s',
    '-1': '100ms', '-2': '10ms', '-3': '1ms',
    '-4': '100us', '-5': '10us', '-6': '1us',
    '-7': '100ns', '-8': '10ns', '-9': '1ns',
    '-10': '100ps', '-11': '10ps', '-12': '1ps',
    '-13': '100fs', '-14': '10fs', '-15': '1fs'
  };
  return map[String(exp)] || `10^${exp}s`;
}

/**
 * Parse a VCD file's metadata header and tail timestamp without loading the whole dump into memory.
 */
function parseVcdMetadata(filePath, { scopeFilter = '', signalPattern = '', maxSignals = 200 } = {}) {
  const abs = path.resolve(filePath);
  const stat = fs.statSync(abs);
  const fd = fs.openSync(abs, 'r');
  try {
    // Read header up to 2 MiB (plenty for $enddefinitions)
    const headLen = Math.min(stat.size, 2 * 1024 * 1024);
    const headBuf = Buffer.alloc(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);
    const headText = headBuf.toString('utf8');
    const endDefIdx = headText.indexOf('$enddefinitions');
    const header = endDefIdx >= 0 ? headText.slice(0, endDefIdx) : headText;

    const timescaleM = header.match(/\$timescale\s+([\s\S]*?)\s+\$end/i);
    const dateM = header.match(/\$date\s+([\s\S]*?)\s+\$end/i);
    const versionM = header.match(/\$version\s+([\s\S]*?)\s+\$end/i);

    const scopeStack = [];
    const scopeMap = new Map(); // path -> { path, type, signals: [] }
    let totalSignals = 0;
    let keptSignals = 0;
    const sigRe = signalPattern ? new RegExp(signalPattern, 'i') : null;

    const tokenRe = /\$scope\s+(\S+)\s+(\S+)\s+\$end|\$upscope\s+\$end|\$var\s+(\S+)\s+(\d+)\s+(\S+)\s+([^\n$]+?)\s+\$end/gi;
    let m;
    while ((m = tokenRe.exec(header)) !== null) {
      if (m[1]) {
        const sType = m[1];
        const sName = m[2];
        scopeStack.push(sName);
        const sPath = scopeStack.join('.');
        if (!scopeMap.has(sPath)) {
          scopeMap.set(sPath, { path: sPath, type: sType, signals: [] });
        }
      } else if (m[0].toLowerCase().startsWith('$upscope')) {
        scopeStack.pop();
      } else if (m[3]) {
        totalSignals++;
        const varType = m[3];
        const width = parseInt(m[4], 10);
        const name = m[6].trim();
        const sPath = scopeStack.join('.') || '<root>';
        if (scopeFilter && !sPath.toLowerCase().includes(scopeFilter.toLowerCase())) continue;
        if (sigRe && !sigRe.test(`${sPath}.${name}`)) continue;
        if (keptSignals < maxSignals) {
          if (!scopeMap.has(sPath)) scopeMap.set(sPath, { path: sPath, type: 'module', signals: [] });
          scopeMap.get(sPath).signals.push({ name, width, varType });
          keptSignals++;
        }
      }
    }

    // Read tail 64 KiB to find the last `#<timestamp>`
    const tailLen = Math.min(stat.size, 64 * 1024);
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen));
    const tailText = tailBuf.toString('utf8');
    let endTime = '0';
    const tsMatches = tailText.match(/(?:^|\n)#(\d+)/g);
    if (tsMatches && tsMatches.length > 0) {
      endTime = tsMatches[tsMatches.length - 1].replace(/[^0-9]/g, '');
    }

    const scopes = Array.from(scopeMap.values()).filter(s => s.signals.length > 0 || !scopeFilter);
    return {
      path: abs,
      format: 'vcd',
      sizeBytes: stat.size,
      timescale: timescaleM ? timescaleM[1].replace(/\s+/g, ' ').trim() : 'unknown',
      timeRange: { start: '0', end: endTime },
      writer: versionM ? versionM[1].replace(/\s+/g, ' ').trim() : undefined,
      date: dateM ? dateM[1].replace(/\s+/g, ' ').trim() : undefined,
      scopeCount: scopeMap.size,
      totalSignals,
      truncated: totalSignals > keptSignals,
      scopes
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Parse binary FST header & hierarchy metadata (supports raw, GZip, and LZ4 hierarchy blocks)
 * without requiring Python or native C++ addons.
 */
function parseFstMetadata(filePath, { scopeFilter = '', signalPattern = '', maxSignals = 200 } = {}) {
  const abs = path.resolve(filePath);
  const stat = fs.statSync(abs);
  const fd = fs.openSync(abs, 'r');
  try {
    const hdrMeta = Buffer.alloc(9);
    const readBytes = fs.readSync(fd, hdrMeta, 0, 9, 0);
    if (readBytes < 9 || hdrMeta[0] !== 0) {
      throw new Error('Invalid FST file: missing FST_BL_HDR block at offset 0.');
    }

    const hdrLen = Number(hdrMeta.readBigUInt64BE(1));
    const hdrBodyLen = Math.max(0, hdrLen - 8);
    const hdrBuf = Buffer.alloc(hdrBodyLen);
    fs.readSync(fd, hdrBuf, 0, hdrBodyLen, 9);

    const startTime = hdrBodyLen >= 8 ? hdrBuf.readBigUInt64BE(0).toString() : '0';
    const endTime = hdrBodyLen >= 16 ? hdrBuf.readBigUInt64BE(8).toString() : '0';
    const numScopes = hdrBodyLen >= 40 ? Number(hdrBuf.readBigUInt64BE(32)) : 0;
    const numVars = hdrBodyLen >= 48 ? Number(hdrBuf.readBigUInt64BE(40)) : 0;
    const timescaleExp = hdrBodyLen >= 65 ? hdrBuf.readInt8(64) : -9;
    const writer = hdrBodyLen >= 193 ? hdrBuf.subarray(65, 193).toString('utf8').replace(/\0+$/, '').trim() : undefined;
    const date = hdrBodyLen >= 219 ? hdrBuf.subarray(193, 219).toString('utf8').replace(/\0+$/, '').trim() : undefined;
    const timezero = hdrBodyLen >= 321 ? hdrBuf.readBigInt64BE(313).toString() : undefined;

    // Walk TLV blocks to locate hierarchy block
    let hierBuf = null;
    let offset = 1 + hdrLen;
    const blkHdr = Buffer.alloc(9);
    while (offset + 9 <= stat.size) {
      if (fs.readSync(fd, blkHdr, 0, 9, offset) < 9) break;
      const bType = blkHdr[0];
      const bLen = Number(blkHdr.readBigUInt64BE(1));
      if (bLen < 8 || offset + 1 + bLen > stat.size) break;
      const bodyOffset = offset + 9;
      const bodyLen = bLen - 8;

      if (bType === 4 || bType === 6 || bType === 7) {
        const raw = Buffer.alloc(bodyLen);
        fs.readSync(fd, raw, 0, bodyLen, bodyOffset);
        try {
          if (bType === 4) {
            hierBuf = zlib.gunzipSync(raw);
          } else if (bType === 6 && bodyLen > 8) {
            const uncompLen = Number(raw.readBigUInt64BE(0));
            hierBuf = decompressLz4Block(raw.subarray(8), uncompLen);
          } else if (bType === 7 && bodyLen > 16) {
            const uncompLen = Number(raw.readBigUInt64BE(0));
            hierBuf = decompressLz4Block(raw.subarray(16), uncompLen);
          }
        } catch (_) {}
        if (hierBuf) break;
      }
      offset += 1 + bLen;
    }

    const scopeMap = new Map();
    let totalSignals = 0;
    let keptSignals = 0;
    if (hierBuf) {
      const sigRe = signalPattern ? new RegExp(signalPattern, 'i') : null;
      const scopeStack = [];
      let pos = 0;
      while (pos < hierBuf.length) {
        const tag = hierBuf[pos++];
        if (tag === 254) { // FST_ST_VCD_SCOPE
          if (pos >= hierBuf.length) break;
          const sType = hierBuf[pos++];
          const nameInfo = readCString(hierBuf, pos);
          pos = nameInfo.nextOffset;
          const compInfo = readCString(hierBuf, pos);
          pos = compInfo.nextOffset;
          scopeStack.push(nameInfo.str);
          const sPath = scopeStack.join('.');
          if (!scopeMap.has(sPath)) scopeMap.set(sPath, { path: sPath, type: `scope_${sType}`, signals: [] });
        } else if (tag === 255) { // FST_ST_VCD_UPSCOPE
          scopeStack.pop();
        } else if (tag <= 27) { // FST_VT_*
          if (pos >= hierBuf.length) break;
          const dir = hierBuf[pos++];
          const nameInfo = readCString(hierBuf, pos);
          pos = nameInfo.nextOffset;
          const lenInfo = readUleb128(hierBuf, pos);
          pos = lenInfo.nextOffset;
          const aliasInfo = readUleb128(hierBuf, pos);
          void aliasInfo;
          pos = aliasInfo.nextOffset;
          totalSignals++;
          const sPath = scopeStack.join('.') || '<root>';
          if (scopeFilter && !sPath.toLowerCase().includes(scopeFilter.toLowerCase())) continue;
          if (sigRe && !sigRe.test(`${sPath}.${nameInfo.str}`)) continue;
          if (keptSignals < maxSignals) {
            if (!scopeMap.has(sPath)) scopeMap.set(sPath, { path: sPath, type: 'module', signals: [] });
            const dirMap = { 0: 'implicit', 1: 'input', 2: 'output', 3: 'inout', 4: 'buffer', 5: 'linkage' };
            scopeMap.get(sPath).signals.push({
              name: nameInfo.str,
              width: lenInfo.value,
              varType: `vt_${tag}`,
              direction: dirMap[dir]
            });
            keptSignals++;
          }
        } else {
          break;
        }
      }
    }

    const scopes = Array.from(scopeMap.values()).filter(s => s.signals.length > 0 || !scopeFilter);
    return {
      path: abs,
      format: 'fst',
      sizeBytes: stat.size,
      timescale: formatFstTimescale(timescaleExp),
      timeRange: { start: startTime, end: endTime, ...(timezero !== undefined ? { timezero } : {}) },
      writer: writer || undefined,
      date: date || undefined,
      scopeCount: scopeMap.size || numScopes,
      totalSignals: totalSignals || numVars,
      truncated: (totalSignals || numVars) > keptSignals,
      scopes
    };
  } finally {
    fs.closeSync(fd);
  }
}

function queryWaveformMetadata(filePath, options = {}) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.vcd') return parseVcdMetadata(filePath, options);
  if (ext === '.fst') return parseFstMetadata(filePath, options);
  throw new Error(`Unsupported waveform format '${ext}'. Supported formats: .vcd, .fst`);
}

module.exports = {
  decompressLz4Block,
  formatFstTimescale,
  parseVcdMetadata,
  parseFstMetadata,
  queryWaveformMetadata
};
