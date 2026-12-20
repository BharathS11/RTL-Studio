'use strict';

/**
 * Pure (no `vscode` import) resolution of toolchain binary paths.
 *
 * Every tool path is configurable through a `rtlSchematic.*` setting. Resolution order:
 *   1. the explicit setting value (supports a leading `~`),
 *   2. the sibling of the configured `yosysPath` (OSS CAD Suite ships all tools in one `bin/`),
 *   3. well-known OSS CAD Suite install locations under the current user's home,
 *   4. the bare tool name, letting the OS resolve it from `PATH`.
 *
 * Nothing in this module hardcodes a machine- or user-specific path.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Tools the extension can invoke, paired with the setting key that overrides the location. */
const TOOLS = ['yosys', 'slang', 'ghdl', 'dot'];

/** Setting keys under the `rtlStudio` section used to override a tool location. */
const SETTING_KEYS = {
  yosys: 'rtlStudio.yosysPath',
  slang: 'rtlStudio.slangPath',
  ghdl: 'rtlStudio.ghdlPath',
  dot: 'rtlStudio.dotPath'
};

/** Platform-correct executable name for a tool. */
function exeName(tool) {
  const base = TOOLS.includes(tool) ? tool : String(tool);
  return process.platform === 'win32' ? `${base}.exe` : base;
}

