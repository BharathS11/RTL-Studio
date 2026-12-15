'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { elaborateTestbenchWithSlang } = require('./slangTbRunner');
const { elaborateVhdlTestbench } = require('./vhdlTbRunner');
const toolPaths = require('./toolPaths');
const { HdlSourceIndex } = require('./hdlSourceIndex');
const { ghdlStdFlag, slangStdValue, hasSystemVerilogFiles } = require('./languageStandards');
const { getCompileArgs, formatYosysScriptArgs } = require('./toolArgs');

const VHDL_EXTS = new Set(['.vhd', '.vhdl', '.vho', '.vht']);

/**
 * Locate the `entity <name> is` declaration line for a VHDL design unit.
 * Used to cross-probe submodule definitions, which GHDL exports as
 * `<entity>_B<architecture>` module names without `src` attributes.
 */
/**
 * Fill in `src` for VHDL nets and blocks from the project sources.
 *
 * `read_slang` exports a position per cell; GHDL exports none, so the graph would
 * otherwise have no way to answer "which part of the source produced this logic".
 * Real positions are never overwritten.
 */
function annotateVhdlSourceLocations(nets, blocks, projectFiles) {
  const index = new HdlSourceIndex(projectFiles);

  for (const net of nets) {
    if (net.src && net.src.length > 0) continue;
    for (const name of [net.name, ...(net.aliases || [])]) {
      const loc = index.find(name);
      if (loc) {
        net.src = [loc];
        break;
      }
    }
  }

  // Map each block to the nets it drives and the nets it sinks into, so a primitive
  // can be resolved through a signal it is actually connected to.
  const drivenBy = new Map();
  const sunkInto = new Map();
  const push = (map, blockId, net) => {
    if (!blockId || !net.src || net.src.length === 0) return;
    if (!map.has(blockId)) map.set(blockId, []);
    map.get(blockId).push(net);
  };
  for (const net of nets) {
    if (net.driver) push(drivenBy, net.driver.nodeId, net);
    for (const sink of net.sinks || []) push(sunkInto, sink.nodeId, net);
  }

  // Widest first: a bus net names a signal more specifically than a single-bit flag.
  const byWidth = (a, b) => b.width - a.width;

  for (const block of blocks) {
    if (block.src && block.src.length > 0) continue;
    if (block.isSubmodule) {
      // Prefer the instantiation site: that is the line the user clicked through from.
      const inst = index.findInstance(block.name);
      if (inst) {
        block.src = [inst];
        continue;
      }
    }
    const candidates = [...(drivenBy.get(block.id) || []), ...(sunkInto.get(block.id) || [])].sort(byWidth);
    if (candidates.length > 0) block.src = [candidates[0].src[0]];
  }
}

