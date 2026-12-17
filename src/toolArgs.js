'use strict';

/**
 * Pure (no `vscode` import) specification, parsing, and command-line helpers
 * for per-tool extra compilation and simulation arguments.
 *
 * Each HDL tool has two separate settings:
 *   - `<tool>CompileArgs`: appended to compilation / elaboration / linting CLIs
 *   - `<tool>SimArgs`:     appended to simulation / run CLIs
 */

const TOOL_ARG_SPECS = [
  {
    tool: 'ghdl',
    label: 'GHDL (VHDL)',
    compileKey: 'ghdlCompileArgs',
    simKey: 'ghdlSimArgs',
    compilePlaceholder: 'e.g. -frelaxed -Wno-hide -gWIDTH=16',
    simPlaceholder: 'e.g. --stop-time=10us --wave=sim.ghw'
  },
  {
    tool: 'verilator',
    label: 'Verilator (SV / Verilog)',
    compileKey: 'verilatorCompileArgs',
    simKey: 'verilatorSimArgs',
    compilePlaceholder: 'e.g. --trace-fst -Wno-WIDTHEXPAND -DDEBUG=1',
    simPlaceholder: 'e.g. +verilator+seed+1 +trace'
  },
  {
    tool: 'slang',
    label: 'Slang (SV / Verilog)',
    compileKey: 'slangCompileArgs',
    simKey: 'slangSimArgs',
    compilePlaceholder: 'e.g. -DDEBUG=1 -Irtl/inc -Wno-unused',
    simPlaceholder: 'e.g. --ignore-unknown-modules'
  },
  {
    tool: 'yosys',
    label: 'Yosys (Synthesis / Schematic)',
    compileKey: 'yosysCompileArgs',
    simKey: 'yosysSimArgs',
    compilePlaceholder: 'e.g. -q -v 2',
    simPlaceholder: 'e.g. -n 100 -clock clk'
  },
  {
    tool: 'pipelinec',
    label: 'PipelineC / Pypeline',
    compileKey: 'pipelinecCompileArgs',
    simKey: 'pipelinecSimArgs',
    compilePlaceholder: 'e.g. --comb --top top --part xc7a35ticsg324-1l',
    simPlaceholder: 'e.g. --sim --verilator'
  },
  {
    tool: 'xls',
    label: 'Google XLS (DSLX)',
    compileKey: 'xlsCompileArgs',
    simKey: 'xlsSimArgs',
    compilePlaceholder: 'e.g. --pipeline_stages=2 --delay_model=asap7',
    simPlaceholder: 'e.g. --compare=jit --test_filter=add'
  }
];

const TOOL_ARG_KEYS = TOOL_ARG_SPECS.flatMap(s => [s.compileKey, s.simKey]);

const EMPTY_TOOL_ARGS = Object.freeze(
  Object.fromEntries(TOOL_ARG_KEYS.map(k => [k, '']))
);

/**
 * Split a raw CLI argument string into an argv array, honoring single quotes,
 * double quotes, and backslash escapes.
 *
 * @param {string|string[]|null|undefined} raw
 * @returns {string[]}
 */
function splitArgs(raw) {
  if (Array.isArray(raw)) {
    return raw.flatMap(item => splitArgs(item));
  }
  if (typeof raw !== 'string') return [];
  const text = raw.trim();
  if (!text) return [];

  const tokens = [];
  let current = '';
  let quote = null; // null | "'" | '"'
  let tokenStarted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        current += text[++i];
      } else {
        current += ch;
      }
      continue;
    }

    // Unquoted mode
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        tokens.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      tokenStarted = true;
      continue;
    }

    if (ch === '\\' && i + 1 < text.length) {
      current += text[++i];
      tokenStarted = true;
      continue;
    }

    current += ch;
    tokenStarted = true;
  }

  if (tokenStarted) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Normalize a tool-args map so every known key is present as a trimmed string.
 *
 * @param {Record<string, any>|null|undefined} raw
 * @returns {Record<string, string>}
 */
function normalizeToolArgs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const key of TOOL_ARG_KEYS) {
    out[key] = typeof src[key] === 'string' ? src[key].trim() : '';
  }
  return out;
}

/**
 * Return parsed extra compilation arguments for a given tool.
 *
 * @param {'ghdl'|'verilator'|'slang'|'yosys'} tool
 * @param {Record<string, any>|null|undefined} argsConfig
 * @returns {string[]}
 */
function getCompileArgs(tool, argsConfig) {
  const spec = TOOL_ARG_SPECS.find(s => s.tool === tool);
  if (!spec || !argsConfig || typeof argsConfig !== 'object') return [];
  return splitArgs(argsConfig[spec.compileKey]);
}

/**
 * Return parsed extra simulation arguments for a given tool.
 *
 * @param {'ghdl'|'verilator'|'slang'|'yosys'} tool
 * @param {Record<string, any>|null|undefined} argsConfig
 * @returns {string[]}
 */
