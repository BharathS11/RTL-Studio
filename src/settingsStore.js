'use strict';

/**
 * Single source of truth for RTL Studio locations and parameters.
 *
 * Everything the extension and both test suites need is read from the `settings`
 * block of the workspace config file (`.rtl-studio.json`). Nothing here hardcodes a
 * tool location or a default that a user might have changed: unknown or missing keys
 * are reported by the caller rather than guessed.
 *
 * Shape:
 * {
 *   "settings": {
 *     "toolchain":  { "yosysPath": "", "slangPath": "", "ghdlPath": "", "dotPath": "" },
 *     "parameters": { "enableLinting": true, "lintOnOpen": true,
 *                     "showCodeLenses": true, "hideClkRstByDefault": false },
 *     "toolArgs":   { "ghdlCompileArgs": "", "ghdlSimArgs": "",
 *                     "verilatorCompileArgs": "", "verilatorSimArgs": "",
 *                     "slangCompileArgs": "", "slangSimArgs": "",
 *                     "yosysCompileArgs": "", "yosysSimArgs": "" },
 *     "test":       { "projectRoot": "", "testbenchFile": "", "topFile": "",
 *                     "packageFile": "", "muxFile": "",
 *                     "designFiles": ["", ""] }
 *   }
 * }
 */

const fs = require('fs');
const { TOOL_ARG_KEYS, normalizeToolArgs } = require('./toolArgs');

const SETTINGS_SECTION = 'rtlStudio';

/** Tool location keys, each overridable by the user. */
const TOOL_KEYS = ['yosysPath', 'slangPath', 'ghdlPath', 'dotPath', 'pipelinecPath', 'xlsPath'];

/** Product parameters read from the same file. */
const PARAM_BOOL_KEYS = ['enableLinting', 'lintOnOpen', 'showCodeLenses', 'hideClkRstByDefault'];

/** File declarations the automated test suites read; empty means "not declared". */
const TEST_KEYS = ['projectRoot', 'testbenchFile', 'topFile', 'packageFile', 'muxFile'];

/** List-valued test declarations (each entry is a path string). */
const TEST_LIST_KEYS = ['designFiles'];

/** Defaults used only to type a value the user never set; never a tool location. */
const DEFAULT_PARAMETERS = {
  enableLinting: true,
  lintOnOpen: true,
  showCodeLenses: true,
  hideClkRstByDefault: false
};

/** Full mapping of setting key -> default, as consumed by `vscode.workspace.getConfiguration`. */
function defaultSettingsMap() {
  const map = {};
  for (const key of TOOL_KEYS) map[`${SETTINGS_SECTION}.${key}`] = '';
  for (const key of PARAM_BOOL_KEYS) map[`${SETTINGS_SECTION}.${key}`] = DEFAULT_PARAMETERS[key];
  for (const key of TOOL_ARG_KEYS) map[`${SETTINGS_SECTION}.${key}`] = '';
  return map;
}

/** Empty (but complete) settings block. */
function emptySettings() {
  return {
    toolchain: Object.fromEntries(TOOL_KEYS.map(k => [k, ''])),
    parameters: { ...DEFAULT_PARAMETERS },
    toolArgs: normalizeToolArgs({}),
    test: {
      ...Object.fromEntries(TEST_KEYS.map(k => [k, ''])),
      ...Object.fromEntries(TEST_LIST_KEYS.map(k => [k, []]))
    }
  };
}

/** Parse the config file, returning `null` when it is missing or unreadable. */
function readSettingsFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return doc && typeof doc === 'object' ? doc : null;
  } catch (_) {
    return null;
  }
}

/** Extract and normalize the `settings` block, filling absent keys with defaults. */
function readSettings(filePath) {
  const doc = readSettingsFile(filePath);
  return doc ? normalizeSettings(doc.settings) : null;
}

/** Fill any missing key so callers never have to probe for its presence. */
function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const toolchainRaw = src.toolchain && typeof src.toolchain === 'object' ? src.toolchain : {};
  const paramsRaw = src.parameters && typeof src.parameters === 'object' ? src.parameters : {};

  const out = emptySettings();
  for (const key of TOOL_KEYS) {
    const value = toolchainRaw[key];
    out.toolchain[key] = typeof value === 'string' ? value : '';
  }
  for (const key of PARAM_BOOL_KEYS) {
    const value = paramsRaw[key];
    out.parameters[key] = typeof value === 'boolean' ? value : DEFAULT_PARAMETERS[key];
  }
  out.toolArgs = normalizeToolArgs(src.toolArgs);
  const testRaw = src.test && typeof src.test === 'object' ? src.test : {};
  for (const key of TEST_KEYS) {
    const value = testRaw[key];
    out.test[key] = typeof value === 'string' ? value : '';
  }
  for (const key of TEST_LIST_KEYS) {
    const value = testRaw[key];
    out.test[key] = Array.isArray(value) ? value.filter(v => typeof v === 'string' && v.trim() !== '') : [];
  }
  return out;
}