function findVhdlEntityDefSrc(entityName, projectFiles) {
  if (!entityName) return null;
  const escaped = String(entityName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\bentity\\s+${escaped}\\s+is\\b`, 'i');
  for (const file of projectFiles || []) {
    if (!isVhdlFile(file)) continue;
    let lines;
    try {
      lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    } catch (_) {
      continue;
    }
    for (let i = 0; i < lines.length; i += 1) {
      if (re.test(lines[i])) {
        return {
          file,
          startLine: i + 1,
          startCol: lines[i].search(/\S/) + 1,
          endLine: i + 1,
          endCol: lines[i].length
        };
      }
    }
  }
  return null;
}

/**
 * GHDL's Yosys plugin names submodule modules `<entity>_B<architecture>` (e.g.
 * `accumulator_Brtl`). Recover the entity name so drill-down and cross-probing
 * can resolve the real VHDL design unit.
 */
function vhdlEntityNameFromModule(moduleName) {
  const key = String(moduleName || '');
  const m = /^(.*)_B([A-Za-z][A-Za-z0-9_]*)$/.exec(key);
  return m ? m[1] : key;
}

function isVhdlFile(filePath) {
  return VHDL_EXTS.has(path.extname(filePath || '').toLowerCase());
}

/**
 * Extract the top design unit name: `module <name>` for SV/V, or
 * `entity <name> is` / `architecture <arch> of <name> is` for VHDL.
 */
function extractModuleName(filePath) {
  try {
    let text = fs.readFileSync(filePath, 'utf8');
    if (isVhdlFile(filePath)) {
      text = text.replace(/--.*/g, '');
      const ent = text.match(/\bentity\s+([A-Za-z_][A-Za-z0-9_]*)\s+is\b/i);
      if (ent) return ent[1];
      const arch = text.match(/\barchitecture\s+[A-Za-z_][A-Za-z0-9_]*\s+of\s+([A-Za-z_][A-Za-z0-9_]*)\s+is\b/i);
      if (arch) return arch[1];
      return path.basename(filePath).split('.')[0];
    }
    text = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
    const m = text.match(/\bmodule\s+(?:automatic\s+|static\s+)?([A-Za-z_][A-Za-z0-9_$]*)/);
    if (m) return m[1];
  } catch (_) {}
  return path.parse(filePath).name;
}

/**
 * Classify a Yosys cell type into an electrical symbol kind.
 */
function classifyCellSymbol(cellType, isSubmodule) {
  if (isSubmodule) return 'submodule';
  switch (cellType) {
    case '$and':
    case '$logic_and':
    case '$reduce_and':
      return 'and';
    case '$or':
    case '$logic_or':
    case '$reduce_or':
    case '$reduce_bool':
      return 'or';
    case '$xor':
    case '$reduce_xor':
      return 'xor';
    case '$xnor':
    case '$reduce_xnor':
      return 'xnor';
    case '$not':
    case '$logic_not':
      return 'not';
    case '$buf':
    case '$pos':
      return 'buf';
    case '$mux':
    case '$pmux':
    case '$bmux':
    case '$bwmux':
      return 'mux';
    case '$dff':
    case '$adff':
    case '$sdff':
    case '$dffe':
    case '$sdffe':
    case '$adffe':
    case '$dffsr':
    case '$dlatch':
      return 'dff';
    case '$eq':
    case '$ne':
    case '$eqx':
    case '$nex':
    case '$lt':
    case '$le':
    case '$gt':
    case '$ge':
      return 'cmp';
    case '$add':
    case '$sub':
    case '$mul':
    case '$div':
    case '$mod':
    case '$shl':
    case '$shr':
    case '$sshr':
    case '$shift':
    case '$shiftx':
      return 'arith';
    default:
      return 'generic';
  }
}

/**
 * Compute rendered pixel dimensions (w, h) for any block or top-level port.
 */
function measureBlock(b) {
  const kind = b.symbolKind || classifyCellSymbol(b.type, b.isSubmodule);
  if (kind === 'vcc' || kind === 'gnd') return { w: 36, h: 32 };
  if (kind === 'const') {
    return { w: Math.max(48, Math.ceil((b.displayName || '').length * 6.8 + 18)), h: 22 };
  }
  if (kind === 'and') return { w: 60, h: 38 };
  if (kind === 'or') return { w: 62, h: 38 };
  if (kind === 'xor' || kind === 'xnor') return { w: 66, h: 38 };
  if (kind === 'not') return { w: 50, h: 32 };
  if (kind === 'buf') return { w: 46, h: 32 };
  if (kind === 'cmp' || kind === 'arith') return { w: 56, h: 42 };
  if (kind === 'mux') {
    const dataIns = b.inputs.filter(p => p.name !== 'S').length || 2;
    return { w: 52, h: Math.max(58, dataIns * 18 + 20) };
  }
  if (kind === 'dff') {
    const rows = Math.max(2, b.inputs.length, b.outputs.length);
    return { w: 80, h: Math.max(60, rows * 16 + 22) };
  }

  // Submodule or generic multi-port block
  const PIN_STEP = 16;
  const HEADER_H = 34;
  const BOTTOM_PAD = 10;
  const maxInLen = b.inputs.reduce((m, p) => Math.max(m, p.name.length + (p.width > 1 ? 5 : 0)), 0);
  const maxOutLen = b.outputs.reduce((m, p) => Math.max(m, p.name.length + (p.width > 1 ? 5 : 0)), 0);
  const titleLen = Math.max(b.displayName.length, b.type.length + 2);
  const w = Math.max(
    b.isSubmodule ? 200 : 115,
    Math.ceil(Math.max(titleLen * 7.2 + 24, (maxInLen + maxOutLen) * 6.2 + 44))
  );
  const maxPins = Math.max(1, b.inputs.length, b.outputs.length);
  const h = HEADER_H + maxPins * PIN_STEP + BOTTOM_PAD;
  return { w, h };
}

function measurePort(p) {
  const label = p.width > 1 ? `${p.name}[${p.width}]` : p.name;
  return { w: Math.max(92, Math.ceil(label.length * 6.6 + 28)), h: 22 };
}

function rankVhdlFile(filePath, absTarget) {
  const base = path.basename(filePath).toLowerCase();
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8').replace(/--.*/g, '');
  } catch (_) {}
  const hasPkgDecl = /\bpackage\s+(?!body\b)[A-Za-z_]/i.test(text);
  const hasPkgBody = /\bpackage\s+body\s+[A-Za-z_]/i.test(text);
  const hasEntity = /\bentity\s+[A-Za-z_][A-Za-z0-9_]*\s+is\b/i.test(text);
  const hasArch = /\barchitecture\s+[A-Za-z_][A-Za-z0-9_]*\s+of\s+/i.test(text);
  if (hasPkgDecl && !hasPkgBody) return 0;
  if (base.includes('_pkg') || base.includes('pkg_')) return 1;
  if (hasPkgBody) return 2;
  if (hasEntity && !hasArch) return 3;
  if (path.resolve(filePath) === absTarget) return 5;
  return 4;
}

function isLikelyTestbenchFile(filePath) {
  const b = path.basename(filePath).toLowerCase();
  return /(^|[_.-])(tb|testbench)([_.-]|$)/.test(b);
}

/**
 * Discover project files from filelist.f (in file dir or parent dir) or sibling HDL files.
 */
function collectProjectFiles(targetFile) {
  const absTarget = path.resolve(targetFile);
  const targetIsVhdl = isVhdlFile(absTarget);
  const targetIsTb = isLikelyTestbenchFile(absTarget);
  const dir = path.dirname(absTarget);
  const parentDir = path.dirname(dir);

  let projectRoot = dir;
  const discovered = [];

  for (const candidateDir of [dir, parentDir]) {
    const flist = path.join(candidateDir, 'filelist.f');
    if (fs.existsSync(flist) && fs.statSync(flist).isFile()) {
      projectRoot = candidateDir;
      const lines = fs.readFileSync(flist, 'utf8').split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.split('//')[0].split('#')[0].trim();
        if (!line || line.startsWith('-') || line.startsWith('+')) continue;
        const resolved = path.resolve(candidateDir, line);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          if (isVhdlFile(resolved) === targetIsVhdl) {
            discovered.push(resolved);
          }
        }
      }
      break;
    }
  }

  if (discovered.length === 0) {
    if (targetIsVhdl) {
      const scanDirs = [dir];
      for (const sub of ['rtl', 'src', 'vhdl', 'hdl', 'pkg', 'packages']) {
        const sib = path.join(parentDir, sub);
        if (sib !== dir && fs.existsSync(sib) && fs.statSync(sib).isDirectory()) {
          scanDirs.push(sib);
          projectRoot = parentDir;
        }
      }
      for (const sd of scanDirs) {
        try {
          for (const e of fs.readdirSync(sd).sort()) {
            const full = path.join(sd, e);
            if (!isVhdlFile(full)) continue;
            if (!fs.statSync(full).isFile()) continue;
            if (!targetIsTb && isLikelyTestbenchFile(full) && path.resolve(full) !== absTarget) continue;
            discovered.push(full);
          }
        } catch (_) {}
      }
    } else {
      // Collect every HDL source for the design: the target directory plus the
      // `submodules/` directory conventionally used by Altera/Quartus
      // simulation output. Elaboration needs all instances resolvable, so
      // collecting only package files leads to "unknown module" errors.
      const HDL_EXTS = new Set(['.v', '.vh', '.sv', '.svh']);
      const scanDirs = [dir];
      const sub = path.join(dir, 'submodules');
      if (fs.existsSync(sub) && fs.statSync(sub).isDirectory()) {
        scanDirs.push(sub);
      }
      for (const sd of scanDirs) {
        try {
          for (const e of fs.readdirSync(sd).sort()) {
            const full = path.join(sd, e);
            if (!HDL_EXTS.has(path.extname(e).toLowerCase())) continue;
            if (!fs.statSync(full).isFile()) continue;
            discovered.push(full);
          }
        } catch (_) {}
      }
    }
  }

  // Pass packages/interfaces before the files that import them, which single-
  // pass frontends (read_verilog) require.
  const rankSvFile = (filePath) => {
    const base = path.basename(filePath).toLowerCase();
    if (base.endsWith('_pkg.sv') || base.endsWith('_pkg.svh')) return 0;
    if (base.endsWith('_if.sv')) return 1;
    return 2;
  };

  const seen = new Set();
  const files = [];
  for (const f of [...discovered, absTarget]) {
    const norm = path.resolve(f);
    if (!seen.has(norm)) {
      seen.add(norm);
      files.push(norm);
    }
  }
  if (targetIsVhdl) {
    files.sort((a, b) => rankVhdlFile(a, absTarget) - rankVhdlFile(b, absTarget) || a.localeCompare(b));
  } else {
    files.sort((a, b) => rankSvFile(a) - rankSvFile(b) || a.localeCompare(b));
  }
  return { files, projectRoot };
}

/**
 * Parse Yosys `src` attribute string into an array of { file, startLine, startCol, endLine, endCol }.
 */
function parseSrcAttr(srcStr, baseDir) {
  if (!srcStr || typeof srcStr !== 'string') return [];
  const locations = [];
  for (const seg of srcStr.split('|')) {
    const m = seg.trim().match(/^(.+?):(\d+)(?:\.(\d+))?(?:-(\d+)(?:\.(\d+))?)?$/);
    if (!m) continue;
    const rawFile = m[1];
    const absFile = path.isAbsolute(rawFile) ? rawFile : path.resolve(baseDir, rawFile);
    const startLine = parseInt(m[2], 10);
    const startCol = m[3] ? parseInt(m[3], 10) : 1;
    const endLine = m[4] ? parseInt(m[4], 10) : startLine;
    const endCol = m[5] ? parseInt(m[5], 10) : startCol;
    locations.push({ file: absFile, startLine, startCol, endLine, endCol });
  }
  return locations;
}

function yosysQuote(s) {
  return String(s).replace(/ /g, '\\ ');
}

function isClockOrResetNet(name) {
  return /(^|[._])(clk|clock|rst|reset|arst|srst)([._0-9a-z]*)$/i.test(name || '');
}

/**
 * Use Graphviz `dot -Tjson0` (same layout engine as Yosys `show`) to compute
 * a true landscape left-to-right (rankdir=LR) layout with inputs on the left
 * and outputs on the right.
 */
function buildSuiteEnv(yosysPath) {
  return toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(yosysPath) });
}

function computeDotLandscapeLayout(graph, yosysPath, dotPath) {
  return new Promise((resolve) => {
    const dotBin = toolPaths.resolveToolPath('dot', dotPath || '', yosysPath);

    const idToDotKey = new Map();
    const dotKeyToId = new Map();
    const sizeMap = new Map();
    let idx = 0;

    const reg = (id, size) => {
      const key = `n${idx++}`;
      idToDotKey.set(id, key);
      dotKeyToId.set(key, id);
      sizeMap.set(id, size);
      return key;
    };

    const lines = [
      'digraph RTL {',
      '  rankdir=LR;',
      '  ranksep=1.5;',
      '  nodesep=0.35;',
      '  newrank=true;',
      '  node [shape=box, fixedsize=true, margin=0];'
    ];

    const inKeys = [];
    const outKeys = [];
    for (const p of graph.topPorts) {
      const sz = measurePort(p);
      const k = reg(p.id, sz);
      lines.push(`  ${k} [width=${(sz.w / 72).toFixed(3)}, height=${(sz.h / 72).toFixed(3)}];`);
      if (p.direction === 'output') outKeys.push(k);
      else inKeys.push(k);
    }

    for (const b of graph.blocks) {
      const sz = measureBlock(b);
      const k = reg(b.id, sz);
      lines.push(`  ${k} [width=${(sz.w / 72).toFixed(3)}, height=${(sz.h / 72).toFixed(3)}];`);
    }

    if (inKeys.length > 0) {
      lines.push(`  { rank=source; ${inKeys.join('; ')}; }`);
    }
    if (outKeys.length > 0) {
      lines.push(`  { rank=sink; ${outKeys.join('; ')}; }`);
    }

    // Add deduplicated directed edges weighted by dataflow bus width
    const edgeWeights = new Map();
    for (const n of graph.nets) {
      if (!n.driver) continue;
      const srcKey = idToDotKey.get(n.driver.nodeId);
      if (!srcKey) continue;
      // Don't let high-fanout clk/rst or CSR config broadcast distort the pipeline ranks
      const isGlobalFanout = (isClockOrResetNet(n.name) && n.sinks.length > 2) || n.sinks.length > 5;
      for (const s of n.sinks) {
        const dstKey = idToDotKey.get(s.nodeId);
        if (!dstKey || dstKey === srcKey) continue;
        const ek = `${srcKey}->${dstKey}`;
        const w = isGlobalFanout ? 0 : (n.width >= 8 ? 4 : 2);
        edgeWeights.set(ek, Math.max(edgeWeights.get(ek) || 0, w));
      }
    }

    for (const [ek, w] of edgeWeights.entries()) {
      if (w === 0) {
        lines.push(`  ${ek} [constraint=false];`);
      } else {
        lines.push(`  ${ek} [weight=${w}];`);
      }
    }

    lines.push('}');
    const dotInput = lines.join('\n');

    const child = execFile(
      dotBin,
      ['-Tjson0'],
      { maxBuffer: 64 * 1024 * 1024, env: buildSuiteEnv(yosysPath) },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          const parsed = JSON.parse(stdout);
          const bbParts = (parsed.bb || '0,0,1000,600').split(',').map(Number);
          const bbW = Math.max(200, bbParts[2] - bbParts[0]);
          const bbH = Math.max(200, bbParts[3] - bbParts[1]);
          const pad = 36;
          const positions = {};

          for (const obj of parsed.objects || []) {
            if (!obj.pos || !dotKeyToId.has(obj.name)) continue;
            const id = dotKeyToId.get(obj.name);
            const sz = sizeMap.get(id);
            const [cx, cy] = obj.pos.split(',').map(Number);
            // Graphviz y=0 is bottom; invert for SVG y=0 at top
            const svgX = (cx - bbParts[0]) - sz.w / 2 + pad;
            const svgY = (bbParts[3] - cy) - sz.h / 2 + pad;
            positions[id] = { x: svgX, y: svgY, w: sz.w, h: sz.h };
          }

          resolve({
            width: bbW + pad * 2,
            height: bbH + pad * 2,
            positions
          });
        } catch (_) {
          resolve(null);
        }
      }
    );

    child.stdin.write(dotInput);
    child.stdin.end();
  });
}

/**
 * Elaborate `topModule` using Yosys `read_slang` (SV/Verilog) or `yosys -m ghdl` (VHDL)
 * and build a clean graph model with blocks, ports, nets, landscape layout, and source metadata.
 */
function elaborateModule({ yosysPath, targetFile, topModule, logger, toolchain, languageStandards, toolArgs }) {
  const tc = toolchain && typeof toolchain === 'object' ? toolchain : {};
  const yosysExtra = getCompileArgs('yosys', toolArgs);
  const ghdlExtraStr = formatYosysScriptArgs(getCompileArgs('ghdl', toolArgs));
  const slangExtraStr = formatYosysScriptArgs(getCompileArgs('slang', toolArgs));
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const vhdlMode = isVhdlFile(targetFile);
    const { files, projectRoot } = collectProjectFiles(targetFile);
    const modName = topModule || extractModuleName(targetFile);
    const tmpJson = path.join(
      os.tmpdir(),
      `rtl_schem_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.json`
    );

    const fileArgs = files.map(yosysQuote).join(' ');
    const execOpts = {
      cwd: projectRoot,
      maxBuffer: 64 * 1024 * 1024,
      env: buildSuiteEnv(yosysPath)
    };

    const runYosys = (args, opts) => new Promise((res) => {
      execFile(yosysPath, args, opts, (err, stdout, stderr) => res({ err, stdout, stderr }));
    });

    (async () => {
      let result;
      if (vhdlMode) {
        // Default invocation is `ghdl --std=08 -fsynopsys`; -fsynopsys enables the legacy
        // Synopsys packages (std_logic_arith/_unsigned/_signed) used by Quartus/Altera VHDL.
        const vhdlStd = ghdlStdFlag(languageStandards);
        const ghdlExtraPart = ghdlExtraStr ? ` ${ghdlExtraStr}` : '';
        const yosysScript = [
          `ghdl ${vhdlStd} -fsynopsys --no-formal${ghdlExtraPart} ${fileArgs} -e ${yosysQuote(modName)}`,
          `hierarchy -check`,
          `proc`,
          `opt_clean`,
          `write_json ${yosysQuote(tmpJson)}`
        ].join('; ');
        if (logger) logger.cmd(yosysPath, ['-m', 'ghdl', ...yosysExtra, '-p', `"${yosysScript}"`], projectRoot);
        result = await runYosys(['-m', 'ghdl', ...yosysExtra, '-p', yosysScript], execOpts);
      } else {
        const slangStd = slangStdValue(files, languageStandards);
        const slangExtraPart = slangExtraStr ? ` ${slangExtraStr}` : '';
        const slangScript = [
          `read_slang --std ${slangStd} --keep-hierarchy --allow-toplevel-iface-ports --ignore-timing --ignore-initial --ignore-assertions${slangExtraPart} --top ${yosysQuote(modName)} ${fileArgs}`,
          `hierarchy -top ${yosysQuote(modName)}`,
          `proc`,
          `opt_clean`,
          `blackbox ${yosysQuote(modName)} %n`,
          `write_json ${yosysQuote(tmpJson)}`
        ].join('; ');

        if (logger) logger.cmd(yosysPath, [...yosysExtra, '-p', `"${slangScript}"`], projectRoot);
        result = await runYosys([...yosysExtra, '-p', slangScript], execOpts);

        // On Linux / some OSS CAD Suite builds, read_slang is a loadable plugin (-m slang)
        if (result.err && /No such command:\s*read_slang/i.test((result.stderr || '') + (result.stdout || ''))) {
          if (logger) logger.info('read_slang not built-in; retrying with yosys -m slang…');
          if (logger) logger.cmd(yosysPath, ['-m', 'slang', ...yosysExtra, '-p', `"${slangScript}"`], projectRoot);
          result = await runYosys(['-m', 'slang', ...yosysExtra, '-p', slangScript], execOpts);
        }

        // If slang plugin is not installed in this Yosys build, fall back to built-in read_verilog
        if (result.err && /No such command:\s*read_slang|Can't load module/i.test((result.stderr || '') + (result.stdout || ''))) {
          const readCmd = hasSystemVerilogFiles(files) ? 'read_verilog -sv' : 'read_verilog';
          const verilogScript = [
            `${readCmd} ${fileArgs}`,
            `hierarchy -check -top ${yosysQuote(modName)}`,
            `proc`,
            `opt_clean`,
            `blackbox ${yosysQuote(modName)} %n`,
            `write_json ${yosysQuote(tmpJson)}`
          ].join('; ');
          if (logger) logger.info(`yosys slang plugin unavailable; falling back to ${readCmd}…`);
          if (logger) logger.cmd(yosysPath, [...yosysExtra, '-p', `"${verilogScript}"`], projectRoot);
          result = await runYosys([...yosysExtra, '-p', verilogScript], execOpts);
        }
      }

      const { err, stdout, stderr } = result;
      if (err) {
        try { fs.unlinkSync(tmpJson); } catch (_) {}
        if (vhdlMode) {
          if (logger) logger.info(`Yosys+GHDL synthesis skipped for ${modName}; falling back to VHDL structural/testbench schematic…`);
          try {
            const tbGraph = elaborateVhdlTestbench({
              targetFile,
              topModule: modName,
              files,
              projectRoot
            });
            tbGraph.layout = await computeDotLandscapeLayout(tbGraph, yosysPath, tc.dot);
            if (logger) logger.info(`Elaborated VHDL testbench ${modName} in ${Date.now() - t0}ms (${tbGraph.blocks.length} blocks, ${tbGraph.nets.length} nets)`);
            return resolve(tbGraph);
          } catch (tbErr) {
            const msg = (stderr || stdout || err.message || '').trim();
            if (logger) logger.error(`VHDL elaboration failed for ${modName}: ${msg.slice(-400)}`);
            return reject(new Error(`Yosys+GHDL elaboration failed for ${modName}:\n${msg.slice(-1500)}`));
          }
        }

        if (logger) logger.info(`Yosys synthesis skipped for ${modName}; falling back to slang AST testbench schematic…`);
        // Automatic fallback to standalone slang AST for non-synthesizable SV/Verilog testbenches
        try {
          const slangPath = toolPaths.resolveToolPath('slang', tc.slang, yosysPath);
          if (logger) logger.cmd(slangPath, ['--ast-json', '-', '--top', modName, ...getCompileArgs('slang', toolArgs), ...files], projectRoot);
          const tbGraph = await elaborateTestbenchWithSlang({
            yosysPath,
            targetFile,
            topModule: modName,
            files,
            projectRoot,
            slangPath: tc.slang,
            languageStandards,
            toolArgs
          });
          tbGraph.layout = await computeDotLandscapeLayout(tbGraph, yosysPath, tc.dot);
          if (logger) logger.info(`Elaborated testbench ${modName} in ${Date.now() - t0}ms (${tbGraph.blocks.length} blocks, ${tbGraph.nets.length} nets)`);
          return resolve(tbGraph);
        } catch (tbErr) {
          const msg = (stderr || stdout || err.message || '').trim();
          const fbMsg = (tbErr && tbErr.message ? tbErr.message : '').trim();
          const combined = [msg, fbMsg].filter(Boolean).join('\n\nSlang fallback also failed:\n');
          if (logger) logger.error(`Elaboration failed for ${modName}: ${combined.slice(-400)}`);
          return reject(new Error(`Yosys elaboration failed for ${modName}:\n${combined.slice(-1500)}`));
        }
      }

      let rawJson;
      try {
        rawJson = JSON.parse(fs.readFileSync(tmpJson, 'utf8'));
      } catch (readErr) {
        if (logger) logger.error(`Failed to read Yosys JSON: ${readErr.message}`);
        return reject(new Error(`Failed to read Yosys JSON: ${readErr.message}`));
      } finally {
        try { fs.unlinkSync(tmpJson); } catch (_) {}
      }

      try {
        const graph = buildGraphModel(rawJson, modName, projectRoot, files, vhdlMode);
        graph.layout = await computeDotLandscapeLayout(graph, yosysPath, tc.dot);
        if (logger) logger.info(`Elaborated RTL ${graph.moduleName} in ${Date.now() - t0}ms (${graph.blocks.length} blocks, ${graph.nets.length} nets)`);
        resolve(graph);
      } catch (buildErr) {
        if (logger) logger.error(`Graph build error for ${modName}: ${buildErr.message}`);
        reject(buildErr);
      }
    })();
  });
}

function buildGraphModel(yosysJson, topName, projectRoot, projectFiles, vhdlMode = false) {
  const modules = yosysJson.modules || {};
  const modKeys = Object.keys(modules);
  let actualTopName = topName;
  let topMod = modules[topName];
  if (!topMod) {
    const ciKey = modKeys.find(k => k.toLowerCase() === String(topName || '').toLowerCase());
    if (ciKey) {
      actualTopName = ciKey;
      topMod = modules[ciKey];
    } else if (modKeys.length === 1) {
      actualTopName = modKeys[0];
      topMod = modules[modKeys[0]];
    }
  }
  if (!topMod) {
    throw new Error(`Top module '${topName}' not found in Yosys output (found: ${modKeys.join(', ') || 'none'}).`);
  }

  const submodDefSrc = {};
  for (const [mKey, mVal] of Object.entries(modules)) {
    if (mKey === actualTopName) continue;
    const locs = parseSrcAttr(mVal.attributes && mVal.attributes.src, projectRoot);
    if (locs.length > 0) {
      submodDefSrc[mKey] = locs[0];
    } else if (vhdlMode) {
      // GHDL exports submodule modules without src attributes and names them
      // `<entity>_B<architecture>`; resolve the entity declaration instead.
      const entityDef = findVhdlEntityDefSrc(vhdlEntityNameFromModule(mKey), projectFiles);
      if (entityDef) submodDefSrc[mKey] = entityDef;
    }
  }

  const bitToNetName = new Map();
  const netNameInfo = new Map();
  for (const [nName, nVal] of Object.entries(topMod.netnames || {})) {
    const bits = nVal.bits || [];
    const hide = Boolean(nVal.hide_name);
    const locs = parseSrcAttr(nVal.attributes && nVal.attributes.src, projectRoot);
    const info = { name: nName, width: bits.length, bits, src: locs, hide };
    netNameInfo.set(nName, info);
    for (const b of bits) {
      if (typeof b !== 'number') continue;
      const prev = bitToNetName.get(b);
      if (!prev || (prev.hide && !hide) || (!prev.src.length && locs.length)) {
        bitToNetName.set(b, info);
      }
    }
  }

  const topPorts = [];
  const bitDriver = new Map();
  const bitSinks = new Map();

  function addSink(bit, endpoint) {
    if (typeof bit !== 'number') return;
    let arr = bitSinks.get(bit);
    if (!arr) {
      arr = [];
      bitSinks.set(bit, arr);
    }
    arr.push(endpoint);
  }

  for (const [pName, pVal] of Object.entries(topMod.ports || {})) {
    const bits = pVal.bits || [];
    const dir = pVal.direction || 'input';
    const portId = `port:${pName}`;
    const nn = netNameInfo.get(pName);
    const src = nn ? nn.src : [];
    topPorts.push({
      id: portId,
      name: pName,
      direction: dir,
      width: bits.length,
      bits,
      src
    });
    if (dir === 'input' || dir === 'inout') {
      for (const b of bits) {
        if (typeof b === 'number' && !bitDriver.has(b)) {
          bitDriver.set(b, { nodeId: portId, portName: pName, isTopPort: true });
        }
      }
    }
    if (dir === 'output' || dir === 'inout') {
      for (const b of bits) {
        addSink(b, { nodeId: portId, portName: pName, isTopPort: true });
      }
    }
  }

  const classifyConstantBits = (bits) => {
    if (!Array.isArray(bits) || bits.length === 0) return null;
    if (!bits.every(b => typeof b === 'string')) return null;
    const w = bits.length;
    if (bits.every(b => b === '0')) {
      return { symbolKind: 'gnd', label: w === 1 ? 'GND' : `${w}'d0`, valueStr: w === 1 ? "1'b0" : `${w}'d0`, width: w };
    }
    if (bits.every(b => b === '1')) {
      return { symbolKind: 'vcc', label: w === 1 ? 'VCC' : `${w}'h${((1n << BigInt(w)) - 1n).toString(16).toUpperCase()}`, valueStr: w === 1 ? "1'b1" : `${w}'h${((1n << BigInt(w)) - 1n).toString(16).toUpperCase()}`, width: w };
    }
    const msbFirst = bits.slice().reverse().join('');
    if (bits.every(b => b === 'x' || b === 'X')) {
      return { symbolKind: 'const', label: `${w}'bx`, valueStr: `${w}'bx`, width: w };
    }
    if (bits.every(b => b === 'z' || b === 'Z')) {
      return { symbolKind: 'const', label: `${w}'bz`, valueStr: `${w}'bz`, width: w };
    }
    if (/^[01]+$/.test(msbFirst)) {
      const val = BigInt('0b' + msbFirst);
      const fmt = (w <= 4)
        ? `${w}'b${msbFirst}`
        : (val <= 255n ? `${w}'d${val.toString(10)}` : `${w}'h${val.toString(16).toUpperCase()}`);
      return { symbolKind: 'const', label: fmt, valueStr: fmt, width: w };
    }
    const shortBits = msbFirst.length > 8 ? msbFirst.slice(0, 6) + '…' : msbFirst;
    return { symbolKind: 'const', label: `${w}'b${shortBits}`, valueStr: `${w}'b${msbFirst}`, width: w };
  };

  const blocks = [];
  const constNets = [];
  let constIdx = 0;

  const attachConstantSource = (bits, sinkEndpoint, srcLocs) => {
    const info = classifyConstantBits(bits);
    if (!info) return;
    const cid = `const:${constIdx++}`;
    blocks.push({
      id: cid,
      name: info.label,
      displayName: info.label,
      type: info.symbolKind === 'vcc' ? 'VCC' : info.symbolKind === 'gnd' ? 'GND' : 'CONST',
      isSubmodule: false,
      symbolKind: info.symbolKind,
      constValue: info.valueStr,
      src: srcLocs || [],
      defSrc: null,
      inputs: [],
      outputs: [{ name: 'Y', direction: 'output', width: info.width, bits }]
    });
    constNets.push({
      name: info.valueStr,
      aliases: [info.label],
      width: info.width,
      isClkRst: false,
      isConst: true,
      src: srcLocs || [],
      driver: { nodeId: cid, portName: 'Y', isTopPort: false },
      sinks: [{ ...sinkEndpoint, bitCount: info.width }]
    });
  };

  // Also connect top-level outputs driven directly by static constants
  for (const p of topPorts) {
    if (p.direction === 'output') {
      attachConstantSource(p.bits, { nodeId: p.id, portName: p.name, isTopPort: true }, p.src);
    }
  }

  for (const [cName, cVal] of Object.entries(topMod.cells || {})) {
    const rawType = cVal.type || '';
    const isPrimitive = rawType.startsWith('$');
    const cleanType = !isPrimitive && rawType.includes('$') ? rawType.split('$')[0] : rawType;
    const isSubmodule = !isPrimitive;
    const symbolKind = classifyCellSymbol(cleanType, isSubmodule);
    const blockId = `cell:${cName}`;
    const src = parseSrcAttr(cVal.attributes && cVal.attributes.src, projectRoot);
    const defSrc = submodDefSrc[rawType] || null;
    const portDirs = cVal.port_directions || {};
    const conns = cVal.connections || {};

    const inputs = [];
    const outputs = [];

    for (const [pName, bits] of Object.entries(conns)) {
      const dir = portDirs[pName] || (pName === 'Y' || pName === 'Q' ? 'output' : 'input');
      const portObj = { name: pName, direction: dir, width: bits.length, bits };
      if (dir === 'output') {
        outputs.push(portObj);
        for (const b of bits) {
          if (typeof b === 'number') {
            bitDriver.set(b, { nodeId: blockId, portName: pName, isTopPort: false });
          }
        }
      } else {
        inputs.push(portObj);
        let hasNumeric = false;
        for (const b of bits) {
          if (typeof b === 'number') {
            hasNumeric = true;
            addSink(b, { nodeId: blockId, portName: pName, isTopPort: false });
          }
        }
        if (!hasNumeric && bits.length > 0) {
          attachConstantSource(bits, { nodeId: blockId, portName: pName, isTopPort: false }, src);
        }
      }
    }

    inputs.sort((a, b) => a.name.localeCompare(b.name));
    outputs.sort((a, b) => a.name.localeCompare(b.name));

    blocks.push({
      id: blockId,
      name: cName,
      displayName: cVal.hide_name ? cleanType : cName,
      type: cleanType,
      isSubmodule,
      symbolKind,
      src,
      defSrc,
      inputs,
      outputs
    });
  }

  const netMap = new Map();
  const allBits = new Set([...bitDriver.keys(), ...bitSinks.keys()]);

  for (const b of allBits) {
    const drv = bitDriver.get(b);
    const sinks = bitSinks.get(b) || [];
    if (!drv && sinks.length === 0) continue;

    const drvKey = drv ? `${drv.nodeId}|${drv.portName}` : `undriven|${bitToNetName.get(b)?.name || b}`;
    let entry = netMap.get(drvKey);
    if (!entry) {
      entry = {
        driver: drv || null,
        sinksMap: new Map(),
        bits: new Set(),
        netCandidates: new Map()
      };
      netMap.set(drvKey, entry);
    }
    entry.bits.add(b);
    const nn = bitToNetName.get(b);
    if (nn) entry.netCandidates.set(nn.name, nn);
    for (const s of sinks) {
      if (drv && s.nodeId === drv.nodeId && s.portName === drv.portName) continue;
      const sk = `${s.nodeId}|${s.portName}`;
      const prev = entry.sinksMap.get(sk);
      if (prev) prev.bitCount += 1;
      else entry.sinksMap.set(sk, { ...s, bitCount: 1 });
    }
  }

  const nets = [];
  let netIdx = 0;
  for (const entry of netMap.values()) {
    const sinks = Array.from(entry.sinksMap.values());
    if (!entry.driver || sinks.length === 0) continue;

    const candidates = Array.from(entry.netCandidates.values());
    candidates.sort((a, b) => {
      if (a.hide !== b.hide) return a.hide ? 1 : -1;
      if ((a.src.length > 0) !== (b.src.length > 0)) return a.src.length > 0 ? -1 : 1;
      return b.width - a.width;
    });

    const primary = candidates[0] || null;
    const netName = primary
      ? primary.name
      : entry.driver.isTopPort
        ? entry.driver.portName
        : `${entry.driver.portName}`;
    const src = primary ? primary.src : [];
    const aliases = candidates.filter(c => !c.hide).map(c => c.name);

    nets.push({
      id: `net:${netIdx++}`,
      name: netName,
      aliases,
      width: entry.bits.size,
      isClkRst: isClockOrResetNet(netName),
      src,
      driver: entry.driver,
      sinks
    });
  }

  for (const cn of constNets) {
    nets.push({
      id: `net:${netIdx++}`,
      ...cn
    });
  }

  // GHDL's Yosys plugin exports no `src` attributes, so back-annotate nets and blocks
  // from the project sources; otherwise every click falls back to line 1 of the file.
  if (vhdlMode) {
    annotateVhdlSourceLocations(nets, blocks, projectFiles);
  }

  const modSrc = parseSrcAttr(topMod.attributes && topMod.attributes.src, projectRoot);

  return {
    moduleName: actualTopName,
    moduleSrc: modSrc[0] || {
      file: path.resolve(projectFiles[projectFiles.length - 1]),
      startLine: 1,
      startCol: 1,
      endLine: 1,
      endCol: 1
    },
    projectRoot,
    projectFiles,
    topPorts,
    blocks,
    nets
  };
}


