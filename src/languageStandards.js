'use strict';

/**
 * Pure (no `vscode` import) definitions and CLI flag mappers for per-project
 * HDL language standards (Verilog, SystemVerilog, and VHDL).
 *
 * Options match the exact `--std` values supported by OSS CAD Suite's
 * `slang`, `yosys read_slang`, `yosys read_verilog`, and `ghdl`.
 */

const path = require('path');

const SV_ONLY_EXTS = new Set(['.sv', '.svh', '.sva', '.svp']);

/** Supported Verilog standards (IEEE 1364). */
const VERILOG_STANDARDS = [
  { value: '1364-1995', label: 'Verilog-1995 (IEEE 1364-1995)', slangStd: '1364-2005' },
  { value: '1364-2001', label: 'Verilog-2001 (IEEE 1364-2001)', slangStd: '1364-2005' },
  { value: '1364-2005', label: 'Verilog-2005 (IEEE 1364-2005)', slangStd: '1364-2005' }
];

/** Supported SystemVerilog standards (IEEE 1800) accepted by `slang` / `read_slang`. */
const SYSTEMVERILOG_STANDARDS = [
  { value: '1800-2017', label: 'SystemVerilog-2017 (IEEE 1800-2017)', slangStd: '1800-2017' },
  { value: '1800-2023', label: 'SystemVerilog-2023 (IEEE 1800-2023)', slangStd: '1800-2023' },
  { value: 'latest', label: 'SystemVerilog (latest)', slangStd: 'latest' }
];

/** Supported VHDL standards (IEEE 1076) accepted by `ghdl --std=XX`. */
const VHDL_STANDARDS = [
  { value: '87', label: 'VHDL-1987 (--std=87)', ghdlStd: '87' },
  { value: '93', label: 'VHDL-1993 (--std=93)', ghdlStd: '93' },
  { value: '93c', label: 'VHDL-1993c relaxed (--std=93c)', ghdlStd: '93c' },
  { value: '00', label: 'VHDL-2000 (--std=00)', ghdlStd: '00' },
  { value: '02', label: 'VHDL-2002 (--std=02)', ghdlStd: '02' },
  { value: '08', label: 'VHDL-2008 (--std=08)', ghdlStd: '08' },
  { value: '19', label: 'VHDL-2019 (--std=19)', ghdlStd: '19' }
];

const DEFAULT_LANGUAGE_STANDARDS = {
  verilog: '1364-2005',
  systemVerilog: '1800-2017',
  vhdl: '08'
};

function isValidOption(list, val) {
  return typeof val === 'string' && list.some(o => o.value === val);
}

/**
 * Normalize a partial or raw languageStandards object, filling invalid/missing
 * entries with defaults.
 */
function normalizeLanguageStandards(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    verilog: isValidOption(VERILOG_STANDARDS, src.verilog)
      ? src.verilog
      : DEFAULT_LANGUAGE_STANDARDS.verilog,
    systemVerilog: isValidOption(SYSTEMVERILOG_STANDARDS, src.systemVerilog)
      ? src.systemVerilog
      : DEFAULT_LANGUAGE_STANDARDS.systemVerilog,
    vhdl: isValidOption(VHDL_STANDARDS, src.vhdl)
      ? src.vhdl
      : DEFAULT_LANGUAGE_STANDARDS.vhdl
  };
}

/** True when any file in `files` uses a SystemVerilog extension (.sv/.svh/.sva/.svp). */
function hasSystemVerilogFiles(files) {
  if (!Array.isArray(files)) return false;
  return files.some(f => SV_ONLY_EXTS.has(path.extname(String(f || '')).toLowerCase()));
}

/**
 * Return the GHDL `--std=XX` flag for the given project language standards.
 * Example: `'08'` -> `'--std=08'`, `'93'` -> `'--std=93'`.
 */
function ghdlStdFlag(standards) {
  const norm = normalizeLanguageStandards(standards);
  const opt = VHDL_STANDARDS.find(o => o.value === norm.vhdl);
  return `--std=${opt ? opt.ghdlStd : '08'}`;
}

/**
 * Return the `slang` / `read_slang` `--std` value for a compile set.
 * Uses `systemVerilog` when any `.sv*` file is present, otherwise `verilog`.
 */
function slangStdValue(files, standards) {
  const norm = normalizeLanguageStandards(standards);
  if (hasSystemVerilogFiles(files)) {
    const opt = SYSTEMVERILOG_STANDARDS.find(o => o.value === norm.systemVerilog);
    return opt ? opt.slangStd : '1800-2017';
  }
  const opt = VERILOG_STANDARDS.find(o => o.value === norm.verilog);
  return opt ? opt.slangStd : '1364-2005';
}

/** Return `['--std', '<value>']` for standalone `slang` invocations. */
function slangStdArgs(files, standards) {
  return ['--std', slangStdValue(files, standards)];
}

/** Compact display summary for sidebar tree items (e.g. "VHDL-2008 · SV-2017 · V-2005"). */
function formatStandardsSummary(standards) {
  const norm = normalizeLanguageStandards(standards);
  const vhdlYear = norm.vhdl === '87' ? '1987'
    : norm.vhdl === '93' ? '1993'
    : norm.vhdl === '93c' ? '1993c'
    : norm.vhdl === '00' ? '2000'
    : norm.vhdl === '02' ? '2002'
    : norm.vhdl === '19' ? '2019'
    : '2008';
  const svYear = norm.systemVerilog.replace(/^1800-/, '');
  const vYear = norm.verilog.replace(/^1364-/, '');
  return `VHDL-${vhdlYear} · SV-${svYear} · V-${vYear}`;
}

module.exports = {
  VERILOG_STANDARDS,
  SYSTEMVERILOG_STANDARDS,
  VHDL_STANDARDS,
  DEFAULT_LANGUAGE_STANDARDS,
  normalizeLanguageStandards,
  hasSystemVerilogFiles,
  ghdlStdFlag,
  slangStdValue,
  slangStdArgs,
  formatStandardsSummary
};
