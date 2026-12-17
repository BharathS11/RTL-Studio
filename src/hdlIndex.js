'use strict';

const fs = require('fs');
const path = require('path');
const {
  PIPELINEC_DEDICATED_EXTS,
  PYPELINE_DEDICATED_EXTS,
  detectPypelinecKind,
  maskCComments,
  maskPyComments,
  parsePipelinecFile,
  parsePypelineFile
} = require('./pipelinecSupport');
const {
  DSLX_EXTS,
  isDslxFile,
  maskDslxComments,
  parseDslxFile
} = require('./xlsSupport');

const SV_EXTS = new Set(['.sv', '.svh', '.sva', '.svp', '.v', '.vh', '.vl']);
const VHDL_EXTS = new Set(['.vhd', '.vhdl', '.vho', '.vht']);
const ALL_HDL_EXTS = new Set([...SV_EXTS, ...VHDL_EXTS, ...PIPELINEC_DEDICATED_EXTS, ...PYPELINE_DEDICATED_EXTS, ...DSLX_EXTS]);

const SV_KEYWORDS = new Set([
  'module', 'endmodule', 'interface', 'endinterface', 'package', 'endpackage',
  'program', 'endprogram', 'class', 'endclass', 'function', 'endfunction',
  'task', 'endtask', 'modport', 'logic', 'bit', 'reg', 'wire', 'int', 'integer',
  'byte', 'shortint', 'longint', 'real', 'realtime', 'string', 'void', 'time',
  'input', 'output', 'inout', 'ref', 'parameter', 'localparam', 'typedef',
  'struct', 'union', 'enum', 'packed', 'signed', 'unsigned', 'const', 'var',
  'automatic', 'static', 'virtual', 'pure', 'extern', 'local', 'protected',
  'always', 'always_ff', 'always_comb', 'always_latch', 'initial', 'final',
  'assign', 'begin', 'end', 'if', 'else', 'case', 'casex', 'casez', 'endcase',
  'default', 'unique', 'priority', 'for', 'foreach', 'while', 'do', 'repeat',
  'forever', 'return', 'break', 'continue', 'fork', 'join', 'join_any', 'join_none',
  'generate', 'endgenerate', 'genvar', 'posedge', 'negedge', 'edge', 'import',
  'export', 'assert', 'assume', 'cover', 'property', 'endproperty', 'sequence',
  'endsequence', 'clocking', 'endclocking', 'covergroup', 'endgroup', 'wait',
  'disable', 'force', 'release', 'rand', 'randc', 'constraint', 'new', 'super', 'this'
]);

const VHDL_KEYWORDS = new Set([
  'entity', 'architecture', 'package', 'body', 'component', 'configuration',
  'context', 'library', 'use', 'all', 'is', 'of', 'begin', 'end', 'port',
  'generic', 'map', 'signal', 'variable', 'constant', 'shared', 'file', 'type',
  'subtype', 'record', 'array', 'range', 'view', 'private', 'interface', 'alias',
  'attribute', 'function', 'procedure', 'pure', 'impure', 'process', 'if', 'then',
  'elsif', 'else', 'case', 'when', 'others', 'for', 'while', 'loop', 'next',
  'exit', 'return', 'wait', 'until', 'with', 'select', 'generate', 'block',
  'in', 'out', 'inout', 'buffer', 'linkage', 'downto', 'to', 'and', 'or', 'nand',
  'nor', 'xor', 'xnor', 'not', 'sll', 'srl', 'sla', 'sra', 'rol', 'ror', 'mod',
  'rem', 'abs', 'null', 'open', 'assert', 'report', 'severity', 'std_logic',
  'std_logic_vector', 'std_ulogic', 'unsigned', 'signed', 'integer', 'natural',
  'positive', 'boolean', 'bit', 'bit_vector', 'string', 'time', 'real'
]);

function isHdlFile(filePath, text) {
  if (!filePath) return false;
  if (ALL_HDL_EXTS.has(path.extname(filePath).toLowerCase())) return true;
  return detectPypelinecKind(filePath, text) !== null;
}

function isVhdlFile(filePath) {
  return VHDL_EXTS.has(path.extname(filePath).toLowerCase());
}

function isPipelinecFile(filePath, text) {
  return detectPypelinecKind(filePath, text) === 'pipelinec';
}

function isPypelineFile(filePath, text) {
  return detectPypelinecKind(filePath, text) === 'pypeline';
}