/**
 * If a testbench file fails synthesis (e.g., uses $fscanf/initial/delays or VHDL wait),
 * detect the primary synthesizable DUT module/entity instantiated by it from project files.
 */
function findInstantiatedDut(targetFile) {
  try {
    const { files } = collectProjectFiles(targetFile);
    const absTarget = path.resolve(targetFile);
    const vhdl = isVhdlFile(absTarget);
    const rawTb = fs.readFileSync(absTarget, 'utf8');
    const tbText = vhdl
      ? rawTb.replace(/--.*/g, '')
      : rawTb.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
    const selfName = extractModuleName(absTarget).toLowerCase();
    const candidates = [];
    for (const f of files) {
      if (path.resolve(f) === absTarget) continue;
      const mod = extractModuleName(f);
      if (!mod || mod.toLowerCase() === selfName) continue;
      if (mod.toLowerCase().endsWith('_pkg') || mod.toLowerCase().endsWith('_if')) continue;
      const re = new RegExp('\\b' + mod.replace(/[$]/g, '\\$') + '\\b', vhdl ? 'i' : '');
      if (re.test(tbText)) {
        candidates.push({ moduleName: mod, file: f });
      }
    }
    return candidates.length > 0 ? candidates[candidates.length - 1] : null;
  } catch (_) {
    return null;
  }
}

module.exports = {
  isVhdlFile,
  extractModuleName,
  collectProjectFiles,
  parseSrcAttr,
  classifyCellSymbol,
  findVhdlEntityDefSrc,
  vhdlEntityNameFromModule,
  findInstantiatedDut,
  elaborateModule
};