/** Expand a leading `~` (or `~/...`) to the current user's home directory. */
function expandHome(p) {
  if (typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/** True when the value looks like an explicit path rather than a bare command name. */
function isExplicitPath(p) {
  if (typeof p !== 'string') return false;
  const value = p.trim();
  if (!value) return false;
  return path.isAbsolute(value) || value.startsWith('.') || value.includes(path.sep) || value.includes('/');
}

/** Directory holding a tool, or '' when the value is a bare command name. */
function binDirOf(p) {
  if (!isExplicitPath(p)) return '';
  return path.dirname(expandHome(p));
}

/** Canonical common root folder name for all RTL Studio toolchain installs. */
const RTLSTUDIO_ROOT_NAME = 'rtlstudio';

/**
 * Normalize a user-chosen installation directory so all RTL Studio tools live
 * under a common `rtlstudio/` root folder without double-nesting
 * (`.../rtlstudio/rtlstudio`).
 */
function resolveRtlStudioInstallRoot(baseDir) {
  const expanded = expandHome(baseDir) || os.homedir();
  const resolved = path.resolve(expanded);
  if (path.basename(resolved).toLowerCase() === RTLSTUDIO_ROOT_NAME) {
    return resolved;
  }
  return path.join(resolved, RTLSTUDIO_ROOT_NAME);
}

/**
 * Verify that the current process has write permission to create/modify files
 * inside `dirPath` (walking up to the nearest existing ancestor if `dirPath`
 * does not exist yet). Uses both `fs.accessSync(W_OK)` and a real probe file
 * create/unlink so macOS ACLs/SIP and Windows NTFS ACLs are accurately caught.
 *
 * @returns {{ writable: boolean, checkedDir: string, reason: string }}
 */
function checkDirectoryWritable(dirPath) {
  const expanded = expandHome(dirPath);
  if (!expanded) {
    return { writable: false, checkedDir: '', reason: 'No installation directory specified.' };
  }
  let cur = path.resolve(expanded);
  while (cur && !fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!cur || !fs.existsSync(cur)) {
    return { writable: false, checkedDir: expanded, reason: 'Parent directory does not exist.' };
  }
  try {
    const st = fs.statSync(cur);
    if (!st.isDirectory()) {
      return { writable: false, checkedDir: cur, reason: 'Target path is not a directory.' };
    }
    fs.accessSync(cur, fs.constants.W_OK);
    const probe = path.join(cur, `.rtl_studio_write_probe_${process.pid}_${Date.now()}`);
    const fd = fs.openSync(probe, 'wx');
    fs.closeSync(fd);
    fs.unlinkSync(probe);
    return { writable: true, checkedDir: cur, reason: '' };
  } catch (err) {
    const code = err && err.code ? err.code : 'EACCES';
    const msg = err && err.message ? err.message : 'Permission denied';
    return { writable: false, checkedDir: cur, reason: `${code}: ${msg}` };
  }
}

/** Default install location of a tool in the user's home directory (`~/rtlstudio/oss-cad-suite/bin`). */
function getDefaultToolPath(tool) {
  return path.join(os.homedir(), RTLSTUDIO_ROOT_NAME, 'oss-cad-suite', 'bin', exeName(tool));
}

/** Other conventional OSS CAD Suite & standalone tool locations, checked only when nothing else matched. */
function knownInstallDirs() {
  const home = os.homedir();
  const rtlRoot = path.join(home, RTLSTUDIO_ROOT_NAME);
  return [
    // Common ~/rtlstudio/ root (current default for all installers)
    path.join(rtlRoot, 'oss-cad-suite', 'bin'),
    path.join(rtlRoot, 'ghdl', 'bin'),
    path.join(rtlRoot, 'graphviz', 'bin'),
    path.join(rtlRoot, 'verible', 'bin'),
    // Legacy home-directory layouts
    path.join(home, 'oss-cad-suite', 'bin'),
    path.join(home, 'Documents', 'oss-cad-suite', 'bin'),
    path.join(home, '.rtl-studio', 'oss-cad-suite', 'bin'),
    // Standalone GHDL / Graphviz / Verible installs from scripts/install-{ghdl,dot,verible}.{ps1,sh}.
    path.join(home, 'ghdl', 'bin'),
    path.join(home, 'graphviz', 'bin'),
    path.join(home, 'verible', 'bin'),
    path.join(home, '.rtl-studio', 'ghdl', 'bin'),
    path.join(home, '.rtl-studio', 'graphviz', 'bin'),
    path.join(home, '.rtl-studio', 'verible', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join('/opt', 'oss-cad-suite', 'bin'),
    path.join('/usr', 'local', 'oss-cad-suite', 'bin')
  ];
}

/**
 * Locate the Yosys GHDL plugin (`ghdl.so` / `ghdl.dll`) shipped with an OSS CAD
 * Suite installation. The plugin lives under `<suiteRoot>/share/yosys/plugins`,
 * where `<suiteRoot>` is the parent of the `bin` directory holding `yosys`.
 *
 * Returns the expected plugin path (whether or not it exists on disk), or '' when
 * the layout cannot be determined.
 */
function ghdlYosysPluginPath(yosysPath) {
  const binDir = binDirOf(yosysPath);
  if (!binDir) return '';
  const pluginsDir = path.join(path.dirname(binDir), 'share', 'yosys', 'plugins');
  // Prefer the OS-native extension, but accept either (yosys reports `ghdl.so`
  // even on Windows when the module is missing).
  const names = process.platform === 'win32' ? ['ghdl.dll', 'ghdl.so'] : ['ghdl.so', 'ghdl.dll'];
  for (const name of names) {
    const candidate = path.join(pluginsDir, name);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch (_) {}
  }
  return '';
}

/** True when the Yosys GHDL plugin is present for this yosys installation. */
function ghdlYosysPluginPresent(yosysPath) {
  return ghdlYosysPluginPath(yosysPath) !== '';
}

/**
 * Resolve the binary to invoke for `tool`.
 *
 * @param {string} tool             Tool name (yosys | slang | ghdl | dot).
 * @param {string} configuredPath   Value of the tool's setting, if any.
 * @param {string} yosysPath        Resolved yosys path, used for sibling lookup.
 * @returns {string|null} Absolute path when located on disk, otherwise the bare exe name.
 */
/**
 * Ordered list of locations to probe for a tool: the configured setting first,
 * then the yosys sibling, then the well-known install directories, then PATH.
 */
/**
 * If `rawPath` points to a directory (e.g., `oss-cad-suite/` or `oss-cad-suite/bin/`),
 * resolve the executable for `tool` inside it. Otherwise return `rawPath` unchanged.
 */
function resolveExecutableInPath(tool, rawPath) {
  const expanded = expandHome(rawPath);
  if (!expanded) return '';
  const exe = exeName(tool);
  try {
    if (fs.existsSync(expanded) && fs.statSync(expanded).isDirectory()) {
      for (const candidate of [
        path.join(expanded, exe),
        path.join(expanded, 'bin', exe),
        path.join(expanded, 'oss-cad-suite', 'bin', exe),
        path.join(expanded, RTLSTUDIO_ROOT_NAME, 'oss-cad-suite', 'bin', exe),
        path.join(expanded, RTLSTUDIO_ROOT_NAME, tool, 'bin', exe)
      ]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      }
      return path.join(expanded, exe);
    }
  } catch (_) {}
  return expanded;
}

/** Search `process.env.PATH` for an executable and return its absolute path, or `''`. */
function findOnPath(tool) {
  const exe = exeName(tool);
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = (process.env.PATH || '').split(sep).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exe);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch (_) {}
  }
  return '';
}

function toolCandidates(tool, configuredPath, yosysPath) {
  const exe = exeName(tool);
  const seen = new Set();
  const out = [];
  const push = (value) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  const explicit = resolveExecutableInPath(tool, configuredPath);
  if (explicit) push(explicit);
  const fromYosys = binDirOf(resolveExecutableInPath('yosys', yosysPath));
  if (fromYosys) {
    push(path.join(fromYosys, exe));
    // Also check sibling tool directories under the same common rtlstudio/ root
    // (e.g. <custom>/rtlstudio/oss-cad-suite/bin/yosys -> <custom>/rtlstudio/verible/bin/...).
    const suiteRoot = path.dirname(fromYosys);
    const parentRoot = path.dirname(suiteRoot);
    for (const sub of ['verible', 'ghdl', 'graphviz']) {
      push(path.join(parentRoot, sub, 'bin', exe));
    }
  }
  for (const dir of knownInstallDirs()) push(path.join(dir, exe));
  push(exe);
  return out;
}

function resolveToolPath(tool, configuredPath, yosysPath) {
  for (const cand of toolCandidates(tool, configuredPath, yosysPath)) {
    if (cand === exeName(tool)) return cand; // bare name: let the OS resolve it from PATH
    if (fs.existsSync(cand)) return cand;
  }
  return exeName(tool);
}

/**
 * Resolve every toolchain tool into a settings-driven map.
 *
 * @param {Record<string, string>} settingsMap Setting key -> configured value.
 * @returns {{ yosys: string, slang: (string|null), ghdl: (string|null), dot: (string|null), binDir: string }}
 */
function resolveToolchain(settingsMap) {
  const raw = settingsMap && typeof settingsMap === 'object' ? settingsMap : {};
  const yosys = resolveToolPath('yosys', raw[SETTING_KEYS.yosys], '');
  return {
    yosys,
    slang: resolveToolPath('slang', raw[SETTING_KEYS.slang], yosys),
    ghdl: resolveToolPath('ghdl', raw[SETTING_KEYS.ghdl], yosys),
    dot: resolveToolPath('dot', raw[SETTING_KEYS.dot], yosys),
    binDir: binDirOf(yosys)
  };
}

/**
 * Build an environment for child tools: prepend the shared bin directory to PATH
 * and set GHDL_PREFIX when it ships with the suite.
 *
 * OSS CAD Suite binaries only start when the suite root is activated: its DLLs
 * live in `<root>/lib` (which must be on PATH) and its plugins live under
 * `<root>/lib/qt6/plugins` and `<root>/lib/gdk-pixbuf-2.0`. This mirrors the
 * bundled `environment.ps1` / `environment` scripts so tools resolve whether
 * they are invoked from a shell or directly from the extension.
 */
function buildToolEnv(toolchain, extraEnv) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const env = { ...(extraEnv || process.env) };
  const binDir = toolchain && toolchain.binDir;
  const prepend = [];

  if (binDir && !(env.PATH || '').split(sep).includes(binDir)) {
    prepend.push(binDir);
  }

  // Detect the suite root (parent of `bin/`) and mirror environment.ps1.
  if (binDir) {
    const suiteRoot = path.dirname(binDir);
    const suiteLib = path.join(suiteRoot, 'lib');
    try {
      if (fs.existsSync(suiteLib) && fs.statSync(suiteLib).isDirectory()) {
        if (!(env.PATH || '').split(sep).includes(suiteLib)) prepend.push(suiteLib);
        if (!env.QT_PLUGIN_PATH) {
          const qtPlugins = path.join(suiteLib, 'qt6', 'plugins');
          if (fs.existsSync(qtPlugins)) env.QT_PLUGIN_PATH = qtPlugins;
        }
        if (!env.QT_LOGGING_RULES) env.QT_LOGGING_RULES = '*=false';

        const gdkRoot = path.join(suiteLib, 'gdk-pixbuf-2.0');
        if (!env.GDK_PIXBUF_MODULEDIR && fs.existsSync(gdkRoot)) {
          const versionDir = fs.readdirSync(gdkRoot)
            .map(d => path.join(gdkRoot, d))
            .find(d => fs.existsSync(path.join(d, 'loaders')));
          if (versionDir) {
            env.GDK_PIXBUF_MODULEDIR = path.join(versionDir, 'loaders');
            const loadersCache = path.join(versionDir, 'loaders.cache');
            if (!env.GDK_PIXBUF_MODULE_FILE && fs.existsSync(loadersCache)) {
              env.GDK_PIXBUF_MODULE_FILE = loadersCache;
            }
          }
        }
        if (!env.GTK_EXE_PREFIX) env.GTK_EXE_PREFIX = suiteRoot;
        if (!env.GTK_DATA_PREFIX) env.GTK_DATA_PREFIX = suiteRoot;
      }
    } catch (_) {}
  }

  if (prepend.length) {
    const existing = (env.PATH || '').split(sep).filter(Boolean);
    env.PATH = prepend.concat(existing).join(sep);
  }

  if (binDir && !env.GHDL_PREFIX) {
    const prefix = path.resolve(binDir, '..', 'lib', 'ghdl');
    if (fs.existsSync(prefix)) env.GHDL_PREFIX = prefix;
  }
  return env;
}

module.exports = {
  TOOLS,
  SETTING_KEYS,
  RTLSTUDIO_ROOT_NAME,
  exeName,
  expandHome,
  isExplicitPath,
  binDirOf,
  resolveRtlStudioInstallRoot,
  checkDirectoryWritable,
  getDefaultToolPath,
  knownInstallDirs,
  ghdlYosysPluginPath,
  ghdlYosysPluginPresent,
  resolveExecutableInPath,
  findOnPath,
  toolCandidates,
  resolveToolPath,
  resolveToolchain,
  buildToolEnv
};