/**
 * Strip comments while preserving exact line breaks and character positions
 * so line/column offsets remain 1:1 with the original source text.
 */
function maskCommentsAndStrings(text, isVhdl) {
  const chars = text.split('');
  const n = chars.length;
  let i = 0;
  while (i < n) {
    // Block comment /* ... */ (valid in SV, Verilog, and VHDL-2008/2019)
    if (chars[i] === '/' && chars[i + 1] === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < n && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i < n) {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    // Line comment (// for SV/V, -- for VHDL)
    if ((!isVhdl && chars[i] === '/' && chars[i + 1] === '/') ||
        (isVhdl && chars[i] === '-' && chars[i + 1] === '-')) {
      while (i < n && chars[i] !== '\n') {
        chars[i] = ' ';
        i++;
      }
      continue;
    }
    // String literal "..."
    if (chars[i] === '"') {
      chars[i] = ' ';
      i++;
      while (i < n && chars[i] !== '"') {
        if (!isVhdl && chars[i] === '\\' && i + 1 < n) {
          if (chars[i] !== '\n') chars[i] = ' ';
          if (chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (chars[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i < n) {
        chars[i] = ' ';
        i++;
      }
      continue;
    }
    i++;
  }
  return chars.join('');
}

function extractLeadingComment(lines, lineIdx, isVhdl) {
  const prefix = isVhdl ? '--' : '//';
  const out = [];
  for (let l = lineIdx - 1; l >= Math.max(0, lineIdx - 6); l--) {
    const trimmed = lines[l].trim();
    if (trimmed.startsWith(prefix)) {
      const cleaned = trimmed.slice(2).replace(/^[-=*#\s]+/, '').trim();
      if (cleaned) out.unshift(cleaned);
    } else if (trimmed === '') {
      if (out.length > 0) break;
    } else {
      break;
    }
  }
  return out.join('\n');
}

/**
 * Parse a SystemVerilog or Verilog file into structured symbols and instantiations.
 */
function parseSvFile(filePath, rawText) {
  const masked = maskCommentsAndStrings(rawText, false);
  const rawLines = rawText.split(/\r?\n/);
  const lines = masked.split(/\r?\n/);

  const symbols = [];
  const instantiations = [];
  const unitStack = []; // [{ name, kind, startLine, ports: [], params: [] }]
  let inEnumBlock = false;

  const currentUnit = () => unitStack.length ? unitStack[unitStack.length - 1] : null;

  const pushSym = (name, kind, line, col, detail, container, extra = {}) => {
    if (!name || SV_KEYWORDS.has(name)) return;
    symbols.push({
      name,
      kind,
      file: filePath,
      line,
      col,
      endLine: extra.endLine || line,
      detail: detail || '',
      container: container || '',
      doc: extractLeadingComment(rawLines, line, false),
      isVhdl: false,
      ...extra
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Preprocessor `define MACRO
    let m = rawLines[i].match(/^\s*`define\s+([A-Za-z_][A-Za-z0-9_$]*)(.*)$/);
    if (m) {
      const col = rawLines[i].indexOf(m[1]);
      pushSym(m[1], 'macro', i, col, `\`define ${m[1]}${m[2].trim() ? ' ' + m[2].trim().slice(0, 80) : ''}`, '');
      continue;
    }

    // End of design unit
    if (/^\s*end(?:module|interface|package|program|class)\b/.test(line)) {
      const top = unitStack.pop();
      if (top && top.sym) top.sym.endLine = i;
      continue;
    }

    // Design unit declaration: module / interface / package / program / class
    m = line.match(/\b(module|macromodule|interface|package|program|class)\s+(?:(?:automatic|static|virtual)\s+)?([A-Za-z_][A-Za-z0-9_$]*)\b/);
    if (m && !/\btypedef\b/.test(line)) {
      const unitKind = m[1] === 'macromodule' ? 'module' : m[1];
      const name = m[2];
      const col = line.indexOf(name, line.indexOf(m[1]));
      const sym = {
        name,
        kind: unitKind,
        file: filePath,
        line: i,
        col,
        endLine: i,
        detail: rawLines[i].trim().slice(0, 120),
        container: '',
        doc: extractLeadingComment(rawLines, i, false),
        isVhdl: false,
        ports: [],
        params: []
      };
      symbols.push(sym);
      unitStack.push({ name, kind: unitKind, startLine: i, sym });
      continue;
    }

    const container = currentUnit() ? currentUnit().name : '';

    // Modport
    m = line.match(/\bmodport\s+([A-Za-z_][A-Za-z0-9_$]*)\b/);
    if (m) {
      pushSym(m[1], 'modport', i, line.indexOf(m[1]), rawLines[i].trim().slice(0, 120), container);
      continue;
    }

    // Function / Task
    m = line.match(/\b(function|task)\s+(?:(?:automatic|static|virtual|pure|extern)\s+)*(?:[A-Za-z_][A-Za-z0-9_$:\[\]\s]*?\s+)?([A-Za-z_][A-Za-z0-9_$]*)\s*(?:\(|;)/);
    if (m) {
      const fnName = m[2];
      const col = line.lastIndexOf(fnName);
      pushSym(fnName, m[1], i, col, rawLines[i].trim().slice(0, 120), container);
      continue;
    }

    // Track typedef enum blocks to index enum literal constants (e.g. ACT_NEW = 3'd0)
    if (/\btypedef\s+enum\b/.test(line) && line.includes('{') && !line.includes('}')) {
      inEnumBlock = true;
      continue;
    }
    if (inEnumBlock) {
      const closeM = line.match(/^\s*\}\s*([A-Za-z_][A-Za-z0-9_$]*)\s*;/);
      if (closeM) {
        inEnumBlock = false;
        pushSym(closeM[1], 'typedef', i, line.indexOf(closeM[1]), `typedef enum ${closeM[1]}`, container);
        continue;
      }
      const enumItem = line.match(/^\s*([A-Za-z_][A-Za-z0-9_$]*)\s*(?:=[^,}]*)?[,}]?\s*$/);
      if (enumItem && !SV_KEYWORDS.has(enumItem[1])) {
        pushSym(enumItem[1], 'constant', i, line.indexOf(enumItem[1]), rawLines[i].trim().replace(/,\s*$/, ''), container);
        continue;
      }
      if (line.includes('}')) inEnumBlock = false;
    }

    // Typedef closing name: `} <type_name>;` or `typedef ... <type_name>;`
    m = line.match(/^\s*\}\s*([A-Za-z_][A-Za-z0-9_$]*)\s*;/);
    if (m) {
      pushSym(m[1], 'typedef', i, line.indexOf(m[1]), `typedef ${m[1]}`, container);
      continue;
    }
    m = line.match(/^\s*typedef\s+(?!struct\b|enum\b|union\b).*?\b([A-Za-z_][A-Za-z0-9_$]*)\s*(?:\[[^\]]+\])*\s*;/);
    if (m) {
      pushSym(m[1], 'typedef', i, line.lastIndexOf(m[1]), rawLines[i].trim().slice(0, 120), container);
      continue;
    }

    // Parameter / localparam
    m = line.match(/\b(parameter|localparam)\s+(?:(?:type|int|integer|real|realtime|logic|bit|string|signed|unsigned)\s+)*(?:[A-Za-z_][A-Za-z0-9_$:]*\s+)?(?:\[[^\]]+\]\s*)*([A-Za-z_][A-Za-z0-9_$]*)\s*=/);
    if (m) {
      const pName = m[2];
      const col = line.indexOf(pName, line.indexOf(m[1]));
      pushSym(pName, m[1], i, col, rawLines[i].trim().slice(0, 120), container);
      if (currentUnit() && m[1] === 'parameter') currentUnit().sym.params.push(pName);
      continue;
    }

    // Port declarations (input / output / inout / interface modport ports)
    m = line.match(/^\s*(input|output|inout)\s+(?:(?:wire|reg|logic|bit|signed|unsigned|var)\s+)*(?:[A-Za-z_][A-Za-z0-9_$:]*\s+)?(?:\[[^\]]+\]\s*)*([A-Za-z_][A-Za-z0-9_$]*)\s*(?:[,);=]|$)/);
    if (m) {
      const pName = m[2];
      const col = line.lastIndexOf(pName);
      pushSym(pName, 'port', i, col, rawLines[i].trim().replace(/,\s*$/, '').slice(0, 120), container, { direction: m[1] });
      if (currentUnit()) currentUnit().sym.ports.push({ name: pName, direction: m[1] });
      continue;
    }

    // Interface port in module header: `mdp3_axis_if.snk s_rx_a,`
    m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_$]*)\.([A-Za-z_][A-Za-z0-9_$]*)\s+([A-Za-z_][A-Za-z0-9_$]*)\s*[,)]/);
    if (m && currentUnit() && currentUnit().kind === 'module') {
      const pName = m[3];
      pushSym(pName, 'port', i, line.lastIndexOf(pName), `${m[1]}.${m[2]} ${pName}`, container, { direction: 'interface' });
      currentUnit().sym.ports.push({ name: pName, direction: m[2] });
      continue;
    }

    // Signal / variable declarations: `logic ... sig1, sig2;`
    m = line.match(/^\s*(logic|wire|reg|bit|int|integer|byte|shortint|longint|real|realtime|string|genvar|tri)\s+(?:(?:signed|unsigned)\s+)?(?:\[[^\]]+\]\s*)*([A-Za-z_][A-Za-z0-9_$,\s\[\]:]+?)\s*(?:=|;)/);
    if (m) {
      const declType = m[1];
      const namesPart = m[2].replace(/\[[^\]]*\]/g, '');
      for (const rawName of namesPart.split(',')) {
        const sName = rawName.trim();
        if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(sName) && !SV_KEYWORDS.has(sName)) {
          const col = line.indexOf(sName);
          pushSym(sName, 'signal', i, col, rawLines[i].trim().slice(0, 120), container, { dataType: declType });
        }
      }
      continue;
    }

    // Module / interface instantiation: `<type_name> [#(...)] <inst_name> (`
    m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_$]*)\s+(?:#\s*\([^;]*\)\s*)?([A-Za-z_][A-Za-z0-9_$]*)\s*\(/);
    if (m && !SV_KEYWORDS.has(m[1]) && !SV_KEYWORDS.has(m[2]) && container) {
      instantiations.push({
        parent: container,
        parentFile: filePath,
        childType: m[1],
        instName: m[2],
        line: i,
        col: line.indexOf(m[2])
      });
      pushSym(m[2], 'instance', i, line.indexOf(m[2]), `${m[1]} ${m[2]}`, container, { targetType: m[1] });
      continue;
    }

    // Parameterized multi-line instantiation: `<type_name> #(` followed later by `) <inst_name> (`
    m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_$]*)\s+#\s*\(/);
    if (m && !SV_KEYWORDS.has(m[1]) && container) {
      const childType = m[1];
      for (let j = i + 1; j < Math.min(lines.length, i + 40); j++) {
        const jm = lines[j].match(/^\s*\)\s*([A-Za-z_][A-Za-z0-9_$]*)\s*\(/);
        if (jm && !SV_KEYWORDS.has(jm[1])) {
          instantiations.push({
            parent: container,
            parentFile: filePath,
            childType,
            instName: jm[1],
            line: i,
            col: line.indexOf(childType)
          });
          pushSym(jm[1], 'instance', j, lines[j].indexOf(jm[1]), `${childType} ${jm[1]}`, container, { targetType: childType });
          break;
        }
      }
    }
  }

  return { symbols, instantiations };
}

