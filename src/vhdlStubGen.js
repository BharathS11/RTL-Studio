'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isVhdlFile } = require('./hdlIndex');

const SV_KEYWORDS = new Set([
  'module', 'endmodule', 'interface', 'endinterface', 'package', 'endpackage',
  'program', 'endprogram', 'class', 'endclass', 'function', 'endfunction',
  'task', 'endtask', 'begin', 'end', 'if', 'else', 'for', 'while', 'do',
  'repeat', 'forever', 'case', 'casex', 'casez', 'endcase', 'default',
  'always', 'always_ff', 'always_comb', 'always_latch', 'initial', 'final',
  'assign', 'wire', 'reg', 'logic', 'bit', 'byte', 'shortint', 'int', 'longint',
  'integer', 'real', 'realtime', 'time', 'string', 'void', 'input', 'output',
  'inout', 'ref', 'parameter', 'localparam', 'typedef', 'struct', 'union',
  'enum', 'generate', 'endgenerate', 'genvar', 'return', 'break', 'continue',
  'assert', 'assume', 'cover', 'property', 'sequence', 'clocking', 'modport',
  'import', 'export', 'extern', 'virtual', 'static', 'automatic', 'const',
  'signed', 'unsigned', 'tri', 'tri0', 'tri1', 'wand', 'wor', 'supply0',
  'supply1', 'buf', 'not', 'and', 'nand', 'or', 'nor', 'xor', 'xnor',
  'bufif0', 'bufif1', 'notif0', 'notif1', 'pmos', 'nmos', 'cmos', 'tran',
  'pullup', 'pulldown', 'wait', 'fork', 'join', 'join_any', 'join_none',
  'disable', 'force', 'release', 'deassign', 'defparam', 'specparam',
  'specify', 'endspecify', 'primitive', 'endprimitive', 'table', 'endtable'
]);

/**
 * Strip VHDL `--` line comments while preserving line count and string literals.
 */
function stripVhdlComments(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map(line => line.replace(/--.*$/, ''))
    .join('\n');
}

/**
 * Strip Verilog/SV `//` and `/* ... *\/` comments while preserving newlines.
 */
function stripSvComments(text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\r\n]/g, ' '))
    .replace(/\/\/.*/g, '');
}

/**
 * Find the matching closing parenthesis for the `(` at `openIdx`.
 */
