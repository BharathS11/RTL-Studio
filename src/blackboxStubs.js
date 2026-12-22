'use strict';

/**
 * Black boxes for modules whose source is not available.
 *
 * `read_slang` rejects a whole design when a single instantiated module is unknown, so
 * one missing vendor IP used to cost the entire schematic. This module:
 *   1. follows the hierarchy below the module being viewed and pulls in project files
 *      (from any folder) that define the instantiated modules and packages, and
 *   2. writes `(* blackbox *)` stubs for whatever is still undefined.
 *
 * Stub pin widths come from slang's own elaboration of the connections. Pin directions
 * come from the vendor cell library shipped with Yosys when it knows the module, and are
 * otherwise inferred from what else drives each connected net.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const toolPaths = require('./toolPaths');
const { slangStdArgs } = require('./languageStandards');
const { getCompileArgs } = require('./toolArgs');
const { SV_KEYWORDS, findMatchingParen, stripSvComments } = require('./vhdlStubGen');

const SV_FILE_RE = /\.(v|vh|sv|svh|vl)$/i;
const MAX_PARSE_BYTES = 16 * 1024 * 1024;

const fileCache = new Map(); // abs path -> { stamp, parsed }

// ---------------------------------------------------------------------------
// Source scan: which modules/packages does a file define, and what does it use?
// ---------------------------------------------------------------------------

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map(s => s.trim()).filter(Boolean);
}

function parseParamOverrides(text) {
  return splitTopLevel(text).map((part, idx) => {
    const m = /^\.\s*([A-Za-z_][\w$]*)\s*\(([\s\S]*)\)$/.exec(part);
    const value = (m ? m[2] : part).trim();
    return {
      name: m ? m[1] : `P${idx}`,
      isType: /^(?:logic|bit|reg|byte|int|integer|shortint|longint)\b/.test(value) || /^(?:\w+::)?\w+_t$/.test(value)
    };
  });
}

function parseInstantiations(text) {
  const out = [];
  const re = /(?<![`$.\w])([A-Za-z_][\w$]*)\s*(?:#\s*\(|\s([A-Za-z_][\w$]*)\s*(?:\[[^\]]*\]\s*)*\()/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const type = m[1];
    if (SV_KEYWORDS.has(type)) {
      re.lastIndex = m.index + type.length;
      continue;
    }
    let inst = m[2];
    const params = [];
    if (!inst) {
      const open = m.index + m[0].length - 1;
      const close = findMatchingParen(text, open);
      const tail = close > 0 && /^\s*([A-Za-z_][\w$]*)\s*(?:\[[^\]]*\]\s*)*\(/.exec(text.slice(close + 1, close + 400));
      if (!tail) continue;
      inst = tail[1];
      params.push(...parseParamOverrides(text.slice(open + 1, close)));
      re.lastIndex = close + 1 + tail[0].length;
    }
    if (SV_KEYWORDS.has(inst)) continue;
    out.push({ type, inst, params });
  }
  return out;
}

function parseText(rawText) {
  const text = stripSvComments(rawText).replace(/"(?:\\.|[^"\\\r\n])*"/g, '""');
  const units = new Map();
  const unitRe = /\b(module|macromodule|package|interface|program|primitive)\s+(?:automatic\s+|static\s+)?([A-Za-z_][\w$]*)([\s\S]*?)\bend(?:module|package|interface|program|primitive)\b/g;
  let m;
  while ((m = unitRe.exec(text)) !== null) {
    const kind = m[1] === 'macromodule' ? 'module' : m[1];
    const body = m[3];
    let depth = 0;
    let headerEnd = -1;
    for (let i = 0; i < body.length; i++) {
      if (body[i] === '(') depth++;
      else if (body[i] === ')') depth--;
      else if (body[i] === ';' && depth === 0) { headerEnd = i; break; }
    }
    const content = body.slice(headerEnd + 1)
      .replace(/\(\*[\s\S]*?\*\)/g, '')
      .replace(/\b(?:input|output|inout|parameter)\b[^;]*;/g, '')
      .trim();
    const packages = new Set();
    for (const p of body.matchAll(/\b([A-Za-z_][\w$]*)\s*::/g)) packages.add(p[1]);
    units.set(m[2], {
      kind,
      line: text.slice(0, m.index).split('\n').length,
      isStub: kind === 'module' && content === '' && /\b(?:input|output|inout)\b/.test(body),
      instances: kind === 'package' ? [] : parseInstantiations(body.slice(headerEnd + 1)),
      packages: [...packages]
    });
  }
  const filePackages = [...text.matchAll(/\bimport\s+([A-Za-z_][\w$]*)\s*::/g)].map(x => x[1]);
  const includes = [...rawText.matchAll(/^\s*`include\s+"([^"]+)"/gm)].map(x => x[1]);
  return { units, filePackages, includes };
}

/** Parse `file`, reusing the previous result while its size and mtime are unchanged. */
function parseFile(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  if (!st.isFile() || st.size > MAX_PARSE_BYTES) return null;
  const stamp = `${st.size}:${st.mtimeMs}`;
  const hit = fileCache.get(file);
  if (hit && hit.stamp === stamp) return hit.parsed;
  let parsed = null;
  try { parsed = parseText(fs.readFileSync(file, 'utf8')); } catch (_) {}
  fileCache.set(file, { stamp, parsed });
  return parsed;
}