/**
 * Parse a VHDL (up to IEEE 1076-2019) file into structured symbols and instantiations.
 */
function parseVhdlFile(filePath, rawText) {
  const masked = maskCommentsAndStrings(rawText, true);
  const rawLines = rawText.split(/\r?\n/);
  const lines = masked.split(/\r?\n/);

  const symbols = [];
  const instantiations = [];
  let currentContainer = '';
  let currentUnitSym = null;
  let inArchBody = false;
  let inProcess = false;

  const pushSym = (name, kind, line, col, detail, container, extra = {}) => {
    if (!name || VHDL_KEYWORDS.has(name.toLowerCase())) return;
    symbols.push({
      name,
      kind,
      file: filePath,
      line,
      col,
      endLine: extra.endLine || line,
      detail: detail || '',
      container: container || '',
      doc: extractLeadingComment(rawLines, line, true),
      isVhdl: true,
      ...extra
    });
  };

  // Helper: check if `rest` or the next few non-empty lines begin with `generic map` or `port map`.
  const followedByMap = (lineIdx, rest) => {
    const r = (rest || '').trim();
    if (r) return /^(?:generic|port)\s+map\b/i.test(r);
    let checked = 0;
    for (let j = lineIdx + 1; j < lines.length && checked < 4; j++) {
      const t = lines[j].trim();
      if (!t) continue;
      checked++;
      return /^(?:generic|port)\s+map\b/i.test(t);
    }
    return false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    // Entity / Package / Package Body / Component / Context
    let m = line.match(/^\s*(entity|package\s+body|package|component|context)\s+([A-Za-z][A-Za-z0-9_]*)\s+is\b/i);
    if (m) {
      const kind = m[1].toLowerCase().replace(/\s+/g, ' ');
      const name = m[2];
      const col = line.indexOf(name, line.toLowerCase().indexOf(m[1].toLowerCase()));
      const sym = {
        name,
        kind,
        file: filePath,
        line: i,
        col,
        endLine: i,
        detail: rawLines[i].trim().slice(0, 120),
        container: '',
        doc: extractLeadingComment(rawLines, i, true),
        isVhdl: true,
        ports: [],
        params: []
      };
      symbols.push(sym);
      if (kind !== 'component') {
        currentContainer = name;
        currentUnitSym = sym;
        inArchBody = false;
        inProcess = false;
      }
      continue;
    }

    // Architecture
    m = line.match(/^\s*architecture\s+([A-Za-z][A-Za-z0-9_]*)\s+of\s+([A-Za-z][A-Za-z0-9_]*)\s+is\b/i);
    if (m) {
      const archName = m[1];
      const entName = m[2];
      const sym = {
        name: `${entName}(${archName})`,
        kind: 'architecture',
        file: filePath,
        line: i,
        col: line.indexOf(archName),
        endLine: i,
        detail: rawLines[i].trim().slice(0, 120),
        container: entName,
        entityName: entName,
        archName,
        doc: extractLeadingComment(rawLines, i, true),
        isVhdl: true
      };
      symbols.push(sym);
      currentContainer = entName;
      currentUnitSym = sym;
      inArchBody = false;
      inProcess = false;
      continue;
    }

    // End process
    if (/^\s*end\s+process\b/i.test(line)) {
      inProcess = false;
      continue;
    }

    // End entity / architecture / package (including VHDL-87/93 short forms: `end;` or `end rtl;`)
    if (/^\s*end\s+(?:entity|architecture|package(?:\s+body)?)\b/i.test(line)) {
      if (currentUnitSym) currentUnitSym.endLine = i;
      currentUnitSym = null;
      currentContainer = '';
      inArchBody = false;
      inProcess = false;
      continue;
    }
    if (currentUnitSym && !inProcess && /^\s*end\s*(?:([A-Za-z][A-Za-z0-9_]*)\s*)?;/i.test(line)) {
      const endNameMatch = line.match(/^\s*end\s+([A-Za-z][A-Za-z0-9_]*)\s*;/i);
      const endToken = endNameMatch ? endNameMatch[1].toLowerCase() : '';
      const isUnitEnd = !endToken
        || endToken === (currentUnitSym.archName || '').toLowerCase()
        || endToken === (currentUnitSym.name || '').toLowerCase()
        || endToken === currentContainer.toLowerCase();
      if (isUnitEnd && !VHDL_KEYWORDS.has(endToken)) {
        currentUnitSym.endLine = i;
        currentUnitSym = null;
        currentContainer = '';
        inArchBody = false;
        inProcess = false;
        continue;
      }
    }

    // Enter architecture body on `begin`
    if (currentUnitSym && currentUnitSym.kind === 'architecture' && !inArchBody && /^\s*begin\b/i.test(line)) {
      inArchBody = true;
      continue;
    }

    // VHDL-2019 Mode View: `view <name> of <record_type> is`
    m = line.match(/^\s*view\s+([A-Za-z][A-Za-z0-9_]*)\s+of\s+([A-Za-z][A-Za-z0-9_]*)\s+is\b/i);
    if (m) {
      pushSym(m[1], 'view', i, line.indexOf(m[1]), rawLines[i].trim().slice(0, 120), currentContainer);
      continue;
    }

    // Signal / Variable / Constant
    m = line.match(/^\s*(signal|variable|constant|shared\s+variable)\s+([A-Za-z][A-Za-z0-9_,\s]*?)\s*:\s*([^;:=]+)/i);
    if (m) {
      const kind = m[1].toLowerCase().includes('constant') ? 'constant' : 'signal';
      for (const rawName of m[2].split(',')) {
        const sName = rawName.trim();
        if (/^[A-Za-z][A-Za-z0-9_]*$/.test(sName)) {
          pushSym(sName, kind, i, line.indexOf(sName), rawLines[i].trim().slice(0, 120), currentContainer);
        }
      }
      continue;
    }

    // Type / Subtype
    m = line.match(/^\s*(type|subtype)\s+([A-Za-z][A-Za-z0-9_]*)\s+is\b/i);
    if (m) {
      pushSym(m[2], 'typedef', i, line.indexOf(m[2]), rawLines[i].trim().slice(0, 120), currentContainer);
      continue;
    }

    // Function / Procedure
    m = line.match(/^\s*(?:(?:pure|impure)\s+)?(function|procedure)\s+([A-Za-z][A-Za-z0-9_]*)\b/i);
    if (m) {
      pushSym(m[2], m[1].toLowerCase(), i, line.indexOf(m[2]), rawLines[i].trim().slice(0, 120), currentContainer);
      continue;
    }

    // Port declaration inside entity: `clk : in std_logic;`
    m = line.match(/^\s*([A-Za-z][A-Za-z0-9_,\s]*?)\s*:\s*(in|out|inout|buffer|linkage)\s+([^;)]+)/i);
    if (m && currentUnitSym && currentUnitSym.kind === 'entity') {
      const dir = m[2].toLowerCase();
      for (const rawName of m[1].split(',')) {
        const pName = rawName.trim();
        if (/^[A-Za-z][A-Za-z0-9_]*$/.test(pName) && !VHDL_KEYWORDS.has(pName.toLowerCase())) {
          pushSym(pName, 'port', i, line.indexOf(pName), rawLines[i].trim().slice(0, 120), currentContainer, { direction: dir });
          currentUnitSym.ports.push({ name: pName, direction: dir });
        }
      }
      continue;
    }

    // Process label: `p_fsm : process(...)` or unnamed `process(...)`
    m = line.match(/^\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s*(?:postponed\s+)?process\b/i);
    if (m) {
      inProcess = true;
      pushSym(m[1], 'process', i, line.indexOf(m[1]), rawLines[i].trim().slice(0, 120), currentContainer);
      continue;
    }
    if (inArchBody && /^\s*(?:postponed\s+)?process\b/i.test(line)) {
      inProcess = true;
      continue;
    }

    // Direct entity instantiation: `u_tx : entity work.uart_tx`
    m = line.match(/^\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s*entity\s+(?:[A-Za-z][A-Za-z0-9_]*\.)?([A-Za-z][A-Za-z0-9_]*)/i);
    if (m && currentContainer) {
      instantiations.push({
        parent: currentContainer,
        parentFile: filePath,
        childType: m[2],
        instName: m[1],
        line: i,
        col: line.indexOf(m[1])
      });
      pushSym(m[1], 'instance', i, line.indexOf(m[1]), `entity ${m[2]}`, currentContainer, { targetType: m[2] });
      continue;
    }

    // Classic VHDL component instantiation inside architecture body:
    //   `u0 : CPU port map (...)` or `u_alu : component ALU generic map (...) port map (...)`
    if (currentContainer && inArchBody && !inProcess) {
      m = line.match(/^\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s*(?:component\s+)?(?:[A-Za-z][A-Za-z0-9_]*\.)?([A-Za-z][A-Za-z0-9_]*)\b(.*)$/i);
      if (m) {
        const instLabel = m[1];
        const compType = m[2];
        const rest = m[3] || '';
        if (
          !VHDL_KEYWORDS.has(instLabel.toLowerCase()) &&
          !VHDL_KEYWORDS.has(compType.toLowerCase()) &&
          followedByMap(i, rest)
        ) {
          instantiations.push({
            parent: currentContainer,
            parentFile: filePath,
            childType: compType,
            instName: instLabel,
            line: i,
            col: line.indexOf(instLabel)
          });
          pushSym(instLabel, 'instance', i, line.indexOf(instLabel), `component ${compType}`, currentContainer, { targetType: compType });
          continue;
        }
      }
    }
  }

  return { symbols, instantiations };
}