function findMatchingParen(text, openIdx) {
  if (openIdx < 0 || text[openIdx] !== '(') return -1;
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
 * Split a string by `sep` at parenthesis depth 0.
 */
function splitTopLevel(text, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Safely evaluate a simple VHDL integer arithmetic expression (supports +, -, *, /,
 * unary +/-, parentheses, integer literals, and identifier lookups in `constantsMap`).
 * Returns a finite integer or `null` if any symbol is unresolved.
 */
function evalVhdlIntExpr(expr, constantsMap) {
  if (expr == null) return null;
  let s = String(expr).trim();
  if (!s) return null;

  // Replace known constants (case-insensitive)
  let unresolved = false;
  s = s.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (_, ident) => {
    const key = ident.toLowerCase();
    if (constantsMap && constantsMap.has(key)) {
      return String(constantsMap.get(key));
    }
    unresolved = true;
    return ident;
  });
  if (unresolved) return null;

  // Only allow digits, whitespace, and basic arithmetic operators
  if (!/^[0-9+\-*/()\s]+$/.test(s)) return null;

  // Recursive descent parser for +, -, *, /, unary +/-, ()
  let pos = 0;
  const skipWs = () => { while (pos < s.length && /\s/.test(s[pos])) pos++; };
  const parseExpr = () => {
    let val = parseTerm();
    if (val === null) return null;
    while (true) {
      skipWs();
      const op = s[pos];
      if (op === '+' || op === '-') {
        pos++;
        const rhs = parseTerm();
        if (rhs === null) return null;
        val = op === '+' ? val + rhs : val - rhs;
      } else {
        break;
      }
    }
    return val;
  };
  const parseTerm = () => {
    let val = parseUnary();
    if (val === null) return null;
    while (true) {
      skipWs();
      const op = s[pos];
      if (op === '*' || op === '/') {
        pos++;
        const rhs = parseUnary();
        if (rhs === null || (op === '/' && rhs === 0)) return null;
        val = op === '*' ? val * rhs : Math.trunc(val / rhs);
      } else {
        break;
      }
    }
    return val;
  };
  const parseUnary = () => {
    skipWs();
    if (s[pos] === '+') { pos++; return parseUnary(); }
    if (s[pos] === '-') {
      pos++;
      const v = parseUnary();
      return v === null ? null : -v;
    }
    return parsePrimary();
  };
  const parsePrimary = () => {
    skipWs();
    if (s[pos] === '(') {
      pos++;
      const v = parseExpr();
      skipWs();
      if (s[pos] !== ')') return null;
      pos++;
      return v;
    }
    const start = pos;
    while (pos < s.length && /[0-9]/.test(s[pos])) pos++;
    if (pos === start) return null;
    return parseInt(s.slice(start, pos), 10);
  };

  const result = parseExpr();
  skipWs();
  if (result === null || pos !== s.length || !Number.isFinite(result)) return null;
  return Math.trunc(result);
}

/**
 * Extract integer/natural/positive constants from a set of VHDL files so vector
 * port ranges like `std_logic_vector(C_DBUS_WIDTH-1 downto 0)` resolve accurately.
 */
function extractVhdlConstants(vhdlFiles) {
  const rawDefs = [];
  const constRe = /\bconstant\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?:integer|natural|positive)\b[^:;]*?:=\s*([^;]+);/gi;

  for (const file of vhdlFiles || []) {
    let text;
    try { text = stripVhdlComments(fs.readFileSync(file, 'utf8')); } catch (_) { continue; }
    let m;
    while ((m = constRe.exec(text)) !== null) {
      rawDefs.push({ name: m[1].toLowerCase(), expr: m[2].trim() });
    }
  }

  const resolved = new Map();
  // Fixed-point resolution (up to 6 passes for chained constants)
  for (let pass = 0; pass < 6; pass++) {
    let progress = false;
    for (const def of rawDefs) {
      if (resolved.has(def.name)) continue;
      const val = evalVhdlIntExpr(def.expr, resolved);
      if (val !== null) {
        resolved.set(def.name, val);
        progress = true;
      }
    }
    if (!progress) break;
  }
  return resolved;
}

/**
 * Parse all `entity <name> is ... end [entity] [<name>];` declarations in a VHDL file,
 * extracting generics, ports (direction + resolved width), and 1-based line numbers.
 */