/** Lower is better when several project files define the same module. */
function definitionRank(file, unit, targetDir) {
  const netlist = /_(?:sim_)?netlist\.s?v$/i.test(file) ? 1000 : 0;
  const distance = path.relative(targetDir, file).split(path.sep).length;
  return netlist + (unit.isStub ? 500 : 0) + distance;
}

/**
 * Follow the hierarchy below `topModule`, resolving definitions first from `files` and
 * then from `searchFiles` (the rest of the project).
 *
 * @returns {{ extraFiles, closureFiles, unresolved, definitions, instances, includeDirs }}
 */
function resolveDesignClosure({ targetFile, topModule, files, searchFiles = [] }) {
  const targetDir = path.dirname(path.resolve(targetFile));
  const primary = [...new Set((files || []).map(f => path.resolve(f)))].filter(f => SV_FILE_RE.test(f));
  const primarySet = new Set(primary);
  const others = [...new Set((searchFiles || []).map(f => path.resolve(f)))]
    .filter(f => SV_FILE_RE.test(f) && !primarySet.has(f));

  const defs = new Map(); // name -> { file, unit }
  const indexFiles = (list) => {
    const found = new Map();
    for (const file of list) {
      const parsed = parseFile(file);
      if (!parsed) continue;
      for (const [name, unit] of parsed.units) {
        const rank = definitionRank(file, unit, targetDir);
        const prev = found.get(name);
        if (!prev || rank < prev.rank) found.set(name, { file, unit, rank });
      }
    }
    for (const [name, d] of found) if (!defs.has(name)) defs.set(name, d);
  };
  indexFiles(primary);
  indexFiles(others);

  const closure = new Set();
  const instances = new Map(); // type -> [{ inst, params }]
  const unresolved = new Set();
  const seen = new Set();
  const queue = [];
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    queue.push(name);
  };
  const addFile = (file) => {
    if (closure.has(file)) return;
    closure.add(file);
    const parsed = parseFile(file);
    for (const p of (parsed && parsed.filePackages) || []) if (defs.has(p)) visit(p);
  };

  addFile(path.resolve(targetFile));
  visit(topModule);
  while (queue.length) {
    const name = queue.shift();
    const def = defs.get(name);
    if (!def) {
      if (name !== topModule) unresolved.add(name);
      continue;
    }
    addFile(def.file);
    for (const p of def.unit.packages) if (defs.has(p)) visit(p);
    for (const i of def.unit.instances) {
      if (!instances.has(i.type)) instances.set(i.type, []);
      instances.get(i.type).push(i);
      visit(i.type);
    }
  }

  const includeNames = new Set();
  for (const f of closure) {
    const parsed = parseFile(f);
    for (const inc of (parsed && parsed.includes) || []) includeNames.add(path.basename(inc));
  }
  const includeDirs = [...new Set([...primary, ...others]
    .filter(f => includeNames.has(path.basename(f)))
    .map(f => path.dirname(f)))];

  const packageRank = f => ([...parseFile(f).units.values()].some(u => u.kind === 'package') ? 0 : 1);
  const closureFiles = [...closure].filter(f => parseFile(f)).sort((a, b) => packageRank(a) - packageRank(b));
  return {
    extraFiles: closureFiles.filter(f => !primarySet.has(f)),
    closureFiles,
    unresolved,
    definitions: defs,
    instances,
    includeDirs
  };
}