class HdlProjectIndex {
  constructor() {
    this.fileData = new Map(); // absPath -> { symbols, instantiations, text, isVhdl }
    this.scannedRoots = new Set();
  }

  /**
   * Ensure the project containing `filePath` (via filelist.f or parent dir) is indexed.
   * Handles single-file open or subfolder workspace opens (e.g. opening tb/ directly).
   */
  ensureProjectIndexed(filePath) {
    if (!filePath) return;
    const abs = path.resolve(filePath);
    const dir = path.dirname(abs);
    const parentDir = path.dirname(dir);
    let rootToScan = dir;

    for (const candidate of [dir, parentDir]) {
      const flist = path.join(candidate, 'filelist.f');
      if (fs.existsSync(flist) && fs.statSync(flist).isFile()) {
        rootToScan = candidate;
        break;
      }
    }

    const isTmp = rootToScan.startsWith('/tmp') || rootToScan.startsWith('/var') || rootToScan.startsWith('/private/var');
    if (!isTmp && !this.scannedRoots.has(rootToScan)) {
      this.scannedRoots.add(rootToScan);
      this.scanDirectory(rootToScan);
    }
    if (!this.fileData.has(abs)) {
      this.indexFileFromDisk(abs);
    }
  }

  indexFileText(filePath, text, meta = {}) {
    const abs = path.resolve(filePath);
    if (!isHdlFile(abs, text)) return false;
    const existing = this.fileData.get(abs);
    if (existing && existing.text === text) {
      if (meta.mtimeMs !== undefined) existing.mtimeMs = meta.mtimeMs;
      if (meta.size !== undefined) existing.size = meta.size;
      return false;
    }
    const dslx = isDslxFile(abs);
    const pKind = dslx ? null : detectPypelinecKind(abs, text);
    const isVhdl = !dslx && !pKind && isVhdlFile(abs);
    const parsed = dslx
      ? parseDslxFile(abs, text)
      : pKind === 'pipelinec'
        ? parsePipelinecFile(abs, text)
        : pKind === 'pypeline'
          ? parsePypelineFile(abs, text)
          : isVhdl
            ? parseVhdlFile(abs, text)
            : parseSvFile(abs, text);
    this.fileData.set(abs, {
      ...parsed,
      text,
      isVhdl,
      isDslx: dslx,
      isPipelinec: pKind === 'pipelinec',
      isPypeline: pKind === 'pypeline',
      mtimeMs: meta.mtimeMs !== undefined ? meta.mtimeMs : (existing ? existing.mtimeMs : 0),
      size: meta.size !== undefined ? meta.size : Buffer.byteLength(text, 'utf8')
    });
    return true;
  }

