'use strict';

/**
 * Pure (no `vscode` dependency) support module for Google XLS / DSLX (`.x`).
 * https://google.github.io/xls/
 *
 * Provides:
 *   - DSLX file detection, comment/string masking, and symbol/call-hierarchy parsing
 *   - XLS toolchain discovery (`interpreter_main`, `ir_converter_main`, `opt_main`,
 *     `codegen_main`, `dslx_fmt`, `dslx_ls`)
 *   - CLI argument builders for interpreter, IR conversion, optimization, and Verilog/SV codegen
 *   - Automatic Verilator SystemVerilog testbench harness generation for waveform simulation
 *   - Waveform file discovery
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const toolPaths = require('./toolPaths');
const { splitArgs } = require('./toolArgs');

const DSLX_EXTS = new Set(['.x']);
const WAVE_EXTS = new Set(['.fst', '.vcd', '.ghw']);

const XLS_GENERATORS = ['pipeline', 'combinational'];
const XLS_DELAY_MODELS = ['unit', 'asap7', 'sky130'];
const XLS_COMPARE_MODES = ['jit', 'interpreter', 'none'];

const DSLX_KEYWORDS = new Set([
  'as', 'assert_eq', 'assert_lt', 'bool', 'bits', 'chan', 'config', 'const',
  'const_assert', 'else', 'enum', 'fail', 'false', 'fn', 'for', 'if', 'impl',
  'import', 'in', 'init', 'join', 'let', 'match', 'mod', 'mut', 'next', 'proc',
  'pub', 'range', 'recv', 'recv_if', 'recv_non_blocking', 'return', 'sN',
  'self', 'Self', 'send', 'send_if', 'spawn', 'struct', 'super', 'token',
  'trace_fmt', 'trait', 'true', 'type', 'uN', 'unroll_for', 'use', 'where',
  'while', 'xN', 'zero', 'all_ones'
]);

function isDslxFile(filePath) {
  return DSLX_EXTS.has(path.extname(String(filePath || '')).toLowerCase());
}

/**
 * Mask `//` and `/* ... *\/` comments and string literals while preserving line/col offsets.
 */