function defLocation(def) {
  return { file: def.file, startLine: def.unit.line, startCol: 1, endLine: def.unit.line, endCol: 1 };
}

// ---------------------------------------------------------------------------
// Vendor cell directions (Xilinx library shipped with Yosys)
// ---------------------------------------------------------------------------

const vendorCache = new Map();

/** @returns {Map<string, Map<string, string>>} cell name -> port name -> direction */
function loadVendorCells(yosysPath) {
  const dir = path.resolve(path.dirname(yosysPath || ''), '..', 'share', 'yosys', 'xilinx');
  if (vendorCache.has(dir)) return vendorCache.get(dir);
  const cells = new Map();
  for (const base of ['cells_sim.v', 'cells_xtra.v']) {
    let text;
    try { text = stripSvComments(fs.readFileSync(path.join(dir, base), 'utf8')); } catch (_) { continue; }
    for (const m of text.matchAll(/\bmodule\s+([A-Za-z_][\w$]*)([\s\S]*?)\bendmodule\b/g)) {
      const ports = new Map();
      const re = /\b(input|output|inout)\b\s*(?:(?:wire|reg|signed)\b\s*)*(?:\[[^\]]*\]\s*)?([A-Za-z_][\w$]*(?:\s*,\s*(?!(?:input|output|inout)\b)[A-Za-z_][\w$]*)*)/g;
      for (const p of m[2].matchAll(re)) {
        for (const n of p[2].split(',')) ports.set(n.trim(), p[1]);
      }
      if (ports.size && !cells.has(m[1])) cells.set(m[1], ports);
    }
  }
  vendorCache.set(dir, cells);
  return cells;
}

// ---------------------------------------------------------------------------
// slang AST analysis
// ---------------------------------------------------------------------------

const ATOM_WIDTH = { byte: 8, shortint: 16, int: 32, integer: 32, longint: 64, time: 64 };

const addrOf = (ref) => {
  const m = /^(\d+)(?:\s|$)/.exec(String(ref || ''));
  return m ? m[1] : '';
};

const dimSize = (dim) => {
  const m = /^\[(-?\d+):(-?\d+)\]$/.exec(dim);
  return m ? Math.abs(Number(m[1]) - Number(m[2])) + 1 : 1;
};

const applyDims = (width, dims) => dims.reduce((w, d) => w * dimSize(d), width);

/** Packed width and unpacked dimensions of a slang type string; width 0 when unknown. */
function describeType(typeStr, typesByAddr, depth = 0) {
  let s = String(typeStr || '').trim();
  if (!s || depth > 32) return { width: 0, unpacked: [] };
  let unpacked = [];
  const u = /\$((?:\[[^\]]*\])+)$/.exec(s);
  if (u) {
    unpacked = u[1].match(/\[[^\]]*\]/g);
    s = s.slice(0, u.index);
  }

  const aggregate = /^(struct|union) packed[^{]*\{/.exec(s);
  if (aggregate) {
    const open = aggregate[0].length - 1;
    let level = 0;
    let start = open + 1;
    let close = -1;
    const widths = [];
    for (let i = open; i < s.length; i++) {
      if (s[i] === '{') level++;
      else if (s[i] === '}') {
        level--;
        if (level === 0) { close = i; break; }
      } else if (s[i] === ';' && level === 1) {
        const memberType = s.slice(start, i).trim().replace(/\s+[\w$]+$/, '');
        widths.push(describeType(memberType, typesByAddr, depth + 1).width);
        start = i + 1;
      }
    }
    if (widths.some(w => !w)) return { width: 0, unpacked };
    const base = aggregate[1] === 'struct' ? widths.reduce((a, b) => a + b, 0) : Math.max(0, ...widths);
    return { width: applyDims(base, s.slice(close + 1).match(/\[[^\]]*\]/g) || []), unpacked };
  }

  let base = 0;
  const addr = addrOf(s);
  if (addr && typesByAddr.has(addr)) {
    const inner = describeType(typesByAddr.get(addr), typesByAddr, depth + 1);
    base = inner.width;
    unpacked = [...unpacked, ...inner.unpacked];
  } else {
    const word = (/^[a-z]+/.exec(s) || [''])[0];
    base = /^(?:logic|bit|reg)$/.test(word) ? 1 : (ATOM_WIDTH[word] || 0);
  }
  return { width: applyDims(base, s.match(/\[-?\d+:-?\d+\]/g) || []), unpacked };
}