  indexFileFromDisk(filePath) {
    try {
      const abs = path.resolve(filePath);
      if (!fs.existsSync(abs) || !isHdlFile(abs)) return false;
      const stat = fs.statSync(abs);
      if (!stat.isFile()) return false;
      const existing = this.fileData.get(abs);
      if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
        return false;
      }
      const text = fs.readFileSync(abs, 'utf8');
      return this.indexFileText(abs, text, { mtimeMs: stat.mtimeMs, size: stat.size });
    } catch (_) {
      return false;
    }
  }

  removeFile(filePath) {
    this.fileData.delete(path.resolve(filePath));
  }

  _shouldSkipDir(name) {
    if (name.startsWith('.') || name.startsWith('obj_dir') || name.startsWith('sim_build')) return true;
    return (
      name === 'node_modules' ||
      name === 'build' ||
      name === 'work' ||
      name === 'xsim.dir' ||
      name === 'oss-cad-suite' ||
      name === 'pipelinec_output' ||
      name === 'xls_output' ||
      name === '__pycache__' ||
      name.endsWith('.sim') ||
      name.endsWith('.cache') ||
      name.endsWith('.runs')
    );
  }

  _collectHdlFilesInDir(dirPath, maxDepth = 6) {
    const found = [];
    const walk = (dir, depth) => {
      if (depth > maxDepth) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!this._shouldSkipDir(e.name)) walk(full, depth + 1);
        } else if (e.isFile() && isHdlFile(full)) {
          found.push(full);
        }
      }
    };
    walk(dirPath, 0);
    return found;
  }

  scanDirectory(dirPath, maxDepth = 6) {
    for (const f of this._collectHdlFilesInDir(dirPath, maxDepth)) {
      this.indexFileFromDisk(f);
    }
  }

  /**
   * Non-blocking chunked workspace scanner that reports progress to the status bar
   * without ever stalling VSCode activation or context menus.
   */
  scanDirectoryAsync(dirPath, onProgress, maxDepth = 6) {
    const files = this._collectHdlFilesInDir(dirPath, maxDepth);
    const total = files.length;
    let idx = 0;
    return new Promise((resolve) => {
      const step = () => {
        const end = Math.min(total, idx + 8);
        for (; idx < end; idx++) {
          this.indexFileFromDisk(files[idx]);
        }
        if (onProgress) onProgress(idx, total);
        if (idx < total) {
          setImmediate(step);
        } else {
          resolve(total);
        }
      };
      setImmediate(step);
    });
  }

  getAllSymbols() {
    const out = [];
    for (const data of this.fileData.values()) {
      for (const s of data.symbols) out.push(s);
    }
    return out;
  }

  getFileSymbols(filePath) {
    const data = this.fileData.get(path.resolve(filePath));
    return data ? data.symbols : [];
  }

  getAllInstantiations() {
    const out = [];
    for (const data of this.fileData.values()) {
      for (const inst of data.instantiations) out.push(inst);
    }
    return out;
  }

  /**
   * Resolve symbol definitions matching `name`, prioritizing:
   * 1. Explicit container/scope (`pkg::name` or `iface.name`)
   * 2. Local declarations in `currentFile`
   * 3. Design units (`module`, `entity`, `interface`, `package`, `class`)
   * 4. Workspace-wide declarations
   */
  findDefinitions(name, { currentFile, scopePrefix, isVhdl } = {}) {
    if (!name) return [];
    const cleanName = name.startsWith('`') ? name.slice(1) : name;
    const matchName = (s) => isVhdl
      ? s.name.toLowerCase() === cleanName.toLowerCase()
      : s.name === cleanName;

    const all = this.getAllSymbols().filter(matchName);
    if (all.length === 0) return [];

    // If qualified `pkg::sym` or `inst.member`, narrow by container or targetType
    if (scopePrefix) {
      let targetContainer = scopePrefix;
      // Check if scopePrefix is an instance name (e.g. `if_rx_a.tvalid` -> `mdp3_axis_if`)
      const instSym = this.getFileSymbols(currentFile || '').find(
        s => s.kind === 'instance' && s.name === scopePrefix && s.targetType
      );
      if (instSym) targetContainer = instSym.targetType;
      const scoped = all.filter(s =>
        isVhdl
          ? s.container.toLowerCase() === targetContainer.toLowerCase()
          : s.container === targetContainer
      );
      if (scoped.length > 0) return scoped;
    }

    const absCur = currentFile ? path.resolve(currentFile) : '';
    const designKinds = new Set(['module', 'entity', 'interface', 'package', 'class', 'program', 'component']);

    // Rank candidates
    return all.sort((a, b) => {
      const aDesign = designKinds.has(a.kind) ? 0 : 1;
      const bDesign = designKinds.has(b.kind) ? 0 : 1;
      const aLocal = a.file === absCur ? 0 : 1;
      const bLocal = b.file === absCur ? 0 : 1;
      // Prefer local non-instance declaration for signals/ports; prefer design unit for module types
      const aInst = a.kind === 'instance' ? 1 : 0;
      const bInst = b.kind === 'instance' ? 1 : 0;
      if (aLocal !== bLocal && aDesign === bDesign) return aLocal - bLocal;
      if (aDesign !== bDesign) return aDesign - bDesign;
      if (aInst !== bInst) return aInst - bInst;
      return aLocal - bLocal;
    });
  }

  /**
   * Find all comment-free word-boundary references to `name` across indexed workspace files.
   */
  findReferences(name, { isVhdl, onlyFile } = {}) {
    if (!name) return [];
    const cleanName = name.startsWith('`') ? name.slice(1) : name;
    const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\b`, isVhdl ? 'gi' : 'g');
    const refs = [];

    const targets = onlyFile
      ? [[path.resolve(onlyFile), this.fileData.get(path.resolve(onlyFile))]]
      : Array.from(this.fileData.entries());

    for (const [filePath, data] of targets) {
      if (!data) continue;
      const masked = data.isDslx
        ? maskDslxComments(data.text)
        : data.isPipelinec
          ? maskCComments(data.text)
          : data.isPypeline
            ? maskPyComments(data.text)
            : maskCommentsAndStrings(data.text, data.isVhdl);
      const lines = masked.split(/\r?\n/);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(lines[lineIdx])) !== null) {
          refs.push({
            file: filePath,
            line: lineIdx,
            startCol: m.index,
            endCol: m.index + m[0].length
          });
        }
      }
    }
    return refs;
  }
}

module.exports = {
  HdlProjectIndex,
  isHdlFile,
  isVhdlFile,
  isPipelinecFile,
  isPypelineFile,
  isDslxFile,
  maskCommentsAndStrings,
  SV_EXTS,
  VHDL_EXTS,
  PIPELINEC_DEDICATED_EXTS,
  PYPELINE_DEDICATED_EXTS,
  DSLX_EXTS
};
