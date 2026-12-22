'use strict';

const fs = require('fs');
const path = require('path');

function isClockOrResetNet(name) {
  return /(^|[._])(clk|clock|rst|reset|arst|srst)([._0-9a-z]*)$/i.test(name || '');
}

function stripVhdlCommentsPreserveLines(text) {
  return text.replace(/--[^\r\n]*/g, (m) => ' '.repeat(m.length));
}

function offsetToLineCol(text, offset) {
  const before = text.slice(0, Math.max(0, offset));
  const lines = before.split('\n');
  return { line: lines.length, col: lines[lines.length - 1].length + 1 };
}

function makeSrc(file, line, col) {
  const l = line || 1;
  const c = col || 1;
  return [{ file: path.resolve(file), startLine: l, startCol: c, endLine: l, endCol: c }];
}

function parseVhdlWidth(typeStr) {
  if (!typeStr) return 1;
  const m = typeStr.match(/\(\s*(\d+)\s+(?:downto|to)\s+(\d+)\s*\)/i);
  if (m) return Math.abs(parseInt(m[1], 10) - parseInt(m[2], 10)) + 1;
  return 1;
}

/**
 * Find matching closing parenthesis starting from index of '('.
 */
function findMatchingParen(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Parse a VHDL port(...) clause into [{ name, direction, width }].
 */
function parsePortClause(portBody) {
  const ports = [];
  if (!portBody) return ports;
  // Split by ';' at paren depth 0
  const decls = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < portBody.length; i++) {
    const ch = portBody[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ';' && depth === 0) {
      decls.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) decls.push(cur);

  for (const decl of decls) {
    const m = decl.match(/^\s*([A-Za-z0-9_,\s]+?)\s*:\s*(in|out|inout|buffer)\b\s*([\s\S]*)$/i);
    if (!m) continue;
    const names = m[1].split(',').map(s => s.trim()).filter(Boolean);
    const rawDir = m[2].toLowerCase();
    const direction = rawDir === 'out' || rawDir === 'buffer' ? 'output' : rawDir === 'inout' ? 'inout' : 'input';
    const width = parseVhdlWidth(m[3]);
    for (const name of names) {
      ports.push({ name, direction, width });
    }
  }
  return ports;
}

/**
 * Index entity and component declarations across project VHDL files so we know
 * port directions, widths, and entity source locations for drill-down.
 */
function indexVhdlEntities(files) {
  const entities = new Map(); // lowerName -> { name, file, line, col, ports: Map(lowerPort -> {name, direction, width}) }
  const components = new Map();

  for (const file of files) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    const clean = stripVhdlCommentsPreserveLines(raw);

    const entRe = /\bentity\s+([A-Za-z_][A-Za-z0-9_]*)\s+is\b([\s\S]*?)\bend\s+(?:entity\s+)?(?:\1\s*)?;/gi;
    let em;
    while ((em = entRe.exec(clean)) !== null) {
      const name = em[1];
      const body = em[2];
      const pos = offsetToLineCol(clean, em.index);
      const portMap = new Map();
      const pm = body.match(/\bport\s*\(/i);
      if (pm) {
        const openIdx = pm.index + pm[0].length - 1;
        const closeIdx = findMatchingParen(body, openIdx);
        if (closeIdx > openIdx) {
          for (const p of parsePortClause(body.slice(openIdx + 1, closeIdx))) {
            portMap.set(p.name.toLowerCase(), p);
          }
        }
      }
      entities.set(name.toLowerCase(), {
        name,
        file: path.resolve(file),
        line: pos.line,
        col: pos.col,
        ports: portMap
      });
    }

    const compRe = /\bcomponent\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:is\s+)?([\s\S]*?)\bend\s+component\b(?:\s+\1)?\s*;/gi;
    let cm;
    while ((cm = compRe.exec(clean)) !== null) {
      const name = cm[1];
      const body = cm[2];
      const portMap = new Map();
      const pm = body.match(/\bport\s*\(/i);
      if (pm) {
        const openIdx = pm.index + pm[0].length - 1;
        const closeIdx = findMatchingParen(body, openIdx);
        if (closeIdx > openIdx) {
          for (const p of parsePortClause(body.slice(openIdx + 1, closeIdx))) {
            portMap.set(p.name.toLowerCase(), p);
          }
        }
      }
      if (!components.has(name.toLowerCase())) {
        components.set(name.toLowerCase(), { name, ports: portMap });
      }
    }
  }

  return { entities, components };
}

/**
 * Parse a `port map ( ... )` body into [{ formal, actuals: [sigName] }].
 */
function parsePortMapEntries(mapBody) {
  const entries = [];
  if (!mapBody) return entries;
  const items = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < mapBody.length; i++) {
    const ch = mapBody[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      items.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(cur);

  items.forEach((rawItem, idx) => {
    const item = rawItem.trim();
    if (!item) return;
    const arrowIdx = item.indexOf('=>');
    let formal = `p${idx}`;
    let rhs = item;
    if (arrowIdx >= 0) {
      formal = item.slice(0, arrowIdx).trim().replace(/\(.*\)$/, '').trim();
      rhs = item.slice(arrowIdx + 2).trim();
    }
    if (/^open$/i.test(rhs)) return;
    // Extract base identifier(s) from rhs (ignoring string literals and VHDL keywords)
    const stripped = rhs.replace(/'[^']*'/g, ' ').replace(/"[^"]*"/g, ' ');
    const actuals = [];
    const idRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
    let m;
    while ((m = idRe.exec(stripped)) !== null) {
      const tok = m[1];
      if (/^(?:others|open|not|and|or|xor|nand|nor|xnor|to_unsigned|to_signed|std_logic_vector|unsigned|signed|integer|to_integer|resize)$/i.test(tok)) {
        continue;
      }
      if (!actuals.includes(tok)) actuals.push(tok);
    }
    entries.push({ formal, rhs, actuals });
  });
  return entries;
}

/**
 * Build a schematic graph for a non-synthesizable VHDL testbench or structural wrapper.
 * Shows instantiated DUTs/submodules (double-clickable to dive into their RTL),
 * testbench processes (clock generators, stimulus drivers, monitors), and signal nets.
 */
function elaborateVhdlTestbench({ targetFile, topModule, files, projectRoot }) {
  const absTarget = path.resolve(targetFile);
  const raw = fs.readFileSync(absTarget, 'utf8');
  const clean = stripVhdlCommentsPreserveLines(raw);
  const { entities, components } = indexVhdlEntities(files);

  const archMatch = clean.match(/\barchitecture\s+([A-Za-z_][A-Za-z0-9_]*)\s+of\s+([A-Za-z_][A-Za-z0-9_]*)\s+is\b/i);
  const effectiveTop = topModule || (archMatch && archMatch[2]) || path.parse(absTarget).name;

  // 1. Collect declared signals in the architecture declarative region
  const topVars = new Map(); // lowerName -> { name, width, src }
  const sigRe = /\bsignal\s+([A-Za-z0-9_,\s]+?)\s*:\s*([^;]+);/gi;
  let sm;
  while ((sm = sigRe.exec(clean)) !== null) {
    const pos = offsetToLineCol(clean, sm.index);
    const width = parseVhdlWidth(sm[2]);
    const names = sm[1].split(',').map(s => s.trim()).filter(Boolean);
    for (const name of names) {
      topVars.set(name.toLowerCase(), {
        name,
        width,
        src: makeSrc(absTarget, pos.line, pos.col)
      });
    }
  }

  // 2. Find entity/component instantiations with `port map (`
  const blocks = [];
  const topPorts = [];
  const nets = [];
  let netIdx = 0;

  const dutSignals = new Set(); // lowerName
  const sigEndpoints = new Map(); // lowerName -> { name, drivers: [], sinks: [] }
  const ensureSig = (rawName) => {
    const key = rawName.toLowerCase();
    let ep = sigEndpoints.get(key);
    if (!ep) {
      const v = topVars.get(key);
      ep = { name: v ? v.name : rawName, drivers: [], sinks: [] };
      sigEndpoints.set(key, ep);
    }
    return ep;
  };

  // Match `<label> : [entity <lib>.]<unit>[(arch)] [generic map (...)] port map (`
  const instRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?:entity\s+[A-Za-z_][A-Za-z0-9_]*\.|component\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(\s*[A-Za-z_][A-Za-z0-9_]*\s*\))?\s*(?:generic\s+map\s*\([\s\S]*?\)\s*)?port\s+map\s*\(/gi;
  let im;
  const seenInsts = new Set();
  while ((im = instRe.exec(clean)) !== null) {
    const instLabel = im[1];
    const unitName = im[2];
    if (/^(?:process|if|for|while|case|block|generate)$/i.test(unitName)) continue;
    if (/^(?:generic|port)$/i.test(instLabel)) continue;

    const openIdx = im.index + im[0].length - 1;
    const closeIdx = findMatchingParen(clean, openIdx);
    if (closeIdx < 0) continue;

    if (seenInsts.has(instLabel.toLowerCase())) continue;
    seenInsts.add(instLabel.toLowerCase());

    const pos = offsetToLineCol(clean, im.index);
    const mapBody = clean.slice(openIdx + 1, closeIdx);
    const entries = parsePortMapEntries(mapBody);

    const entInfo = entities.get(unitName.toLowerCase()) || null;
    const compInfo = components.get(unitName.toLowerCase()) || null;
    const portDefs = (entInfo && entInfo.ports) || (compInfo && compInfo.ports) || new Map();

    const blockId = `cell:${instLabel}`;
    const inputs = [];
    const outputs = [];

    for (const entry of entries) {
      const pDef = portDefs.get(entry.formal.toLowerCase());
      let dir = pDef ? pDef.direction : 'input';
      if (!pDef) {
        if (/(?:^|_)(out|o|tx|txd|dout|rdata|q|valid_o|ready_o|err|done|busy)$/i.test(entry.formal)) {
          dir = 'output';
        }
      }
      const firstSig = entry.actuals[0];
      const vInfo = firstSig ? topVars.get(firstSig.toLowerCase()) : null;
      const width = (pDef && pDef.width) || (vInfo && vInfo.width) || 1;
      const portObj = { name: entry.formal, direction: dir, width, bits: [] };
      if (dir === 'output') outputs.push(portObj);
      else inputs.push(portObj);

      for (const act of entry.actuals) {
        dutSignals.add(act.toLowerCase());
        const ep = ensureSig(act);
        if (dir === 'output') {
          ep.drivers.push({ nodeId: blockId, portName: entry.formal, isTopPort: false });
        } else {
          ep.sinks.push({ nodeId: blockId, portName: entry.formal, isTopPort: false });
        }
      }
    }

    blocks.push({
      id: blockId,
      name: instLabel,
      displayName: instLabel,
      type: entInfo ? entInfo.name : unitName,
      isSubmodule: true,
      symbolKind: 'submodule',
      src: makeSrc(absTarget, pos.line, pos.col),
      defSrc: entInfo ? makeSrc(entInfo.file, entInfo.line, entInfo.col)[0] : null,
      ...(entInfo ? {} : { isBlackbox: true, blackboxReason: 'missing' }),
      inputs,
      outputs
    });
  }

  if (blocks.length === 0) {
    throw new Error(`No component/entity instantiations found in VHDL file '${path.basename(absTarget)}'.`);
  }

  // 3. Extract VHDL processes interacting with DUT signals
  const procRe = /(?:([A-Za-z_][A-Za-z0-9_]*)\s*:\s*)?\bprocess\b(?:\s*\([^)]*\))?([\s\S]*?)\bend\s+process\b(?:\s+[A-Za-z_][A-Za-z0-9_]*)?\s*;/gi;
  let pm;
  let procIdx = 0;
  while ((pm = procRe.exec(clean)) !== null) {
    const pos = offsetToLineCol(clean, pm.index);
    const procLabel = pm[1] || `proc_L${pos.line}`;
    const body = pm[2];
    const beginIdx = body.search(/\bbegin\b/i);
    const stmtBody = beginIdx >= 0 ? body.slice(beginIdx + 5) : body;

    const writes = new Set();
    const reads = new Set();

    // Signal assignments: `<lhs> <= <rhs>;`
    const assignRe = /\b([A-Za-z_][A-Za-z0-9_]*)(?:\s*\([^;<=]*\))?\s*<=\s*([^;]+);/g;
    let am;
    while ((am = assignRe.exec(stmtBody)) !== null) {
      const lhs = am[1].toLowerCase();
      if (dutSignals.has(lhs)) writes.add(lhs);
      const rhsIds = am[2].match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || [];
      for (const id of rhsIds) {
        const k = id.toLowerCase();
        if (dutSignals.has(k)) reads.add(k);
      }
    }

    // Any DUT signal referenced elsewhere in the process (if/wait/assert/report)
    const allIds = stmtBody.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || [];
    for (const id of allIds) {
      const k = id.toLowerCase();
      if (dutSignals.has(k) && !writes.has(k)) reads.add(k);
    }

    if (writes.size === 0 && reads.size === 0) continue;

    const writeArr = [...writes];
    const readArr = [...reads];
    const isClkGen = writeArr.length === 1 && readArr.length === 0 && isClockOrResetNet(writeArr[0]);
    const roleLabel = isClkGen ? 'TB clock generator' : (writeArr.length > 0 ? 'TB stimulus' : 'TB monitor / checker');
    const blockId = `cell:tb_${procLabel}_${procIdx++}`;
    const inputs = [];
    const outputs = [];

    for (const k of readArr) {
      const ep = ensureSig(k);
      const v = topVars.get(k);
      inputs.push({ name: ep.name, direction: 'input', width: v ? v.width : 1, bits: [] });
      ep.sinks.push({ nodeId: blockId, portName: ep.name, isTopPort: false });
    }
    for (const k of writeArr) {
      const ep = ensureSig(k);
      const v = topVars.get(k);
      outputs.push({ name: ep.name, direction: 'output', width: v ? v.width : 1, bits: [] });
      ep.drivers.push({ nodeId: blockId, portName: ep.name, isTopPort: false });
    }

    blocks.push({
      id: blockId,
      name: procLabel,
      displayName: isClkGen ? `clk_gen: ${ensureSig(writeArr[0]).name}` : `${procLabel} @ L${pos.line}`,
      type: roleLabel,
      isSubmodule: false,
      symbolKind: 'tb_block',
      src: makeSrc(absTarget, pos.line, pos.col),
      defSrc: null,
      inputs,
      outputs
    });
  }

  // 4. Wire up signal nets; expose undriven/unobserved DUT signals as top-level port flags
  for (const [key, ep] of sigEndpoints.entries()) {
    const vInfo = topVars.get(key);
    const width = vInfo ? vInfo.width : 1;
    const src = vInfo ? vInfo.src : [];

    if (ep.drivers.length > 0 && ep.sinks.length === 0) {
      const portId = `port:${ep.name}`;
      topPorts.push({ id: portId, name: ep.name, direction: 'output', width, bits: [], src });
      ep.sinks.push({ nodeId: portId, portName: ep.name, isTopPort: true });
    }
    if (ep.drivers.length === 0 && ep.sinks.length > 0) {
      const portId = `port:${ep.name}`;
      topPorts.push({ id: portId, name: ep.name, direction: 'input', width, bits: [], src });
      ep.drivers.push({ nodeId: portId, portName: ep.name, isTopPort: true });
    }

    for (const drv of ep.drivers) {
      const sinks = ep.sinks
        .filter(s => !(s.nodeId === drv.nodeId && s.portName === drv.portName))
        .map(s => ({ ...s, bitCount: width }));
      if (sinks.length === 0) continue;
      nets.push({
        id: `net:${netIdx++}`,
        name: ep.name,
        aliases: [ep.name],
        width,
        isClkRst: isClockOrResetNet(ep.name),
        src,
        driver: drv,
        sinks
      });
    }
  }

  const entSelf = entities.get(effectiveTop.toLowerCase());
  const modSrc = entSelf
    ? makeSrc(entSelf.file, entSelf.line, entSelf.col)[0]
    : { file: absTarget, startLine: 1, startCol: 1, endLine: 1, endCol: 1 };

  return {
    moduleName: effectiveTop,
    isTestbench: true,
    moduleSrc: modSrc,
    projectRoot,
    projectFiles: files,
    topPorts,
    blocks,
    nets
  };
}

module.exports = { elaborateVhdlTestbench };