/** Net references of an expression usable as an output target, or null if it is not one. */
function lvalueRefs(expr) {
  if (!expr || typeof expr !== 'object') return null;
  const extend = (step) => {
    const inner = lvalueRefs(expr.value);
    return inner && inner.map(r => ({ addr: r.addr, path: [...r.path, step] }));
  };
  switch (expr.kind) {
    case 'NamedValue':
    case 'HierarchicalValue':
      return expr.constant === undefined ? [{ addr: addrOf(expr.symbol), path: [] }] : null;
    case 'ElementSelect': {
      const c = expr.selector && expr.selector.constant;
      const idx = /^-?\d+$/.test(String(c)) ? Number(c) : null;
      return extend({ lo: idx, hi: idx });
    }
    case 'RangeSelect': {
      const m = /^(?:logic|bit|reg)\[(\d+):(\d+)\]/.exec(String(expr.type));
      return extend(m ? { lo: Math.min(+m[1], +m[2]), hi: Math.max(+m[1], +m[2]) } : { lo: null, hi: null });
    }
    case 'MemberAccess':
      return extend({ member: String(expr.member) });
    case 'Concatenation': {
      const all = (expr.operands || []).map(lvalueRefs);
      return all.length && all.every(Boolean) ? all.flat() : null;
    }
    case 'Conversion':
      return lvalueRefs(expr.operand);
    default:
      return null;
  }
}

function refsOverlap(a, b) {
  if (a.addr !== b.addr) return false;
  for (let i = 0; i < Math.min(a.path.length, b.path.length); i++) {
    const x = a.path[i];
    const y = b.path[i];
    if (x.member || y.member) {
      if (x.member !== y.member) return false;
    } else if (x.lo !== null && y.lo !== null && (x.hi < y.lo || y.hi < x.lo)) {
      return false;
    }
  }
  return true;
}

/** How output-like a port name is; only used when the netlist leaves a choice. */
function outputNameScore(port) {
  const n = port.toLowerCase();
  const axi = /^(m|s)(?:\d|_|axi).*?_(t|aw|w|b|ar|r)(valid|ready|data|strb|keep|last|user|id|dest|addr|len|size|burst|lock|cache|prot|qos|region|resp)$/.exec(n);
  if (axi) {
    const fromMaster = ['t', 'aw', 'w', 'ar'].includes(axi[2]) !== (axi[3] === 'ready');
    return fromMaster === (axi[1] === 'm') ? 5 : -5;
  }
  if (/^o_|_o$|^out|_out\d*$/.test(n)) return 4;
  if (/^i_|_i$|^in|_in\d*$|^d\d*$|^i\d*$|din|wdata|^s?clk|clk_in|_clk$|clock|rst|reset|addr|_en$|^en|ena|we$|_rx$|rxd/.test(n)) return -3;
  if (/out$|^q\d*$|^o\d*$|dout|rdata|locked|full|empty|valid|done|busy|irq|_tx$|txd/.test(n)) return 3;
  return 0;
}

