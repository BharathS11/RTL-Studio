'use strict';

/**
 * Pure (no `vscode` import) support module for PipelineC (C-based HDL) and
 * Pypeline (Python-based HDL) from https://github.com/JulianKemmerer/PipelineC.
 *
 * Provides:
 *   - Dedicated extension and content-aware detection for `.c`/`.h`/`.pc` and `.py`/`.pyp`
 *   - Symbol, port, pragma, decorator, and call-hierarchy extraction
 *   - Compiler binary & repository resolution (`pipelinec` / `pypelinec`)
 *   - CLI builders for compilation (`--comb` & auto-pipelined) and simulation
 *     (Pypeline native sim, Verilator, GHDL, CXXRTL, cocotb, ModelSim)
 *   - Generated HDL top-level & waveform file discovery
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const toolPaths = require('./toolPaths');
const { splitArgs } = require('./toolArgs');

const PIPELINEC_DEDICATED_EXTS = new Set(['.pc', '.pch', '.pipelinec']);
const PYPELINE_DEDICATED_EXTS = new Set(['.pyp', '.pypeline']);
const C_SHARED_EXTS = new Set(['.c', '.h']);
const PY_SHARED_EXTS = new Set(['.py']);
const WAVE_EXTS = new Set(['.fst', '.vcd', '.ghw']);

const PIPELINEC_SIM_BACKENDS = ['auto', 'native', 'verilator', 'ghdl', 'cxxrtl', 'cocotb', 'modelsim'];
const PIPELINEC_MODES = ['comb', 'autopipeline'];

const PIPELINEC_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break',
  'continue', 'return', 'struct', 'enum', 'union', 'typedef', 'static', 'const',
  'volatile', 'extern', 'inline', 'void', 'sizeof', 'int', 'unsigned', 'signed',
  'char', 'short', 'long', 'float', 'double', 'bool', 'true', 'false'
]);

const PYPELINE_KEYWORDS = new Set([
  'def', 'class', 'if', 'elif', 'else', 'for', 'while', 'match', 'case',
  'return', 'pass', 'break', 'continue', 'import', 'from', 'as', 'with',
  'try', 'except', 'finally', 'raise', 'assert', 'yield', 'lambda', 'and',
  'or', 'not', 'in', 'is', 'None', 'True', 'False', 'global', 'nonlocal'
]);

const PIPELINEC_MARKER_RE = /#\s*pragma\s+(?:MAIN|MAIN_MHZ|MAIN_SYN_MHZ|MAIN_GROUP|PART|FUNC_WIRES|FUNC_LATENCY|FUNC_MARK_DEBUG|ASYNC_WIRE|FEEDBACK|CLOCK_CROSSING|NO_AUTO_PIPELINE)\b|#\s*include\s*["<](?:uintN_t\.h|intN_t\.h|wire\.h|arrays\.h|ram\.h|fifo\.h|stream\/|compiler\.h|global_func_inst\.h)|(?:\bWIRE_READ\b|\bWIRE_WRITE\b|\bGLOBAL_VALID_READY_PIPELINE_INST\b|\bMAIN_MHZ\s*\(|\bMAIN\s*\()/;
const PIPELINEC_TYPE_RE = /\b(?:u?int(?:1|2|3|4|5|6|7|9|10|11|12|13|14|15|17|18|19|20|21|22|23|24|25|26|27|28|29|30|31|40|48|56|128|256)_t|float_\d+_\d+_t)\b/;

const PYPELINE_MARKER_RE = /(?:^\s*(?:from\s+pypeline(?:\.[A-Za-z0-9_]+)*\s+import|import\s+pypeline\b))|(?:^\s*@(?:MAIN|interface|pure|clock_crossing|raw_vhdl)\b)|\b(?:Reg|Wire|Input|Output)\s*\[\s*(?:u?int\d+_t|float_\d+_\d+_t|Array|Stream|[A-Za-z_][A-Za-z0-9_]*)|\b(?:make_clock|make_reset|sim_finish)\s*\(/m;

function isDedicatedPipelinecExt(filePath) {
  return PIPELINEC_DEDICATED_EXTS.has(path.extname(String(filePath || '')).toLowerCase());
}

function isDedicatedPypelineExt(filePath) {
  return PYPELINE_DEDICATED_EXTS.has(path.extname(String(filePath || '')).toLowerCase());
}

function isSharedCExt(filePath) {
  return C_SHARED_EXTS.has(path.extname(String(filePath || '')).toLowerCase());
}

function isSharedPyExt(filePath) {
  return PY_SHARED_EXTS.has(path.extname(String(filePath || '')).toLowerCase());
}

function isPipelinecContent(text) {
  if (!text || typeof text !== 'string') return false;
  if (PIPELINEC_MARKER_RE.test(text)) return true;
  // Require at least two non-standard bit-width types (e.g., uint1_t, uint25_t)
  // to avoid false positives on ordinary C files.
  const matches = text.match(new RegExp(PIPELINEC_TYPE_RE.source, 'g'));
  return Boolean(matches && matches.length >= 2);
}

function isPypelineContent(text) {
  if (!text || typeof text !== 'string') return false;
  return PYPELINE_MARKER_RE.test(text);
}

/**
 * Detect whether a file is PipelineC (`'pipelinec'`), Pypeline (`'pypeline'`), or neither (`null`).
 * For `.c`/`.h`/`.py` files, inspects `text` (or reads up to the first 16 KB from disk when omitted).
 */