function maskDslxComments(text) {
  const chars = String(text || '').split('');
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
    if (chars[i] === '"') {
      chars[i] = ' '; i++;
      while (i < n && chars[i] !== '"') {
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

function extractLeadingDoc(rawLines, lineIdx) {
  const out = [];
  for (let l = lineIdx - 1; l >= Math.max(0, lineIdx - 6); l--) {
    const trimmed = rawLines[l].trim();
    if (trimmed.startsWith('//')) {
      const cleaned = trimmed.replace(/^\/+\s*/, '').trim();
      if (cleaned) out.unshift(cleaned);
    } else if (trimmed === '' || trimmed.startsWith('#[')) {
      continue;
    } else {
      break;
    }
  }
  return out.join('\n');
}

function parseDslxParams(paramStr) {
  const ports = [];
  const trimmed = String(paramStr || '').trim();
  if (!trimmed) return ports;
  let depth = 0;
  let cur = '';
  const parts = [];
  for (const ch of trimmed) {
    if (ch === '<' || ch === '[' || ch === '(') depth++;
    else if (ch === '>' || ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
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
    const m = p.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/);
    if (m && !DSLX_KEYWORDS.has(m[1])) {
      const typeStr = m[2].trim();
      const dir = /\bchan<.*>\s+out\b/.test(typeStr) ? 'out' : 'in';
      ports.push({ name: m[1], direction: dir, type: typeStr });
    }
  }
  return ports;
}

/**
 * Parse a DSLX (`.x`) file into RTLStudio symbols and call/spawn hierarchy edges.
 */
function parseDslxFile(filePath, rawText) {
  const masked = maskDslxComments(rawText);
  const rawLines = String(rawText || '').split(/\r?\n/);
  const lines = masked.split(/\r?\n/);

  const symbols = [];
  const instantiations = [];
  const unitNames = new Set();
  const unitBodies = [];

  let pendingAttrs = [];
  let currentUnit = null; // { name, sym, startLine }
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const raw = rawLines[i];
    const trimmed = line.trim();

    if (/^#\[/.test(raw.trim())) {
      pendingAttrs.push(raw.trim());
      continue;
    }

    if (braceDepth === 0) {
      // const NAME: TYPE = EXPR;
      let m = line.match(/^\s*(?:pub\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(.+?);?\s*$/);
      if (m) {
        symbols.push({
          name: m[1],
          kind: 'constant',
          file: filePath,
          line: i,
          col: line.indexOf(m[1]),
          endLine: i,
          detail: raw.trim().slice(0, 140),
          container: '',
          doc: extractLeadingDoc(rawLines, i),
          isVhdl: false,
          isDslx: true
        });
        pendingAttrs = [];
        continue;
      }

      // type Alias = ...;
      m = line.match(/^\s*(?:pub\s+)?type\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
      if (m) {
        symbols.push({
          name: m[1],
          kind: 'typedef',
          file: filePath,
          line: i,
          col: line.indexOf(m[1]),
          endLine: i,
          detail: raw.trim().slice(0, 140),
          container: '',
          doc: extractLeadingDoc(rawLines, i),
          isVhdl: false,
          isDslx: true
        });
        pendingAttrs = [];
        continue;
      }

      // struct / enum
      m = line.match(/^\s*(?:pub\s+)?(struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
      if (m) {
        const sym = {
          name: m[2],
          kind: m[1] === 'enum' ? 'enum' : 'typedef',
          file: filePath,
          line: i,
          col: line.indexOf(m[2]),
          endLine: i,
          detail: raw.trim().slice(0, 140),
          container: '',
          doc: extractLeadingDoc(rawLines, i),
          isVhdl: false,
          isDslx: true
        };
        symbols.push(sym);
        currentUnit = { name: m[2], sym, startLine: i, isCallable: false };
        pendingAttrs = [];
      }

      // proc Name<...> {
      if (!currentUnit) {
        m = line.match(/^\s*(?:pub\s+)?proc\s+([A-Za-z_][A-Za-z0-9_]*)(?:<([^>]*)>)?\s*\{?/);
        if (m) {
          const isTestProc = pendingAttrs.some(a => /^#\[test_proc\b/.test(a));
          const sym = {
            name: m[1],
            kind: 'module',
            file: filePath,
            line: i,
            col: line.indexOf(m[1]),
            endLine: i,
            detail: `${pendingAttrs.length ? pendingAttrs.join(' ') + ' ' : ''}${raw.trim().slice(0, 120)}`,
            container: '',
            doc: extractLeadingDoc(rawLines, i),
            isVhdl: false,
            isDslx: true,
            isDslxProc: true,
            isDslxTest: isTestProc,
            ports: [],
            params: m[2] ? m[2].split(',').map(s => s.trim().split(':')[0].trim()).filter(Boolean) : []
          };
          symbols.push(sym);
          unitNames.add(m[1]);
          currentUnit = { name: m[1], sym, startLine: i, isCallable: true };
          pendingAttrs = [];
        }
      }

      // fn Name<...>(params) -> Ret {
      if (!currentUnit) {
        m = line.match(/^\s*(?:pub\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)(?:<([^>]*)>)?\s*\(([^)]*)\)\s*(?:->\s*([^\{]+))?/);
        if (m) {
          const isTest = pendingAttrs.some(a => /^#\[test\b|^#\[quickcheck\b/.test(a));
          const isPub = /^\s*pub\s+fn\b/.test(line);
          const ports = parseDslxParams(m[3]);
          const retType = (m[4] || '').trim();
          if (retType && retType !== '()') {
            ports.push({ name: 'out', direction: 'out', type: retType });
          }
          const sym = {
            name: m[1],
            kind: 'module',
            file: filePath,
            line: i,
            col: line.indexOf(m[1]),
            endLine: i,
            detail: `${pendingAttrs.length ? pendingAttrs.join(' ') + ' ' : ''}${raw.trim().slice(0, 120)}`,
            container: '',
            doc: extractLeadingDoc(rawLines, i),
            isVhdl: false,
            isDslx: true,
            isDslxFn: true,
            isDslxPub: isPub,
            isDslxTest: isTest,
            ports,
            params: m[2] ? m[2].split(',').map(s => s.trim().split(':')[0].trim()).filter(Boolean) : []
          };
          symbols.push(sym);
          unitNames.add(m[1]);
          for (const p of ports) {
            if (p.name === 'out') continue;
            symbols.push({
              name: p.name,
              kind: 'port',
              file: filePath,
              line: i,
              col: Math.max(0, line.indexOf(p.name)),
              endLine: i,
              detail: `${p.name}: ${p.type}`,
              container: m[1],
              direction: p.direction,
              isVhdl: false,
              isDslx: true
            });
          }
          currentUnit = { name: m[1], sym, startLine: i, isCallable: true };
          pendingAttrs = [];
        }
      }
    } else if (currentUnit && currentUnit.sym.isDslxProc) {
      // Inside proc: channel declarations `name: chan<u32> in;`
      const chM = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*chan<([^>]+)>\s*(in|out)/);
      if (chM) {
        symbols.push({
          name: chM[1],
          kind: 'port',
          file: filePath,
          line: i,
          col: line.indexOf(chM[1]),
          endLine: i,
          detail: raw.trim().slice(0, 120),
          container: currentUnit.name,
          direction: chM[3],
          isVhdl: false,
          isDslx: true
        });
      }
    }

    if (trimmed && !trimmed.startsWith('#[')) {
      if (!currentUnit) pendingAttrs = [];
    }

    const opens = (line.match(/\{/g) || []).length;
    const closes = (line.match(/\}/g) || []).length;
    braceDepth = Math.max(0, braceDepth + opens - closes);
    if (currentUnit && braceDepth === 0 && (opens > 0 || closes > 0)) {
      currentUnit.sym.endLine = i;
      if (currentUnit.isCallable) {
        unitBodies.push({ name: currentUnit.name, startLine: currentUnit.startLine, endLine: i });
      }
      currentUnit = null;
    }
  }

  // Pass 2: discover function calls and `spawn Proc(...)` inside fn/proc bodies
  for (const body of unitBodies) {
    const seen = new Set();
    for (let l = body.startLine + 1; l <= body.endLine; l++) {
      const line = lines[l];
      const spawnRe = /\bspawn\s+([A-Za-z_][A-Za-z0-9_]*)\b/g;
      let sm;
      while ((sm = spawnRe.exec(line)) !== null) {
        const callee = sm[1];
        if (callee !== body.name && unitNames.has(callee) && !seen.has(callee)) {
          seen.add(callee);
          instantiations.push({
            parent: body.name,
            parentFile: filePath,
            childType: callee,
            instName: callee,
            line: l,
            col: sm.index
          });
        }
      }
      const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/g;
      let cm;
      while ((cm = callRe.exec(line)) !== null) {
        const callee = cm[1];
        if (callee === body.name || DSLX_KEYWORDS.has(callee)) continue;
        if (unitNames.has(callee) && !seen.has(callee)) {
          seen.add(callee);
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
 * Resolve all Google XLS toolchain binaries from `configuredPath`, well-known install
 * directories (`~/xls`, `~/.rtl-studio/xls`, `/opt/xls`), or `PATH`.
 */
function resolveXlsToolchain(configuredPath = '') {
  const isWin = process.platform === 'win32';
  const ext = isWin ? '.exe' : '';
  const searchDirs = [];
  const pushDir = (d) => {
    if (!d) return;
    const norm = path.resolve(d);
    if (!searchDirs.includes(norm) && fs.existsSync(norm)) searchDirs.push(norm);
  };

  if (configuredPath && String(configuredPath).trim()) {
    const expanded = toolPaths.expandHome(String(configuredPath).trim());
    try {
      if (fs.existsSync(expanded)) {
        const st = fs.statSync(expanded);
        if (st.isDirectory()) {
          pushDir(expanded);
          pushDir(path.join(expanded, 'bin'));
          pushDir(path.join(expanded, 'xls', 'tools'));
          pushDir(path.join(expanded, 'xls', 'dslx'));
          pushDir(path.join(expanded, 'xls', 'dslx', 'ir_convert'));
          pushDir(path.join(expanded, 'xls', 'dslx', 'fmt'));
          pushDir(path.join(expanded, 'xls', 'dslx', 'lsp'));
        } else {
          pushDir(path.dirname(expanded));
        }
      }
    } catch (_) {}
  }

  const home = os.homedir();
  const knownRoots = [
    path.join(home, 'rtlstudio', 'xls'),
    path.join(home, 'xls'),
    path.join(home, '.rtl-studio', 'xls'),
    path.join(home, 'Documents', 'xls'),
    '/opt/xls',
    '/usr/local/xls',
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ];
  for (const r of knownRoots) {
    pushDir(r);
    pushDir(path.join(r, 'bin'));
  }

  const findBin = (name) => {
    const filename = name + ext;
    for (const dir of searchDirs) {
      const full = path.join(dir, filename);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch (_) {}
    }
    return toolPaths.findOnPath(name) || '';
  };

  const interpreter = findBin('interpreter_main');
  const irConverter = findBin('ir_converter_main');
  const opt = findBin('opt_main');
  const codegen = findBin('codegen_main');
  const dslxFmt = findBin('dslx_fmt');
  const dslxLs = findBin('dslx_ls');

  const rootDir = interpreter ? path.dirname(interpreter)
    : irConverter ? path.dirname(irConverter)
    : codegen ? path.dirname(codegen)
    : dslxLs ? path.dirname(dslxLs) : '';

  let stdlibDir = '';
  const stdlibCandidates = [];
  if (rootDir) {
    stdlibCandidates.push(
      path.join(rootDir, 'stdlib'),
      path.join(path.dirname(rootDir), 'stdlib'),
      path.join(path.dirname(rootDir), 'src', 'xls', 'dslx', 'stdlib'),
      path.join(rootDir, 'xls', 'dslx', 'stdlib')
    );
  }
  for (const r of knownRoots) {
    stdlibCandidates.push(
      path.join(r, 'stdlib'),
      path.join(r, 'src', 'xls', 'dslx', 'stdlib')
    );
  }
  for (const cand of stdlibCandidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory() && fs.existsSync(path.join(cand, 'std.x'))) {
        stdlibDir = path.resolve(cand);
        break;
      }
    } catch (_) {}
  }

  return {
    rootDir,
    stdlibDir,
    interpreter,
    irConverter,
    opt,
    codegen,
    dslxFmt,
    dslxLs,
    foundCore: Boolean(irConverter && opt && codegen),
    foundAny: Boolean(interpreter || irConverter || opt || codegen || dslxLs)
  };
}

function buildXlsInterpreterArgs({
  filePath,
  compare = 'jit',
  testFilter = '',
  dslxStdlibPath = '',
  extraArgs = []
} = {}) {
  const extra = splitArgs(extraArgs);
  const args = [];
  if (compare && !extra.some(a => a.startsWith('--compare'))) {
    args.push(`--compare=${compare}`);
  }
  if (testFilter && !extra.some(a => a.startsWith('--test_filter'))) {
    args.push(`--test_filter=${testFilter}`);
  }
  if (dslxStdlibPath && !extra.some(a => a.startsWith('--dslx_stdlib_path'))) {
    args.push(`--dslx_stdlib_path=${dslxStdlibPath}`);
  }
  args.push(...extra, filePath);
  return args;
}

function buildXlsIrConvertArgs({
  filePath,
  topModule = '',
  dslxStdlibPath = '',
  extraArgs = []
} = {}) {
  const extra = splitArgs(extraArgs);
  const args = [];
  if (topModule && !extra.some(a => a.startsWith('--top'))) {
    args.push(`--top=${topModule}`);
  }
  if (dslxStdlibPath && !extra.some(a => a.startsWith('--dslx_stdlib_path'))) {
    args.push(`--dslx_stdlib_path=${dslxStdlibPath}`);
  }
  args.push(...extra, filePath);
  return args;
}

function buildXlsOptArgs({
  irFile,
  optLevel = 3,
  enableResourceSharing = false,
  extraArgs = []
} = {}) {
  const extra = splitArgs(extraArgs);
  const args = [];
  if (optLevel !== undefined && optLevel !== null && !extra.some(a => a.startsWith('--opt_level'))) {
    args.push(`--opt_level=${optLevel}`);
  }
  if (enableResourceSharing && !extra.some(a => a.startsWith('--enable_resource_sharing'))) {
    args.push('--enable_resource_sharing=true');
  }
  args.push(...extra, irFile);
  return args;
}

function buildXlsCodegenArgs({
  optIrFile,
  generator = 'pipeline',
  delayModel = 'unit',
  pipelineStages = 1,
  clockPeriodPs = 0,
  useSystemVerilog = true,
  resetSignal = 'rst',
  resetActiveLow = false,
  flopInputs = true,
  flopOutputs = true,
  extraArgs = []
} = {}) {
  const extra = splitArgs(extraArgs);
  const hasFlag = (prefix) => extra.some(a => a === prefix || a.startsWith(`${prefix}=`));
  const args = [];

  const gen = generator === 'combinational' ? 'combinational' : 'pipeline';
  if (!hasFlag('--generator')) args.push(`--generator=${gen}`);
  if (!hasFlag('--use_system_verilog')) args.push(`--use_system_verilog=${useSystemVerilog ? 'true' : 'false'}`);

  if (gen === 'pipeline') {
    if (delayModel && !hasFlag('--delay_model')) args.push(`--delay_model=${delayModel}`);
    if (clockPeriodPs && Number(clockPeriodPs) > 0 && !hasFlag('--clock_period_ps')) {
      args.push(`--clock_period_ps=${Number(clockPeriodPs)}`);
    } else if (!hasFlag('--pipeline_stages') && !hasFlag('--clock_period_ps')) {
      args.push(`--pipeline_stages=${Math.max(1, Number(pipelineStages) || 1)}`);
    }
    if (resetSignal && !hasFlag('--reset')) {
      args.push(`--reset=${resetSignal}`);
      if (!hasFlag('--reset_active_low')) {
        args.push(`--reset_active_low=${resetActiveLow ? 'true' : 'false'}`);
      }
    }
    if (!hasFlag('--flop_inputs')) args.push(`--flop_inputs=${flopInputs ? 'true' : 'false'}`);
    if (!hasFlag('--flop_outputs')) args.push(`--flop_outputs=${flopOutputs ? 'true' : 'false'}`);
  }

  args.push(...extra, optIrFile);
  return args;
}

/**
 * Parse ports from XLS-generated Verilog/SystemVerilog top module so we can
 * auto-generate a self-contained Verilator testbench harness for waveform simulation.
 */
function parseVerilogModulePorts(verilogText, preferredTop = '') {
  const clean = String(verilogText || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  const modRe = /\bmodule\s+([A-Za-z_][A-Za-z0-9_$]*)\s*(?:#\s*\([\s\S]*?\)\s*)?\(([\s\S]*?)\)\s*;/g;
  let chosen = null;
  let m;
  while ((m = modRe.exec(clean)) !== null) {
    const name = m[1];
    const portBody = m[2];
    if (preferredTop && name === preferredTop) {
      chosen = { name, portBody };
      break;
    }
    chosen = { name, portBody }; // default to last (top) module
  }
  if (!chosen) return null;

  const ports = [];
  for (const rawEntry of chosen.portBody.split(',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const pm = entry.match(/^(input|output|inout)\s+(?:(?:wire|reg|logic)\s+)?(?:signed\s+)?(?:\[\s*(\d+)\s*:\s*(\d+)\s*\]\s+)?([A-Za-z_][A-Za-z0-9_$]*)$/);
    if (pm) {
      const hi = pm[2] !== undefined ? parseInt(pm[2], 10) : 0;
      const lo = pm[3] !== undefined ? parseInt(pm[3], 10) : 0;
      const width = pm[2] !== undefined ? Math.abs(hi - lo) + 1 : 1;
      ports.push({ direction: pm[1], width, name: pm[4] });
    }
  }
  return { moduleName: chosen.name, ports };
}

/**
 * Generate a self-contained Verilator SystemVerilog testbench harness (`tb_<mod>.sv`)
 * that drives clock/reset, applies deterministic stimulus to all input ports,
 * and dumps `.fst` or `.vcd` waveforms for VaporView.
 */
function generateVerilatorHarnessForXlsVerilog(verilogText, preferredTop = '', {
  cycles = 64,
  traceFile = 'xls_wave.fst',
  resetActiveLow = false
} = {}) {
  const parsed = parseVerilogModulePorts(verilogText, preferredTop);
  if (!parsed) return null;

  const { moduleName, ports } = parsed;
  const safeMod = moduleName.replace(/^_+/, '').replace(/__+/g, '_') || 'xls_top';
  const tbName = `tb_${safeMod}`;
  const clkPort = ports.find(p => p.direction === 'input' && /^(clk|clock)$/i.test(p.name));
  const rstPort = ports.find(p => p.direction === 'input' && /^(rst|reset|rst_n|reset_n)$/i.test(p.name));
  const dataInputs = ports.filter(p => p.direction === 'input' && p !== clkPort && p !== rstPort);
  const outputs = ports.filter(p => p.direction === 'output');
  const activeLow = resetActiveLow || (rstPort && /_n$/i.test(rstPort.name));
  const simCycles = Math.max(8, Number(cycles) || 64);

  const decls = [];
  const conns = [];
  for (const p of ports) {
    const range = p.width > 1 ? `[${p.width - 1}:0] ` : '';
    decls.push(`  logic ${range}${p.name};`);
    conns.push(`    .${p.name}(${p.name})`);
  }

  const lines = [
    '`timescale 1ns/1ps',
    `module ${tbName};`,
    ...decls,
    '',
    `  ${moduleName} u_dut (`,
    conns.join(',\n'),
    '  );',
    ''
  ];

  if (clkPort) {
    lines.push(`  initial ${clkPort.name} = 1'b0;`);
    lines.push(`  always #5 ${clkPort.name} = ~${clkPort.name};`);
    lines.push('');
  }

  lines.push('  initial begin');
  lines.push(`    $dumpfile("${traceFile}");`);
  lines.push(`    $dumpvars(0, ${tbName});`);
  if (rstPort) {
    lines.push(`    ${rstPort.name} = ${activeLow ? "1'b0" : "1'b1"};`);
  }
  for (const inp of dataInputs) {
    lines.push(`    ${inp.name} = '0;`);
  }

  if (clkPort && rstPort) {
    lines.push(`    repeat (3) @(posedge ${clkPort.name});`);
    lines.push(`    ${rstPort.name} = ${activeLow ? "1'b1" : "1'b0"};`);
  } else if (clkPort) {
    lines.push(`    @(posedge ${clkPort.name});`);
  } else {
    lines.push('    #10;');
  }

  lines.push(`    for (int cyc = 0; cyc < ${simCycles}; cyc++) begin`);
  dataInputs.forEach((inp, idx) => {
    if (inp.width === 1) {
      lines.push(`      ${inp.name} = cyc[${idx % 4}];`);
    } else {
      lines.push(`      ${inp.name} = ${inp.width}'(cyc * ${idx + 1} + ${idx + 1});`);
    }
  });
  if (clkPort) {
    lines.push(`      @(posedge ${clkPort.name});`);
  } else {
    lines.push('      #10;');
  }
  lines.push('    end');
  if (outputs.length > 0) {
    const fmt = outputs.map(o => `${o.name}=%0h`).join(' ');
    const args = outputs.map(o => o.name).join(', ');
    lines.push(`    $display("[XLS SIM] ${moduleName} done (${simCycles} cycles): ${fmt}", ${args});`);
  } else {
    lines.push(`    $display("[XLS SIM] ${moduleName} done (${simCycles} cycles)");`);
  }
  lines.push('    $finish;');
  lines.push('  end');
  lines.push(`endmodule`);
  lines.push('');

  return { tbName, moduleName, code: lines.join('\n') };
}

function formatDslxWithBinary(dslxFmtBin, text, cwd) {
  return new Promise((resolve) => {
    if (!dslxFmtBin) return resolve(null);
    const child = execFile(dslxFmtBin, ['-'], { cwd, timeout: 10000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      resolve(stdout);
    });
    child.stdin.write(text);
    child.stdin.end();
  });
}

function findXlsWaveforms(dirs, sinceMs = 0, maxDepth = 4) {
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
  DSLX_EXTS,
  XLS_GENERATORS,
  XLS_DELAY_MODELS,
  XLS_COMPARE_MODES,
  isDslxFile,
  maskDslxComments,
  parseDslxFile,
  resolveXlsToolchain,
  buildXlsInterpreterArgs,
  buildXlsIrConvertArgs,
  buildXlsOptArgs,
  buildXlsCodegenArgs,
  parseVerilogModulePorts,
  generateVerilatorHarnessForXlsVerilog,
  formatDslxWithBinary,
  findXlsWaveforms
};