/**
 * Read slang's AST: every uninstantiated (unknown) instance with its pins, plus the
 * drivers needed to tell outputs from inputs.
 */
function collectUnknownInstances(ast, topModule) {
  const typesByAddr = new Map();
  const drivers = new Map(); // addr -> [ref]
  const inoutNets = new Set();
  const ifaces = new Map(); // addr -> interface type text
  const found = []; // { type, path, ports }

  const addDriver = (ref) => {
    if (!drivers.has(ref.addr)) drivers.set(ref.addr, []);
    drivers.get(ref.addr).push(ref);
  };
  const blockIndex = (block) => {
    const p = (block.members || []).find(m => m.kind === 'Parameter' && m.isLocal);
    return p ? p.value : block.constructIndex;
  };

  // `scope` is the instance path prefix inside the viewed module, or null outside it.
  const walk = (node, scope, isRoot) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, scope, isRoot);
      return;
    }
    let inner = scope;
    let innerRoot = isRoot;
    switch (node.kind) {
      case 'TypeAlias': typesByAddr.set(String(node.addr), node.target); break;
      case 'EnumType': typesByAddr.set(String(node.addr), node.baseType); break;
      case 'Port':
        if (node.direction === 'In') addDriver({ addr: addrOf(node.internalSymbol), path: [] });
        else if (node.direction === 'InOut') inoutNets.add(addrOf(node.internalSymbol));
        break;
      case 'InterfacePort': {
        const type = String(node.interfaceDef || '').replace(/^\d+\s+/, '');
        if (type) ifaces.set(String(node.addr), node.modport ? `${type}.${node.modport}` : type);
        break;
      }
      case 'Net':
        if (node.initializer) addDriver({ addr: String(node.addr), path: [] });
        break;
      case 'Assignment':
        for (const r of lvalueRefs(node.left) || []) addDriver(r);
        break;
      case 'Instance': {
        const body = node.body || {};
        const modports = (body.members || []).filter(m => m.kind === 'Modport');
        for (const m of modports) ifaces.set(String(m.addr), `${body.name}.${m.name}`);
        // Yosys only accepts modports here, so a bare interface borrows its first one.
        ifaces.set(String(node.addr), modports.length ? `${body.name}.${modports[0].name}` : body.name);
        inner = isRoot && body.name === topModule ? '' : null;
        innerRoot = false;
        break;
      }
      case 'GenerateBlockArray':
        for (const g of node.members || []) {
          if (g.kind !== 'GenerateBlock' || g.isUninstantiated) continue;
          walk(g.members, scope === null ? null : `${scope}${node.name}[${blockIndex(g)}].`, false);
        }
        return;
      case 'GenerateBlock':
        if (node.isUninstantiated) return;
        if (scope !== null && node.name) inner = `${scope}${node.name}.`;
        break;
      case 'UninstantiatedDef':
        found.push({
          type: node.definitionName,
          // Only instances directly inside the viewed module have a schematic cell.
          path: scope === null ? null : scope + node.name,
          ports: node.ports || []
        });
        return;
      default:
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v, inner, innerRoot);
  };

  walk(ast.design, null, true);
  return { typesByAddr, drivers, inoutNets, ifaces, found };
}

/**
 * Decide pin names, widths and directions for every unknown module type. Adds a
 * `widths` map (port -> connected bits) to each entry of `info.found`.
 */