function getSimArgs(tool, argsConfig) {
  const spec = TOOL_ARG_SPECS.find(s => s.tool === tool);
  if (!spec || !argsConfig || typeof argsConfig !== 'object') return [];
  return splitArgs(argsConfig[spec.simKey]);
}

/**
 * Format an array of CLI arguments for embedding inside a Yosys `-p "..."` script
 * (escaping spaces so Yosys keeps each argument as a single token).
 *
 * @param {string[]} argsList
 * @returns {string}
 */
function formatYosysScriptArgs(argsList) {
  if (!Array.isArray(argsList) || argsList.length === 0) return '';
  return argsList.map(a => String(a).replace(/ /g, '\\ ')).join(' ');
}

/**
 * Build Verilator compilation arguments (separate from simulation binary args).
 *
 * @param {{ topModule: string, files: string[], extraCompileArgs?: string[], outDir?: string }} opts
 * @returns {string[]}
 */
function buildVerilatorCompileArgs({ topModule, files, extraCompileArgs = [], outDir }) {
  const extra = splitArgs(extraCompileArgs);
  const hasBinaryFlag = extra.some(a => a === '--binary' || a === '--cc' || a === '--lint-only');
  const args = [];
  if (!hasBinaryFlag) args.push('--binary');
  if (outDir && !extra.some(a => a === '--Mdir' || a.startsWith('--Mdir='))) {
    args.push('--Mdir', outDir);
  }
  if (topModule && !extra.some(a => a === '--top-module' || a === '--top' || a.startsWith('--top-module='))) {
    args.push('--top-module', topModule);
  }
  if (!extra.some(a => a.includes('TIMESCALEMOD'))) {
    args.push('-Wno-TIMESCALEMOD');
  }
  args.push(...extra, ...(files || []));
  return args;
}

/**
 * Scan HDL source files to check whether any file already invokes `$dumpfile(...)`.
 *
 * @param {string[]} files
 * @returns {boolean}
 */
function hasDumpfileCall(files) {
  const fs = require('fs');
  for (const f of files || []) {
    try {
      if (!f || !fs.existsSync(f)) continue;
      const text = fs.readFileSync(f, 'utf8');
      const stripped = text.replace(/\/\/.*$/gm, '');
      if (/\$dumpfile\s*\(/.test(stripped)) return true;
    } catch (_) {}
  }
  return false;
}

/**
 * Generate a temporary SystemVerilog `bind` module that injects `$dumpfile` and
 * `$dumpvars(0, <topModule>)` into a testbench without modifying user source files.
 *
 * @param {{ topModule: string, waveFileName: string }} opts
 * @returns {string}
 */
function buildVerilatorWaveHookCode({ topModule, waveFileName }) {
  const safeTop = String(topModule || '').replace(/[^A-Za-z0-9_$]/g, '');
  const safeWave = String(waveFileName || `${safeTop || 'wave'}.vcd`).replace(/\\/g, '/').replace(/"/g, '\\"');
  return [
    '`timescale 1ns/1ps',
    'module __rtl_studio_wave_hook;',
    '  initial begin',
    `    $dumpfile("${safeWave}");`,
    `    $dumpvars(0, ${safeTop});`,
    '  end',
    'endmodule',
    `bind ${safeTop} __rtl_studio_wave_hook __rtl_wave_inst();`,
    ''
  ].join('\n');
}

/**
 * Build GHDL simulation (`ghdl -r`) arguments (separate from compile args).
 * Automatically outputs `--fst=<topModule>.fst` when `generateWaveform` is true
 * unless the user already specified a waveform dump flag (`--fst=`, `--vcd=`,
 * `--vcdgz=`, `--wave=`).
 *
 * @param {{ stdFlag: string, workArg?: string[], topModule: string, extraSimArgs?: string[], generateWaveform?: boolean }} opts
 * @returns {string[]}
 */
function buildGhdlSimArgs({ stdFlag, workArg = [], topModule, extraSimArgs = [], generateWaveform = true }) {
  const extra = splitArgs(extraSimArgs);
  const hasWaveFlag = extra.some(a =>
    a.startsWith('--fst=') ||
    a.startsWith('--vcd=') ||
    a.startsWith('--vcdgz=') ||
    a.startsWith('--wave=')
  );
  const defaultWave = (generateWaveform && !hasWaveFlag && topModule) ? [`--fst=${topModule}.fst`] : [];
  return [
    '-r',
    stdFlag,
    ...workArg,
    '-fsynopsys',
    topModule,
    ...defaultWave,
    ...extra
  ];
}

module.exports = {
  TOOL_ARG_SPECS,
  TOOL_ARG_KEYS,
  EMPTY_TOOL_ARGS,
  splitArgs,
  normalizeToolArgs,
  getCompileArgs,
  getSimArgs,
  formatYosysScriptArgs,
  buildVerilatorCompileArgs,
  hasDumpfileCall,
  buildVerilatorWaveHookCode,
  buildGhdlSimArgs
};