function detectPypelinecKind(filePath, text) {
  if (!filePath) return null;
  if (isDedicatedPipelinecExt(filePath)) return 'pipelinec';
  if (isDedicatedPypelineExt(filePath)) return 'pypeline';

  const isC = isSharedCExt(filePath);
  const isPy = isSharedPyExt(filePath);
  if (!isC && !isPy) return null;

  let content = typeof text === 'string' ? text : '';
  if (!content && fs.existsSync(filePath)) {
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(16384);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        content = buf.toString('utf8', 0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
    } catch (_) {
      return null;
    }
  }
  if (isC && isPipelinecContent(content)) return 'pipelinec';
  if (isPy && isPypelineContent(content)) return 'pypeline';
  return null;
}

function isPipelinecFile(filePath, text) {
  return detectPypelinecKind(filePath, text) === 'pipelinec';
}

function isPypelineFile(filePath, text) {
  return detectPypelinecKind(filePath, text) === 'pypeline';
}

function isPypelinecFile(filePath, text) {
  return detectPypelinecKind(filePath, text) !== null;
}

/**
 * Mask comments & strings while preserving line/column positions.
 */
function maskCComments(text) {
  const chars = text.split('');
  const n = chars.length;
  let i = 0;
  while (i < n) {
    if (chars[i] === '/' && chars[i + 1] === '*') {
      chars[i] = ' '; chars[i + 1] = ' '; i += 2;
      while (i < n && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i < n) { chars[i] = ' '; chars[i + 1] = ' '; i += 2; }
      continue;
    }
    if (chars[i] === '/' && chars[i + 1] === '/') {
      while (i < n && chars[i] !== '\n') { chars[i] = ' '; i++; }
      continue;
    }
    if (chars[i] === '"' || chars[i] === '\'') {
      const q = chars[i];
      chars[i] = ' '; i++;
      while (i < n && chars[i] !== q) {
        if (chars[i] === '\\' && i + 1 < n) {
          if (chars[i] !== '\n') chars[i] = ' ';
          if (chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (chars[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i < n) { chars[i] = ' '; i++; }
      continue;
    }
    i++;
  }
  return chars.join('');
}

function maskPyComments(text) {
  const chars = text.split('');
  const n = chars.length;
  let i = 0;
  while (i < n) {
    // Triple-quoted strings
    if ((chars[i] === '"' && chars[i + 1] === '"' && chars[i + 2] === '"') ||
        (chars[i] === '\'' && chars[i + 1] === '\'' && chars[i + 2] === '\'')) {
      const q = chars[i];
      chars[i] = ' '; chars[i + 1] = ' '; chars[i + 2] = ' '; i += 3;
      while (i < n && !(chars[i] === q && chars[i + 1] === q && chars[i + 2] === q)) {
        if (chars[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i < n) { chars[i] = ' '; chars[i + 1] = ' '; chars[i + 2] = ' '; i += 3; }
      continue;
    }
    if (chars[i] === '#') {
      while (i < n && chars[i] !== '\n') { chars[i] = ' '; i++; }
      continue;
    }
    if (chars[i] === '"' || chars[i] === '\'') {
      const q = chars[i];
      chars[i] = ' '; i++;
      while (i < n && chars[i] !== q && chars[i] !== '\n') {
        if (chars[i] === '\\' && i + 1 < n) {
          if (chars[i] !== '\n') chars[i] = ' ';
          if (chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        chars[i] = ' ';
        i++;
      }
      if (i < n && chars[i] === q) { chars[i] = ' '; i++; }
      continue;
    }
    i++;
  }
  return chars.join('');
}

function extractLeadingDoc(rawLines, lineIdx, prefix) {
  const out = [];
  for (let l = lineIdx - 1; l >= Math.max(0, lineIdx - 6); l--) {
    const trimmed = rawLines[l].trim();
    if (trimmed.startsWith(prefix)) {
      const cleaned = trimmed.slice(prefix.length).replace(/^[-=*#\s]+/, '').trim();
      if (cleaned) out.unshift(cleaned);
    } else if (trimmed === '' || trimmed.startsWith('#pragma') || trimmed.startsWith('@')) {
      continue;
    } else {
      break;
    }
  }
  return out.join('\n');
}

function parseCParams(paramStr) {
  const ports = [];
  const trimmed = String(paramStr || '').trim();
  if (!trimmed || trimmed === 'void') return ports;
  for (const part of trimmed.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const m = p.match(/([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*$/);
    if (m && !PIPELINEC_KEYWORDS.has(m[1])) {
      ports.push({ name: m[1], direction: 'in', type: p.slice(0, m.index).trim() });
    }
  }
  return ports;
}

function parsePyParams(paramStr) {
  const ports = [];
  const trimmed = String(paramStr || '').trim();
  if (!trimmed) return ports;
  // Split on top-level commas (respecting brackets like Reg[uint32_t])
  let depth = 0;
  let cur = '';
  const parts = [];
  for (const ch of trimmed) {
    if (ch === '[' || ch === '(') depth++;
    else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  for (const raw of parts) {
    const p = raw.trim();
    if (!p || p === 'self' || p === 'cls' || p.startsWith('*')) continue;
    const m = p.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([^=]+))?/);
    if (m && !PYPELINE_KEYWORDS.has(m[1])) {
      ports.push({ name: m[1], direction: 'in', type: (m[2] || '').trim() });
    }
  }
  return ports;
}

/**
 * Parse a PipelineC (`.c`, `.h`, `.pc`, `.pch`) file into RTLStudio symbols and call instantiations.
 */
function parsePipelinecFile(filePath, rawText) {
  const masked = maskCComments(rawText);
  const rawLines = rawText.split(/\r?\n/);
  const lines = masked.split(/\r?\n/);

  const symbols = [];
  const instantiations = [];
  const mainPragmas = new Map(); // fnName -> { clockMhz, line }
  const funcDefs = new Set();

  // Pass 1: collect #pragma MAIN / MAIN_MHZ / PART declarations
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    let m = raw.match(/^\s*#\s*pragma\s+MAIN_MHZ\s+([A-Za-z_][A-Za-z0-9_]*)\s+([0-9.]+)/);
    if (m) {
      mainPragmas.set(m[1], { clockMhz: parseFloat(m[2]), line: i });
      continue;
    }
    m = raw.match(/^\s*#\s*pragma\s+MAIN\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (m) {
      if (!mainPragmas.has(m[1])) mainPragmas.set(m[1], { clockMhz: null, line: i });
      continue;
    }
    m = raw.match(/^\s*#\s*pragma\s+PART\s+"([^"]+)"/);
    if (m) {
      symbols.push({
        name: m[1],
        kind: 'constant',
        file: filePath,
        line: i,
        col: raw.indexOf(m[1]),
        endLine: i,
        detail: `#pragma PART "${m[1]}"`,
        container: '',
        doc: 'PipelineC target FPGA/ASIC part',
        isVhdl: false,
        isPipelinec: true
      });
    }
  }

  let currentFn = null; // { name, sym, startLine }
  let braceDepth = 0;
  const fnBodies = []; // { name, startLine, endLine }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const raw = rawLines[i];
    const trimmed = line.trim();

    // #define MACRO
    let m = raw.match(/^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(.*)$/);
    if (m) {
      symbols.push({
        name: m[1],
        kind: 'macro',
        file: filePath,
        line: i,
        col: raw.indexOf(m[1]),
        endLine: i,
        detail: `#define ${m[1]}${m[2].trim() ? ' ' + m[2].trim().slice(0, 80) : ''}`,
        container: '',
        doc: extractLeadingDoc(rawLines, i, '//'),
        isVhdl: false,
        isPipelinec: true
      });
      continue;
    }

    // GLOBAL_VALID_READY_PIPELINE_INST(inst_name, out_type, func_name, in_type, max_in_flight)
    m = line.match(/\bGLOBAL_VALID_READY_PIPELINE_INST\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([^,]+),\s*([A-Za-z_][A-Za-z0-9_]*)/);
    if (m) {
      const instName = m[1];
      const childType = m[3];
      symbols.push({
        name: instName,
        kind: 'instance',
        file: filePath,
        line: i,
        col: line.indexOf(instName),
        endLine: i,
        detail: raw.trim().slice(0, 120),
        container: currentFn ? currentFn.name : '',
        targetType: childType,
        doc: extractLeadingDoc(rawLines, i, '//'),
        isVhdl: false,
        isPipelinec: true
      });
      if (currentFn) {
        instantiations.push({
          parent: currentFn.name,
          parentFile: filePath,
          childType,
          instName,
          line: i,
          col: line.indexOf(instName)
        });
      }
      continue;
    }

    if (!trimmed) continue;

    // Typedef closing `} name_t;`
    m = line.match(/^\s*\}\s*([A-Za-z_][A-Za-z0-9_]*)\s*;/);
    if (m && braceDepth <= 1) {
      symbols.push({
        name: m[1],
        kind: 'typedef',
        file: filePath,
        line: i,
        col: line.indexOf(m[1]),
        endLine: i,
        detail: `typedef ${m[1]}`,
        container: '',
        doc: extractLeadingDoc(rawLines, i, '//'),
        isVhdl: false,
        isPipelinec: true
      });
    }

    // Top-level function definition: `<ret_type> <name>(<params>) {`
    if (braceDepth === 0) {
      const fnMatch = line.match(/^\s*(?:(?:static|inline|volatile)\s+)*([A-Za-z_][A-Za-z0-9_*\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(\{)?\s*$/);
      if (fnMatch && !PIPELINEC_KEYWORDS.has(fnMatch[2])) {
        const retType = fnMatch[1].trim();
        const fnName = fnMatch[2];
        const paramsStr = fnMatch[3];
        const hasOpenBrace = Boolean(fnMatch[4]) || (i + 1 < lines.length && /^\s*\{/.test(lines[i + 1]));
        if (hasOpenBrace && !retType.startsWith('return') && !retType.startsWith('typedef')) {
          const pragma = mainPragmas.get(fnName);
          const isMain = Boolean(pragma);
          const ports = parseCParams(paramsStr);
          if (retType && retType !== 'void') {
            ports.push({ name: 'return_output', direction: 'out', type: retType });
          }
          const sym = {
            name: fnName,
            kind: isMain ? 'module' : 'function',
            file: filePath,
            line: i,
            col: line.indexOf(fnName),
            endLine: i,
            detail: `${raw.trim().slice(0, 110)}${pragma && pragma.clockMhz ? `  // @${pragma.clockMhz} MHz` : ''}`,
            container: '',
            doc: extractLeadingDoc(rawLines, i, '//'),
            isVhdl: false,
            isPipelinec: true,
            isMain,
            clockMhz: pragma ? pragma.clockMhz : null,
            ports,
            params: []
          };
          symbols.push(sym);
          funcDefs.add(fnName);
          for (const p of ports) {
            if (p.name === 'return_output') continue;
            symbols.push({
              name: p.name,
              kind: 'port',
              file: filePath,
              line: i,
              col: Math.max(0, line.indexOf(p.name)),
              endLine: i,
              detail: `${p.type || 'wire'} ${p.name}`,
              container: fnName,
              direction: p.direction,
              isVhdl: false,
              isPipelinec: true
            });
          }
          currentFn = { name: fnName, sym, startLine: i };
        }
      }
    } else if (currentFn) {
      // Static register or wire inside function
      const regMatch = line.match(/^\s*static\s+(?:const\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])*\s*(?:=|;)/);
      if (regMatch && !PIPELINEC_KEYWORDS.has(regMatch[2])) {
        symbols.push({
          name: regMatch[2],
          kind: 'signal',
          file: filePath,
          line: i,
          col: line.indexOf(regMatch[2]),
          endLine: i,
          detail: raw.trim().slice(0, 120),
          container: currentFn.name,
          dataType: `static ${regMatch[1]}`,
          isReg: true,
          isVhdl: false,
          isPipelinec: true
        });
      }
    }

    // Track braces to know function boundaries
    const opens = (line.match(/\{/g) || []).length;
    const closes = (line.match(/\}/g) || []).length;
    braceDepth = Math.max(0, braceDepth + opens - closes);
    if (currentFn && braceDepth === 0 && (opens > 0 || closes > 0)) {
      currentFn.sym.endLine = i;
      fnBodies.push({ name: currentFn.name, startLine: currentFn.startLine, endLine: i });
      currentFn = null;
    }
  }

  // Pass 2: discover hardware function calls inside function bodies as hierarchy instantiations
  for (const body of fnBodies) {
    const seenCalls = new Set();
    for (let l = body.startLine + 1; l <= body.endLine; l++) {
      const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
      let cm;
      while ((cm = callRe.exec(lines[l])) !== null) {
        const callee = cm[1];
        if (callee === body.name || PIPELINEC_KEYWORDS.has(callee)) continue;
        if (funcDefs.has(callee) && !seenCalls.has(callee)) {
          seenCalls.add(callee);
          instantiations.push({
            parent: body.name,
            parentFile: filePath,
            childType: callee,
            instName: callee,
            line: l,
            col: cm.index
          });
        }
      }
    }
  }

  return { symbols, instantiations };
}

/**
 * Parse a Pypeline (`.py`, `.pyp`, `.pypeline`) file into RTLStudio symbols and call instantiations.
 */
function parsePypelineFile(filePath, rawText) {
  const masked = maskPyComments(rawText);
  const rawLines = rawText.split(/\r?\n/);
  const lines = masked.split(/\r?\n/);

  const symbols = [];
  const instantiations = [];
  const funcDefs = new Set();
  const fnBodies = [];

  let pendingDecorators = [];
  let currentBlock = null; // { name, sym, indent, startLine, isFunc }

  const closeCurrentIfNeeded = (lineIdx, indent) => {
    if (currentBlock && indent <= currentBlock.indent) {
      currentBlock.sym.endLine = Math.max(currentBlock.startLine, lineIdx - 1);
      if (currentBlock.isFunc) {
        fnBodies.push({ name: currentBlock.name, startLine: currentBlock.startLine, endLine: currentBlock.sym.endLine });
      }
      currentBlock = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const raw = rawLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    const indent = line.search(/\S/);
    closeCurrentIfNeeded(i, indent);

    // Decorators: @MAIN(25.0), @MAIN(clk, reset=None), @interface, @pure
    if (trimmed.startsWith('@')) {
      pendingDecorators.push({ text: raw.trim(), line: i });
      continue;
    }

    // Function definition: `def blink(...) -> uint1_t:`
    let m = line.match(/^(\s*)def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(?:->\s*([^:]+))?\s*:/);
    if (m) {
      const fnName = m[2];
      const paramsStr = m[3];
      const retType = (m[4] || '').trim();
      const mainDec = pendingDecorators.find(d => /^@MAIN\b/.test(d.text));
      const isMain = Boolean(mainDec);
      let clockMhz = null;
      if (mainDec) {
        const mhzM = mainDec.text.match(/@MAIN\s*\(\s*([0-9]+(?:\.[0-9]+)?)/);
        if (mhzM) clockMhz = parseFloat(mhzM[1]);
      }
      const ports = parsePyParams(paramsStr);
      if (retType && retType !== 'None') {
        ports.push({ name: 'return', direction: 'out', type: retType });
      }
      const sym = {
        name: fnName,
        kind: isMain ? 'module' : 'function',
        file: filePath,
        line: i,
        col: line.indexOf(fnName),
        endLine: i,
        detail: `${mainDec ? mainDec.text + ' ' : ''}${raw.trim().slice(0, 110)}`,
        container: currentBlock ? currentBlock.name : '',
        doc: extractLeadingDoc(rawLines, i, '#'),
        isVhdl: false,
        isPypeline: true,
        isMain,
        clockMhz,
        ports,
        params: []
      };
      symbols.push(sym);
      funcDefs.add(fnName);
      for (const p of ports) {
        if (p.name === 'return') continue;
        symbols.push({
          name: p.name,
          kind: 'port',
          file: filePath,
          line: i,
          col: Math.max(0, line.indexOf(p.name)),
          endLine: i,
          detail: p.type ? `${p.name}: ${p.type}` : p.name,
          container: fnName,
          direction: p.direction,
          isVhdl: false,
          isPypeline: true
        });
      }
      if (indent === 0) {
        currentBlock = { name: fnName, sym, indent, startLine: i, isFunc: true };
      }
      pendingDecorators = [];
      continue;
    }

    // Class definition: `@interface class ...` or struct/enum class
    m = line.match(/^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (m) {
      const clsName = m[2];
      const isIface = pendingDecorators.some(d => /^@interface\b/.test(d.text));
      const sym = {
        name: clsName,
        kind: isIface ? 'interface' : 'typedef',
        file: filePath,
        line: i,
        col: line.indexOf(clsName),
        endLine: i,
        detail: raw.trim().slice(0, 120),
        container: '',
        doc: extractLeadingDoc(rawLines, i, '#'),
        isVhdl: false,
        isPypeline: true
      };
      symbols.push(sym);
      if (indent === 0) {
        currentBlock = { name: clsName, sym, indent, startLine: i, isFunc: false };
      }
      pendingDecorators = [];
      continue;
    }

    pendingDecorators = [];

    // Hardware typed signals: `counter: Reg[uint32_t] = 0`, `pll_rst: Wire[uint1_t] = make_reset()`, `led: Output[uint1_t]`
    m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(Reg|Wire|Input|Output)\s*\[([^\]]+)\]/);
    if (m && !PYPELINE_KEYWORDS.has(m[1])) {
      const sigName = m[1];
      const hwKind = m[2];
      const kind = (hwKind === 'Input' || hwKind === 'Output') ? 'port' : 'signal';
      symbols.push({
        name: sigName,
        kind,
        file: filePath,
        line: i,
        col: line.indexOf(sigName),
        endLine: i,
        detail: raw.trim().slice(0, 120),
        container: currentBlock ? currentBlock.name : '',
        direction: hwKind === 'Input' ? 'in' : hwKind === 'Output' ? 'out' : undefined,
        dataType: `${hwKind}[${m[3].trim()}]`,
        isReg: hwKind === 'Reg',
        isVhdl: false,
        isPypeline: true
      });
      continue;
    }

    // Clock / reset factory assignments: `clk = make_clock(25.0, reset=pll_rst)`
    m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(make_clock|make_reset)\s*\(/);
    if (m && !PYPELINE_KEYWORDS.has(m[1])) {
      symbols.push({
        name: m[1],
        kind: 'signal',
        file: filePath,
        line: i,
        col: line.indexOf(m[1]),
        endLine: i,
        detail: raw.trim().slice(0, 120),
        container: currentBlock ? currentBlock.name : '',
        dataType: m[2],
        isVhdl: false,
        isPypeline: true
      });
    }
  }

  if (currentBlock) {
    currentBlock.sym.endLine = Math.max(currentBlock.startLine, lines.length - 1);
    if (currentBlock.isFunc) {
      fnBodies.push({ name: currentBlock.name, startLine: currentBlock.startLine, endLine: currentBlock.sym.endLine });
    }
  }

  // Pass 2: discover hardware function calls inside @MAIN / helper function bodies
  for (const body of fnBodies) {
    const seenCalls = new Set();
    for (let l = body.startLine + 1; l <= body.endLine; l++) {
      const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
      let cm;
      while ((cm = callRe.exec(lines[l])) !== null) {
        const callee = cm[1];
        if (callee === body.name || PYPELINE_KEYWORDS.has(callee)) continue;
        if (funcDefs.has(callee) && !seenCalls.has(callee)) {
          seenCalls.add(callee);
          instantiations.push({
            parent: body.name,
            parentFile: filePath,
            childType: callee,
            instName: callee,
            line: l,
            col: cm.index
          });
        }
      }
    }
  }

  return { symbols, instantiations };
}

/**
 * Resolve the PipelineC / PypelineC compiler executable and repository root.
 * Checks configured path -> well-known clone dirs -> PATH (`pypelinec`, `pipelinec`).
 */
function resolvePipelinecExecutable(configuredPath = '') {
  const candidates = [];
  const push = (p) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  if (configuredPath && String(configuredPath).trim()) {
    const expanded = toolPaths.expandHome(String(configuredPath).trim());
    try {
      if (fs.existsSync(expanded) && fs.statSync(expanded).isDirectory()) {
        push(path.join(expanded, 'src', 'pypelinec'));
        push(path.join(expanded, 'src', 'pipelinec'));
        push(path.join(expanded, 'bin', 'pypelinec'));
        push(path.join(expanded, 'bin', 'pipelinec'));
      } else {
        push(expanded);
      }
    } catch (_) {
      push(expanded);
    }
  }

  const home = os.homedir();
  const knownDirs = [
    path.join(home, 'rtlstudio', 'PipelineC'),
    path.join(home, 'PipelineC'),
    path.join(home, '.rtl-studio', 'PipelineC'),
    path.join(home, 'Documents', 'git_repos', 'PipelineC'),
    path.join(home, 'Documents', 'PipelineC'),
    '/opt/PipelineC',
    '/usr/local/PipelineC'
  ];
  for (const dir of knownDirs) {
    push(path.join(dir, 'src', 'pypelinec'));
    push(path.join(dir, 'src', 'pipelinec'));
  }

  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        const repoRoot = path.basename(path.dirname(cand)) === 'src'
          ? path.dirname(path.dirname(cand))
          : path.dirname(cand);
        return { bin: cand, repoRoot, found: true };
      }
    } catch (_) {}
  }

  for (const name of ['pypelinec', 'pipelinec']) {
    const onPath = toolPaths.findOnPath(name);
    if (onPath) {
      const repoRoot = path.basename(path.dirname(onPath)) === 'src'
        ? path.dirname(path.dirname(onPath))
        : path.dirname(onPath);
      return { bin: onPath, repoRoot, found: true };
    }
  }

  return { bin: 'pipelinec', repoRoot: '', found: false };
}

/**
 * Build child-process environment for PipelineC / Pypeline runs:
 * sets `OSS_CAD_SUITE` when `yosysPath` lives inside an OSS CAD Suite installation,
 * and adds `<repoRoot>/src` + `<repoRoot>/include` to `PYTHONPATH` for Pypeline imports.
 */
function buildPipelinecEnv(baseEnv, { repoRoot = '', yosysPath = '', pythonPath = '' } = {}) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const env = { ...(baseEnv || process.env) };

  if (pythonPath && path.isAbsolute(pythonPath)) {
    const pyDir = path.dirname(pythonPath);
    const existingPath = (env.PATH || '').split(sep).filter(Boolean);
    if (!existingPath.includes(pyDir)) {
      env.PATH = [pyDir, ...existingPath].join(sep);
    }
  }

  if (yosysPath && !env.OSS_CAD_SUITE) {
    const binDir = toolPaths.binDirOf(yosysPath);
    if (binDir) {
      const suiteRoot = path.dirname(binDir);
      if (fs.existsSync(path.join(suiteRoot, 'bin'))) {
        env.OSS_CAD_SUITE = suiteRoot;
      }
    }
  }

  if (repoRoot && fs.existsSync(repoRoot)) {
    const pyEntries = [
      path.join(repoRoot, 'src'),
      path.join(repoRoot, 'include'),
      path.join(repoRoot, 'include', 'pypeline')
    ].filter(d => fs.existsSync(d));
    if (pyEntries.length > 0) {
      const existing = (env.PYTHONPATH || '').split(sep).filter(Boolean);
      const merged = [...pyEntries, ...existing.filter(e => !pyEntries.includes(e))];
      env.PYTHONPATH = merged.join(sep);
    }
  }

  return env;
}

/**
 * Build CLI arguments for compiling a PipelineC or Pypeline design to VHDL/Verilog.
 */
function buildPipelinecCompileArgs({
  filePath,
  outDir = '',
  topModule = '',
  mode = 'comb',
  extraCompileArgs = []
} = {}) {
  const extra = splitArgs(extraCompileArgs);
  const args = [filePath];
  if (outDir && !extra.some(a => a === '--out_dir' || a.startsWith('--out_dir='))) {
    args.push('--out_dir', outDir);
  }
  if (topModule && !extra.some(a => a === '--top' || a.startsWith('--top='))) {
    args.push('--top', topModule);
  }
  if (mode === 'comb' && !extra.includes('--comb')) {
    args.push('--comb');
  }
  args.push(...extra);
  return args;
}

/**
 * Build command & CLI arguments for simulating a PipelineC or Pypeline design.
 *
 * Returns `{ runner: 'python' | 'pipelinec', args: string[], backend: string, mode: string }`.
 */
function buildPipelinecSimCommand({
  filePath,
  kind = 'pipelinec',
  outDir = '',
  topModule = '',
  mode = 'comb',
  simBackend = 'auto',
  generateWaveform = false,
  extraCompileArgs = [],
  extraSimArgs = []
} = {}) {
  const effectiveBackend = simBackend === 'auto'
    ? (kind === 'pypeline' ? 'native' : 'verilator')
    : simBackend;

  const extraComp = splitArgs(extraCompileArgs);
  const extraSim = splitArgs(extraSimArgs);

  // Pypeline native Python simulation (runs the Python file directly with Pypeline on PYTHONPATH)
  if (effectiveBackend === 'native' && kind === 'pypeline') {
    const args = [filePath, ...extraSim];
    return {
      runner: 'python',
      args,
      backend: 'native',
      mode,
      generateWaveform
    };
  }

  // PipelineC / PypelineC CLI simulation (--sim --verilator | --ghdl | --cxxrtl | --cocotb | --modelsim)
  const cliBackend = effectiveBackend === 'native' ? 'verilator' : effectiveBackend;
  const args = [filePath];
  if (outDir && !extraComp.some(a => a === '--out_dir' || a.startsWith('--out_dir='))) {
    args.push('--out_dir', outDir);
  }
  if (topModule && !extraComp.some(a => a === '--top' || a.startsWith('--top='))) {
    args.push('--top', topModule);
  }
  if (mode === 'comb' && !extraComp.includes('--comb') && !extraSim.includes('--comb')) {
    args.push('--comb');
  }
  if (!extraSim.includes('--sim') && !extraComp.includes('--sim')) {
    args.push('--sim');
  }
  const backendFlag = `--${cliBackend}`;
  if (!extraSim.includes(backendFlag) && !extraComp.includes(backendFlag)) {
    args.push(backendFlag);
  }
  args.push(...extraComp, ...extraSim);
  return {
    runner: 'pipelinec',
    args,
    backend: cliBackend,
    mode,
    generateWaveform
  };
}

/**
 * Locate the generated top-level VHDL or Verilog file in a PipelineC output directory
 * so RTLStudio can render its interactive block schematic.
 */
function findGeneratedHdlTop(outDir, topModule = 'top') {
  if (!outDir || !fs.existsSync(outDir)) return null;
  const topName = (topModule || 'top').trim();

  // 1. Direct conventional locations
  const directCandidates = [
    path.join(outDir, topName, `${topName}.vhd`),
    path.join(outDir, `${topName}.vhd`),
    path.join(outDir, 'top', 'top.vhd'),
    path.join(outDir, 'top.vhd'),
    path.join(outDir, topName, `${topName}.v`),
    path.join(outDir, `${topName}.v`),
    path.join(outDir, 'top', 'top.v'),
    path.join(outDir, 'top.v')
  ];
  for (const c of directCandidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return { file: c, topModule: path.basename(c, path.extname(c)) };
    }
  }

  // 2. Parse `vhdl_files.txt` (last file is typically the top-level entity)
  const vhdlListPath = path.join(outDir, 'vhdl_files.txt');
  if (fs.existsSync(vhdlListPath)) {
    try {
      const entries = fs.readFileSync(vhdlListPath, 'utf8')
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean)
        .map(l => path.isAbsolute(l) ? l : path.resolve(outDir, l))
        .filter(p => fs.existsSync(p));
      if (entries.length > 0) {
        const namedMatch = entries.find(p => path.basename(p, path.extname(p)).toLowerCase() === topName.toLowerCase());
        const chosen = namedMatch || entries[entries.length - 1];
        return { file: chosen, topModule: path.basename(chosen, path.extname(chosen)) };
      }
    } catch (_) {}
  }

  return null;
}

/**
 * Discover `.fst`, `.vcd`, or `.ghw` waveform files under one or more output directories,
 * sorted newest first (preferring `.fst` on tie).
 */
function findPipelinecWaveforms(dirs, sinceMs = 0, maxDepth = 4) {
  const found = [];
  const seen = new Set();
  const walk = (dir, depth) => {
    if (depth > maxDepth || !dir || !fs.existsSync(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && e.name !== 'node_modules') walk(full, depth + 1);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!WAVE_EXTS.has(ext)) continue;
        const abs = path.resolve(full);
        if (seen.has(abs)) continue;
        seen.add(abs);
        try {
          const st = fs.statSync(abs);
          if (sinceMs && st.mtimeMs < sinceMs - 1500) continue;
          found.push({ name: e.name, ext, absPath: abs, mtimeMs: st.mtimeMs, size: st.size });
        } catch (_) {}
      }
    }
  };
  for (const d of (Array.isArray(dirs) ? dirs : [dirs])) walk(d, 0);
  return found.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return (a.ext === '.fst' ? 0 : 1) - (b.ext === '.fst' ? 0 : 1);
  });
}

module.exports = {
  PIPELINEC_DEDICATED_EXTS,
  PYPELINE_DEDICATED_EXTS,
  C_SHARED_EXTS,
  PY_SHARED_EXTS,
  PIPELINEC_SIM_BACKENDS,
  PIPELINEC_MODES,
  isDedicatedPipelinecExt,
  isDedicatedPypelineExt,
  isSharedCExt,
  isSharedPyExt,
  isPipelinecContent,
  isPypelineContent,
  detectPypelinecKind,
  isPipelinecFile,
  isPypelineFile,
  isPypelinecFile,
  maskCComments,
  maskPyComments,
  parsePipelinecFile,
  parsePypelineFile,
  resolvePipelinecExecutable,
  buildPipelinecEnv,
  buildPipelinecCompileArgs,
  buildPipelinecSimCommand,
  findGeneratedHdlTop,
  findPipelinecWaveforms
};