function inferModules(info, vendorCells = new Map()) {
  const modules = new Map(); // type -> { ports: Map, vendor }
  const pins = []; // { port, refs }
  for (const inst of info.found) {
    const vendor = vendorCells.get(inst.type);
    if (!modules.has(inst.type)) modules.set(inst.type, { ports: new Map(), vendor: Boolean(vendor) });
    const mod = modules.get(inst.type);
    const vendorNames = vendor ? [...vendor.keys()] : [];
    inst.widths = new Map();
    inst.ports.forEach((p, idx) => {
      const name = p.name || vendorNames[idx] || `p${idx}`;
      if (!mod.ports.has(name)) mod.ports.set(name, { name, width: 0, unpacked: [], dir: '', iface: '' });
      const port = mod.ports.get(name);
      const expr = p.expr;
      const connected = Boolean(expr) && expr.kind !== 'EmptyArgument';
      if (connected && expr.kind === 'ArbitrarySymbol') {
        port.iface = info.ifaces.get(addrOf(expr.symbol)) || '';
        return;
      }
      if (vendor && vendor.has(name)) port.dir = vendor.get(name);
      if (!connected) return;

      const t = describeType(expr.type, info.typesByAddr);
      if (t.width > port.width) Object.assign(port, { width: t.width, unpacked: t.unpacked });
      inst.widths.set(name, applyDims(t.width, t.unpacked));

      const refs = lvalueRefs(expr);
      pins.push({ port, refs: refs || [] });
      if (vendor && vendor.has(name)) return;
      if (!refs) port.dir = 'input';
      else if (refs.some(r => info.inoutNets.has(r.addr))) port.dir = 'inout';
      else if (refs.some(r => (info.drivers.get(r.addr) || []).some(d => refsOverlap(r, d)))) port.dir = 'input';
    });
  }

  // Nets nothing else drives must be driven by one of the unknown pins on them.
  const byAddr = new Map();
  for (const pin of pins) {
    for (const ref of pin.refs) {
      if (!byAddr.has(ref.addr)) byAddr.set(ref.addr, []);
      byAddr.get(ref.addr).push({ pin, ref });
    }
  }
  const rivalsOf = (pin) => {
    const out = new Set();
    for (const r of pin.refs) {
      for (const o of byAddr.get(r.addr) || []) if (o.pin !== pin && refsOverlap(r, o.ref)) out.add(o.pin);
    }
    return [...out];
  };
  const open = pins.filter(p => !p.port.dir)
    .map(pin => ({ port: pin.port, rivals: rivalsOf(pin), score: outputNameScore(pin.port.name) }));
  const settle = () => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const { port, rivals } of open) {
        if (port.dir) continue;
        if (rivals.some(r => r.port.dir === 'output')) port.dir = 'input';
        else if (rivals.every(r => r.port.dir)) port.dir = 'output';
        else continue;
        changed = true;
      }
    }
  };
  settle();
  for (const { port, score } of open.slice().sort((a, b) => b.score - a.score)) {
    if (port.dir) continue;
    port.dir = score < 0 ? 'input' : 'output';
    settle();
  }
  for (const mod of modules.values()) {
    for (const p of mod.ports.values()) {
      if (!p.dir) p.dir = outputNameScore(p.name) < 0 ? 'input' : 'output';
    }
  }
  return modules;
}

function formatStub(name, mod, params) {
  const paramDecls = [...params.values()].map(p => (p.isType ? `parameter type ${p.name} = logic` : `parameter ${p.name} = 0`));
  const portDecls = [...mod.ports.values()].map(p => {
    if (p.iface) return `  ${p.iface} ${p.name}`;
    const range = p.width > 1 ? ` [${p.width - 1}:0]` : '';
    return `  ${p.dir} wire logic${range} ${p.name}${p.unpacked.map(d => ` ${d}`).join('')}`;
  });
  return [
    // `keep` stops opt_clean from dropping boxes whose outputs happen to be unused.
    // Yosys rejects interface ports on black boxes, so those become plain empty modules.
    [...mod.ports.values()].some(p => p.iface) ? '(* keep *)' : '(* blackbox, keep *)',
    `module ${name}${paramDecls.length ? ` #(${paramDecls.join(', ')})` : ''} (`,
    portDecls.join(',\n'),
    ');',
    'endmodule'
  ].join('\n');
}