/**
 * Merge a patch of setting keys into a config document without dropping the rest.
 *
 * @param {object} doc        Parsed config document (or `null` for a new file).
 * @param {Record<string, any>} patch Keys as `yosysPath` (without the section prefix).
 * @returns {object} The updated document.
 */
function mergeSettings(doc, patch) {
  const base = doc && typeof doc === 'object' ? doc : {};
  const current = normalizeSettings(base.settings);
  const src = patch && typeof patch === 'object' ? patch : {};

  for (const key of TOOL_KEYS) {
    if (key in src && typeof src[key] === 'string') current.toolchain[key] = src[key];
  }
  for (const key of PARAM_BOOL_KEYS) {
    if (key in src && typeof src[key] === 'boolean') current.parameters[key] = src[key];
  }
  for (const key of TOOL_ARG_KEYS) {
    if (key in src && typeof src[key] === 'string') current.toolArgs[key] = src[key].trim();
  }
  if (src.toolArgs && typeof src.toolArgs === 'object') {
    for (const key of TOOL_ARG_KEYS) {
      if (key in src.toolArgs && typeof src.toolArgs[key] === 'string') {
        current.toolArgs[key] = src.toolArgs[key].trim();
      }
    }
  }
  if (src.test && typeof src.test === 'object') {
    for (const [key, value] of Object.entries(src.test)) {
      if (typeof value === 'string') current.test[key] = value;
    }
    for (const key of TEST_LIST_KEYS) {
      const value = src.test[key];
      if (Array.isArray(value)) current.test[key] = value.filter(v => typeof v === 'string' && v.trim() !== '');
    }
  }
  // Unknown keys are preserved verbatim so a hand-edited file is never silently rewritten.
  for (const [key, value] of Object.entries(src)) {
    if (key === 'test' || key === 'toolArgs') continue;
    if (TOOL_KEYS.includes(key) || PARAM_BOOL_KEYS.includes(key) || TOOL_ARG_KEYS.includes(key)) continue;
    if (key in current.toolchain) current.toolchain[key] = value;
    else current.parameters[key] = value;
  }

  return { ...base, settings: current };
}

/** Write the document back, creating parent directories as needed. */
function writeSettingsFile(filePath, doc) {
  if (!filePath) return false;
  try {
    fs.mkdirSync(require('path').dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

/** Flatten a settings block into VS Code configuration keys (`rtlSchematic.yosysPath`). */
function toConfigKeys(settings) {
  const flat = {};
  for (const key of TOOL_KEYS) flat[`${SETTINGS_SECTION}.${key}`] = settings.toolchain[key];
  for (const key of PARAM_BOOL_KEYS) flat[`${SETTINGS_SECTION}.${key}`] = settings.parameters[key];
  const args = normalizeToolArgs(settings.toolArgs);
  for (const key of TOOL_ARG_KEYS) flat[`${SETTINGS_SECTION}.${key}`] = args[key];
  return flat;
}

/** Inverse of `toConfigKeys`. */
function fromConfigKeys(flat) {
  const src = flat && typeof flat === 'object' ? flat : {};
  const toolchain = {};
  const parameters = {};
  const toolArgs = {};
  for (const key of TOOL_KEYS) toolchain[key] = src[`${SETTINGS_SECTION}.${key}`] ?? '';
  for (const key of PARAM_BOOL_KEYS) {
    parameters[key] = src[`${SETTINGS_SECTION}.${key}`] ?? DEFAULT_PARAMETERS[key];
  }
  for (const key of TOOL_ARG_KEYS) {
    toolArgs[key] = typeof src[`${SETTINGS_SECTION}.${key}`] === 'string'
      ? src[`${SETTINGS_SECTION}.${key}`].trim()
      : '';
  }
  return { toolchain, parameters, toolArgs };
}

module.exports = {
  SETTINGS_SECTION,
  TOOL_KEYS,
  PARAM_BOOL_KEYS,
  TOOL_ARG_KEYS,
  TEST_KEYS,
  TEST_LIST_KEYS,
  DEFAULT_PARAMETERS,
  defaultSettingsMap,
  emptySettings,
  readSettingsFile,
  readSettings,
  normalizeSettings,
  mergeSettings,
  writeSettingsFile,
  toConfigKeys,
  fromConfigKeys
};