function parseVhdlEntities(filePath, text, globalConstants = new Map()) {
  const clean = stripVhdlComments(text);
  const entities = [];
  const entityRe = /\bentity\s+([A-Za-z_][A-Za-z0-9_]*)\s+is\b/gi;

  let m;
  while ((m = entityRe.exec(clean)) !== null) {
    const name = m[1];
    const startOffset = m.index;
    const startLine = clean.slice(0, startOffset).split('\n').length; // 1-based
    const bodyStart = m.index + m[0].length;
    const endRe = new RegExp(`\\bend\\s+(?:entity\\s+)?(?:${name}\\s*)?;`, 'i');
    const rest = clean.slice(bodyStart);
    const endMatch = endRe.exec(rest);
    const body = endMatch ? rest.slice(0, endMatch.index) : rest;

    // 1. Parse generic (...) clause if present
    const generics = [];
    const localConsts = new Map(globalConstants);
    const genericMatch = /\bgeneric\s*\(/i.exec(body);
    if (genericMatch) {
      const openIdx = genericMatch.index + genericMatch[0].length - 1;
      const closeIdx = findMatchingParen(body, openIdx);
      if (closeIdx > openIdx) {
        const genericBlock = body.slice(openIdx + 1, closeIdx);
        for (const decl of splitTopLevel(genericBlock, ';')) {
          const trimmed = decl.trim();
          if (!trimmed) continue;
          const gm = trimmed.match(/^([A-Za-z_][A-Za-z0-9_,\s]*)\s*:\s*([^:=]+?)(?:\s*:=\s*([\s\S]+))?$/);
          if (!gm) continue;
          const names = gm[1].split(',').map(s => s.trim()).filter(Boolean);
          const rawDefault = (gm[3] || '').trim();
          let numVal = evalVhdlIntExpr(rawDefault, localConsts);
          if (numVal === null) {
            if (/^true$/i.test(rawDefault)) numVal = 1;
            else if (/^false$/i.test(rawDefault)) numVal = 0;
            else numVal = 0;
          }
          for (const gName of names) {
            generics.push({ name: gName, defaultVal: numVal });
            if (!localConsts.has(gName.toLowerCase())) {
              localConsts.set(gName.toLowerCase(), numVal);
            }
          }
        }
      }
    }

    // 2. Parse port (...) clause if present
    const ports = [];
    const portMatch = /\bport\s*\(/i.exec(body);
    if (portMatch) {
      const openIdx = portMatch.index + portMatch[0].length - 1;
      const closeIdx = findMatchingParen(body, openIdx);
      if (closeIdx > openIdx) {
        const portBlock = body.slice(openIdx + 1, closeIdx);
        for (const decl of splitTopLevel(portBlock, ';')) {
          const trimmed = decl.trim();
          if (!trimmed) continue;
          const pm = trimmed.match(/^([A-Za-z_][A-Za-z0-9_,\s]*)\s*:\s*(in|out|inout|buffer|linkage)\s+([\s\S]+)$/i);
          if (!pm) continue;
          const pNames = pm[1].split(',').map(s => s.trim()).filter(Boolean);
          const rawDir = pm[2].toLowerCase();
          const dir = rawDir === 'in'
            ? 'input'
            : (rawDir === 'out' || rawDir === 'buffer')
              ? 'output'
              : 'inout';
          // Strip optional default value `:= ...`
          const typeStr = pm[3].replace(/:=[\s\S]*$/, '').trim();
          const range = parseVhdlPortRange(typeStr, localConsts);
          for (const pName of pNames) {
            ports.push({ name: pName, direction: dir, range });
          }
        }
      }
    }

    entities.push({
      name,
      file: path.resolve(filePath),
      line: startLine,
      generics,
      ports
    });
  }

  return entities;
}

/**
 * Convert a VHDL port type string (e.g. `std_logic`, `std_logic_vector(63 downto 0)`)
 * into a Verilog range string (e.g. `""` for scalar, `"[63:0]"` for vector).
 */
function parseVhdlPortRange(typeStr, constantsMap) {
  const vecMatch = typeStr.match(/\b(?:std_logic_vector|std_ulogic_vector|bit_vector|unsigned|signed)\s*\(([\s\S]+)\)/i);
  if (!vecMatch) {
    if (/\b(?:integer|natural|positive)\b/i.test(typeStr)) return '[31:0]';
    return '';
  }
  const inner = vecMatch[1].trim();
  const rangeMatch = inner.match(/^([\s\S]+?)\s+(downto|to)\s+([\s\S]+)$/i);
  if (!rangeMatch) return '[31:0]';

  const left = evalVhdlIntExpr(rangeMatch[1], constantsMap);
  const dir = rangeMatch[2].toLowerCase();
  const right = evalVhdlIntExpr(rangeMatch[3], constantsMap);
  if (left !== null && right !== null) {
    const hi = dir === 'downto' ? left : right;
    const lo = dir === 'downto' ? right : left;
    if (hi >= lo) return `[${hi}:${lo}]`;
    return `[${lo}:${hi}]`;
  }
  return '[31:0]';
}

/**
 * Discover VHDL files relevant to a Verilog/SV file in a mixed-language project:
 * combines explicitly supplied project VHDL files (libraries + source folders),
 * `filelist.f` entries, and conventional sibling directories (`rtl/`, `src/`, `vhdl/`, etc.).
 */
function collectMixedVhdlFiles(targetFile, extraVhdlFiles = []) {
  const seen = new Set();
  const out = [];
  const add = (f) => {
    if (!f) return;
    const abs = path.resolve(f);
    if (seen.has(abs) || !isVhdlFile(abs)) return;
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        seen.add(abs);
        out.push(abs);
      }
    } catch (_) {}
  };

  for (const f of extraVhdlFiles || []) add(f);

  if (targetFile) {
    const absTarget = path.resolve(targetFile);
    const dir = path.dirname(absTarget);
    const parentDir = path.dirname(dir);

    for (const candidateDir of [dir, parentDir]) {
      const flist = path.join(candidateDir, 'filelist.f');
      if (fs.existsSync(flist) && fs.statSync(flist).isFile()) {
        try {
          const lines = fs.readFileSync(flist, 'utf8').split(/\r?\n/);
          for (const raw of lines) {
            const line = raw.split('//')[0].split('#')[0].trim();
            if (!line || line.startsWith('-') || line.startsWith('+')) continue;
            add(path.resolve(candidateDir, line));
          }
        } catch (_) {}
        break;
      }
    }

    const scanDirs = [dir];
    for (const sub of ['rtl', 'src', 'vhdl', 'hdl', 'pkg', 'packages', 'cores', 'ip']) {
      const sib = path.join(parentDir, sub);
      if (sib !== dir && fs.existsSync(sib) && fs.statSync(sib).isDirectory()) {
        scanDirs.push(sib);
      }
    }
    for (const sd of scanDirs) {
      try {
        for (const e of fs.readdirSync(sd).sort()) {
          add(path.join(sd, e));
        }
      } catch (_) {}
    }
  }

  return out;
}