/** Run slang over `files` and return its AST, tolerating unknown modules. */
function runSlangAst({ slangPath, yosysPath, files, topModule, projectRoot, languageStandards, toolArgs, includeDirs }) {
  return new Promise((resolve, reject) => {
    const tmpAst = path.join(os.tmpdir(), `rtl_bb_ast_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
    const args = [
      ...slangStdArgs(files, languageStandards),
      '--ignore-unknown-modules',
      '--timescale', '1ns/1ps',
      '--top', topModule,
      '--ast-json', tmpAst,
      ...includeDirs.flatMap(d => ['-I', d]),
      ...getCompileArgs('slang', toolArgs),
      ...files
    ];
    execFile(slangPath, args, {
      cwd: projectRoot,
      maxBuffer: 64 * 1024 * 1024,
      env: toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(yosysPath) })
    }, (err, stdout, stderr) => {
      try {
        resolve(JSON.parse(fs.readFileSync(tmpAst, 'utf8')));
      } catch (_) {
        reject(new Error(String(stderr || stdout || (err && err.message) || 'no AST produced').trim().slice(-600)));
      } finally {
        try { fs.unlinkSync(tmpAst); } catch (_) {}
      }
    });
  });
}

/**
 * Write stubs for modules that `files` instantiate below `topModule` but never define.
 *
 * `knownModules` names modules already stubbed elsewhere (VHDL entities). In the result,
 * `blackboxes` maps module name -> { reason, defSrc } with reason one of:
 *   missing  - no source anywhere in the project
 *   vendor   - FPGA primitive
 *   stub     - the project only has an empty port declaration (e.g. a Vivado IP stub)
 *   excluded - source exists, but this elaboration had to leave it out
 * and `cellWidths` maps an instance path to its connected pin widths.
 */
async function generateMissingModuleStubs(opts) {
  const { targetFile, topModule, files, closure, knownModules = new Set(), yosysPath, slangPath, logger } = opts;
  const result = { stubFile: null, blackboxes: new Map(), cellWidths: new Map(), cleanup: () => {} };
  const local = resolveDesignClosure({ targetFile, topModule, files });

  for (const name of local.instances.keys()) {
    const def = local.definitions.get(name);
    if (def && def.unit.isStub && !knownModules.has(name)) {
      result.blackboxes.set(name, { reason: 'stub', defSrc: defLocation(def) });
    }
  }
  const unresolved = [...local.unresolved].filter(n => !knownModules.has(n));
  if (unresolved.length === 0) return result;

  let ast;
  try {
    ast = await runSlangAst({
      ...opts,
      slangPath: toolPaths.resolveToolPath('slang', slangPath, yosysPath),
      includeDirs: (closure && closure.includeDirs) || []
    });
  } catch (e) {
    if (logger) logger.info(`Could not analyze missing modules (${unresolved.join(', ')}): ${e.message}`);
    return result;
  }

  const info = collectUnknownInstances(ast, topModule);
  if (info.found.length === 0) return result;
  const modules = inferModules(info, loadVendorCells(yosysPath));

  const stubs = [];
  for (const [name, mod] of modules) {
    const params = new Map();
    for (const inst of local.instances.get(name) || []) {
      for (const p of inst.params) if (!params.has(p.name)) params.set(p.name, p);
    }
    stubs.push(formatStub(name, mod, params));
    const projectDef = closure && closure.definitions.get(name);
    result.blackboxes.set(name, {
      reason: projectDef ? 'excluded' : mod.vendor ? 'vendor' : 'missing',
      defSrc: projectDef ? defLocation(projectDef) : null
    });
  }
  for (const inst of info.found) if (inst.path) result.cellWidths.set(inst.path, inst.widths);

  const stubFile = path.join(os.tmpdir(), `rtl_missing_stubs_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.sv`);
  fs.writeFileSync(stubFile, `// Auto-generated RTLStudio stubs for modules without source\n${stubs.join('\n\n')}\n`, 'utf8');
  result.stubFile = stubFile;
  result.cleanup = () => { try { fs.unlinkSync(stubFile); } catch (_) {} };
  if (logger) logger.info(`Showing ${modules.size} module(s) without source as black boxes: ${[...modules.keys()].join(', ')}`);
  return result;
}

module.exports = {
  parseText,
  resolveDesignClosure,
  describeType,
  outputNameScore,
  collectUnknownInstances,
  inferModules,
  formatStub,
  loadVendorCells,
  generateMissingModuleStubs
};