/**
 * Scan Verilog/SV files for:
 *  - `definedModules`: module names already defined in Verilog/SV (exact casing)
 *  - `instantiations`: map of lowercase module type -> { exactNames: Set, portCasing: Map<lower, exact>, paramCasing: Map<lower, exact> }
 */
function extractVerilogInstantiationRefs(svFiles) {
  const definedModules = new Set();
  const instantiations = new Map();

  const modDefRe = /\bmodule\s+(?:automatic\s+|static\s+)?([A-Za-z_][A-Za-z0-9_$]*)/g;
  // Matches `<Type> [#(...)] <instName> (`
  const instRe = /(?:^|[;})\s])([A-Za-z_][A-Za-z0-9_$]*)\s*(?:#\s*\(([\s\S]*?)\)\s*)?([A-Za-z_][A-Za-z0-9_$]*)\s*\(/g;

  for (const f of svFiles || []) {
    let raw;
    try { raw = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    const text = stripSvComments(raw);

    let dm;
    while ((dm = modDefRe.exec(text)) !== null) {
      definedModules.add(dm[1]);
    }

    let im;
    while ((im = instRe.exec(text)) !== null) {
      const modType = im[1];
      const paramChunk = im[2] || '';
      const instName = im[3];
      if (SV_KEYWORDS.has(modType.toLowerCase()) || SV_KEYWORDS.has(instName.toLowerCase())) continue;

      const openParenIdx = im.index + im[0].length - 1;
      const closeParenIdx = findMatchingParen(text, openParenIdx);
      const portChunk = closeParenIdx > openParenIdx ? text.slice(openParenIdx + 1, closeParenIdx) : '';

      const lowerType = modType.toLowerCase();
      let entry = instantiations.get(lowerType);
      if (!entry) {
        entry = {
          exactNames: new Set(),
          portCasing: new Map(),
          paramCasing: new Map()
        };
        instantiations.set(lowerType, entry);
      }
      entry.exactNames.add(modType);

      const namedPortRe = /\.([A-Za-z_][A-Za-z0-9_$]*)\s*\(/g;
      let pm;
      while ((pm = namedPortRe.exec(portChunk)) !== null) {
        const pName = pm[1];
        if (!entry.portCasing.has(pName.toLowerCase())) {
          entry.portCasing.set(pName.toLowerCase(), pName);
        }
      }
      if (paramChunk) {
        let gm;
        while ((gm = namedPortRe.exec(paramChunk)) !== null) {
          const gName = gm[1];
          if (!entry.paramCasing.has(gName.toLowerCase())) {
            entry.paramCasing.set(gName.toLowerCase(), gName);
          }
        }
      }
    }
  }

  return { definedModules, instantiations };
}

/**
 * Format a single Verilog-2001/SV `(* blackbox *)` module stub for a VHDL entity,
 * aligning module and port casings to the Verilog instantiation site(s) since VHDL
 * is case-insensitive while Verilog/slang is case-sensitive.
 */
function formatVerilogBlackboxStub(entity, verilogModuleName, portCasingMap, paramCasingMap) {
  const lines = [];
  lines.push(`// Auto-generated RTLStudio blackbox stub for VHDL entity '${entity.name}' (${entity.file}:${entity.line})`);
  lines.push('(* blackbox *)');

  const paramDecls = (entity.generics || []).map(g => {
    const pName = (paramCasingMap && paramCasingMap.get(g.name.toLowerCase())) || g.name;
    return `  parameter ${pName} = ${g.defaultVal}`;
  });

  const seenPorts = new Set();
  const portDecls = [];
  for (const p of entity.ports || []) {
    const pName = (portCasingMap && portCasingMap.get(p.name.toLowerCase())) || p.name;
    const key = pName;
    if (seenPorts.has(key)) continue;
    seenPorts.add(key);
    const rangePart = p.range ? ` ${p.range}` : '';
    portDecls.push(`  ${p.direction} wire${rangePart} ${pName}`);
  }

  // If the Verilog instantiation connects a port not parsed from VHDL, still emit nothing bogus;
  // all standard VHDL ports are covered above.
  if (paramDecls.length > 0) {
    lines.push(`module ${verilogModuleName} #(`);
    lines.push(paramDecls.join(',\n'));
    lines.push(') (');
  } else {
    lines.push(`module ${verilogModuleName} (`);
  }
  if (portDecls.length > 0) {
    lines.push(portDecls.join(',\n'));
  }
  lines.push(');');
  lines.push('endmodule');
  return lines.join('\n');
}

/**
 * Generate a temporary Verilog blackbox stub file for any VHDL entities instantiated
 * by `svFiles`. Returns `{ stubFile, stubCode, stubbedModules, stubOriginMap, vhdlFiles, cleanup }`.
 * When no VHDL entities are referenced (pure Verilog/SV project), no temp file is created.
 */
function generateVhdlBlackboxStubs({ targetFile, svFiles, extraVhdlFiles = [] }) {
  const empty = {
    stubFile: null,
    stubCode: '',
    stubbedModules: [],
    stubOriginMap: new Map(),
    vhdlFiles: [],
    cleanup: () => {}
  };

  const vhdlFiles = collectMixedVhdlFiles(targetFile, extraVhdlFiles);
  if (vhdlFiles.length === 0) return empty;

  const { definedModules, instantiations } = extractVerilogInstantiationRefs(svFiles || (targetFile ? [targetFile] : []));
  if (instantiations.size === 0) return empty;

  const constantsMap = extractVhdlConstants(vhdlFiles);
  const vhdlEntitiesByLower = new Map();
  for (const vf of vhdlFiles) {
    let text;
    try { text = fs.readFileSync(vf, 'utf8'); } catch (_) { continue; }
    for (const ent of parseVhdlEntities(vf, text, constantsMap)) {
      const key = ent.name.toLowerCase();
      if (!vhdlEntitiesByLower.has(key)) {
        vhdlEntitiesByLower.set(key, ent);
      }
    }
  }
  if (vhdlEntitiesByLower.size === 0) return empty;

  const stubBlocks = [];
  const stubbedModules = [];
  const stubOriginMap = new Map();
  const usedVhdlFiles = new Set();

  for (const [lowerType, instInfo] of instantiations.entries()) {
    const ent = vhdlEntitiesByLower.get(lowerType);
    if (!ent) continue;

    for (const exactName of instInfo.exactNames) {
      if (definedModules.has(exactName)) continue;
      stubBlocks.push(formatVerilogBlackboxStub(ent, exactName, instInfo.portCasing, instInfo.paramCasing));
      stubbedModules.push(exactName);
      usedVhdlFiles.add(ent.file);
      stubOriginMap.set(exactName, {
        file: ent.file,
        startLine: ent.line,
        startCol: 1,
        endLine: ent.line,
        endCol: 1
      });
    }
  }

  if (stubBlocks.length === 0) return empty;

  const stubCode = stubBlocks.join('\n\n') + '\n';
  const randTag = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const stubFile = path.join(os.tmpdir(), `rtl_vhdl_stubs_${randTag}.v`);
  fs.writeFileSync(stubFile, stubCode, 'utf8');

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { fs.unlinkSync(stubFile); } catch (_) {}
  };

  return {
    stubFile,
    stubCode,
    stubbedModules,
    stubOriginMap,
    vhdlFiles: Array.from(usedVhdlFiles).sort(),
    cleanup
  };
}

module.exports = {
  SV_KEYWORDS,
  stripSvComments,
  findMatchingParen,
  collectMixedVhdlFiles,
  extractVhdlConstants,
  parseVhdlEntities,
  parseVhdlPortRange,
  extractVerilogInstantiationRefs,
  formatVerilogBlackboxStub,
  generateVhdlBlackboxStubs,
  evalVhdlIntExpr
};
