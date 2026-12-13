'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isHdlFile, isVhdlFile } = require('./hdlIndex');
const settingsStore = require('./settingsStore');
const {
  normalizeLanguageStandards,
  detectFileLanguage,
  isValidStandardForLanguage
} = require('./languageStandards');

const CONFIG_FILENAME = '.rtl-studio.json';

function toPosixRel(rootDir, filePath) {
  const abs = path.resolve(filePath);
  if (!rootDir) return abs;
  const rel = path.relative(rootDir, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return abs;
}

function resolveFromRoot(rootDir, maybeRel) {
  if (!maybeRel) return '';
  if (path.isAbsolute(maybeRel)) return path.resolve(maybeRel);
  return rootDir ? path.resolve(rootDir, maybeRel) : path.resolve(maybeRel);
}

function commonAncestorDir(dirs) {
  const valid = dirs.filter(Boolean).map(d => path.resolve(d));
  if (valid.length === 0) return '';
  if (valid.length === 1) return valid[0];
  let common = valid[0];
  for (let i = 1; i < valid.length; i++) {
    while (common && common !== path.dirname(common)) {
      if (valid[i] === common || valid[i].startsWith(common + path.sep)) break;
      common = path.dirname(common);
    }
  }
  const home = os.homedir ? path.resolve(os.homedir()) : '';
  const root = path.parse(common).root;
  if (!common || common === root || (home && common === home)) {
    return valid[0];
  }
  return common;
}

function shouldSkipDir(name) {
  if (name.startsWith('.') || name.startsWith('obj_dir') || name.startsWith('sim_build')) return true;
  return (
    name === 'node_modules' ||
    name === 'build' ||
    name === 'work' ||
    name === 'xsim.dir' ||
    name === 'oss-cad-suite' ||
    name.endsWith('.sim') ||
    name.endsWith('.cache') ||
    name.endsWith('.runs')
  );
}

function scanHdlFiles(dirPath, maxDepth = 5) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!shouldSkipDir(e.name)) walk(path.join(dir, e.name), depth + 1);
      } else if (e.isFile() && isHdlFile(e.name)) {
        out.push(path.join(dir, e.name));
      }
    }
  };
  walk(dirPath, 0);
  return out.sort();
}

/**
 * Manages RTL Studio projects, RTL source folders, named libraries, watchers,
 * testbench run results, and `.rtl-studio.json` persistence.
 */
class RtlProjectManager {
  constructor(workspaceRoot) {
    this.workspaceRoot = workspaceRoot ? path.resolve(workspaceRoot) : '';
    this.projects = [];
    this.activeProjectName = '';
    this.watchers = []; // [{ path, kind: 'folder' | 'filelist' }]
    this.tbResults = []; // [{ name, file, passed, durationMs, errors, warnings, timestamp, log }]
    this._settings = settingsStore.emptySettings();
    this._listeners = [];
  }

  onDidChange(listener) {
    this._listeners.push(listener);
    return {
      dispose: () => {
        this._listeners = this._listeners.filter(l => l !== listener);
      }
    };
  }

  _emit() {
    for (const fn of this._listeners) {
      try { fn(); } catch (_) {}
    }
  }

  getConfigPath() {
    return this.workspaceRoot ? path.join(this.workspaceRoot, CONFIG_FILENAME) : '';
  }

  initialize() {
    const cfgPath = this.getConfigPath();
    if (cfgPath && fs.existsSync(cfgPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        // The settings block is authoritative even when no project has been configured yet.
        this._settings = settingsStore.normalizeSettings(data.settings);
        if (Array.isArray(data.projects) && data.projects.length > 0) {
          this.projects = data.projects;
          this.activeProjectName = data.activeProject || data.projects[0].name;
          this.watchers = Array.isArray(data.watchers) ? data.watchers : [];
          this._emit();
          return;
        }
      } catch (_) {}
    }

    // Auto-discover from workspaceRoot
    if (this.workspaceRoot && fs.existsSync(this.workspaceRoot)) {
      const projName = path.basename(this.workspaceRoot);
      const discovered = this._discoverWorkspaceLayout(this.workspaceRoot);
      this.projects = [{
        name: projName,
        type: 'Generic Project',
        topModule: '',
        languageStandards: normalizeLanguageStandards(),
        sourceFolders: discovered.sourceFolders,
        libraries: discovered.libraries
      }];
      this.activeProjectName = projName;
      this.watchers = discovered.watchers;
      this._emit();
    }
  }

  _discoverWorkspaceLayout(rootDir) {
    const files = scanHdlFiles(rootDir);
    const libMap = new Map();
    const folderSet = new Set();

    for (const f of files) {
      const rel = toPosixRel(rootDir, f);
      const parts = rel.split('/');
      const libName = parts.length > 1 ? parts[0] : 'work';
      if (parts.length > 1) folderSet.add(parts[0]);
      else folderSet.add('.');
      if (!libMap.has(libName)) libMap.set(libName, []);
      libMap.get(libName).push(rel);
    }

    // Ensure `rtl` appears before `tb` if both exist
    const libNames = Array.from(libMap.keys()).sort((a, b) => {
      if (a === 'rtl') return -1;
      if (b === 'rtl') return 1;
      if (a === 'tb') return 1;
      if (b === 'tb') return -1;
      return a.localeCompare(b);
    });

    const libraries = libNames.map(name => ({
      name,
      files: libMap.get(name)
    }));

    const watchers = [];
    const flist = path.join(rootDir, 'filelist.f');
    if (fs.existsSync(flist)) {
      watchers.push({ path: 'filelist.f', kind: 'filelist' });
    }
    for (const folder of folderSet) {
      watchers.push({ path: folder, kind: 'folder' });
    }

    return {
      sourceFolders: Array.from(folderSet),
      libraries,
      watchers
    };
  }

  save() {
    const cfgPath = this.getConfigPath();
    if (!cfgPath) return;
    try {
      // Preserve the settings block: it is the single source of truth for
      // tool locations and parameters, and must survive project-config rewrites.
      const existing = settingsStore.readSettingsFile(cfgPath);
      const payload = {
        ...(existing && typeof existing === 'object' ? existing : {}),
        activeProject: this.activeProjectName,
        projects: this.projects,
        watchers: this.watchers,
        settings: this.getSettings()
      };
      fs.writeFileSync(cfgPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    } catch (_) {}
  }

  /** Current settings, read from the config file so there is one source of truth. */
  getSettings() {
    const fromPath = settingsStore.readSettings(this.getConfigPath());
    return fromPath || this._settings;
  }

  /**
   * Persist a partial settings update into the config file.
   * @param {Record<string, any>} patch Keys without the settings-section prefix.
   */
  updateSettings(patch) {
    const cfgPath = this.getConfigPath();
    if (!cfgPath) return this._settings;
    const existing = settingsStore.readSettingsFile(cfgPath);
    const merged = settingsStore.mergeSettings(existing, patch);
    this._settings = settingsStore.normalizeSettings(merged.settings);
    settingsStore.writeSettingsFile(cfgPath, merged);
    return this._settings;
  }

  getActiveProject() {
    return this.projects.find(p => p.name === this.activeProjectName) || this.projects[0] || null;
  }

  getTopModule() {
    const proj = this.getActiveProject();
    return (proj && proj.topModule) || '';
  }

  setTopModule(moduleName, filePath = '') {
    const proj = this.getActiveProject();
    if (!proj) return;
    proj.topModule = (moduleName || '').trim();
    proj.topFile = filePath ? toPosixRel(this.workspaceRoot, filePath) : '';
    this.save();
    this._emit();
  }

  /** Return normalized language standards ({ verilog, systemVerilog, vhdl }) for the active project. */
  getLanguageStandards() {
    const proj = this.getActiveProject();
    return normalizeLanguageStandards(proj && proj.languageStandards);
  }

  /** Update one or more language standards on the active project and persist to `.rtl-studio.json`. */
  setLanguageStandards(patch) {
    const proj = this.getActiveProject();
    if (!proj) return normalizeLanguageStandards(patch);
    const current = normalizeLanguageStandards(proj.languageStandards);
    proj.languageStandards = normalizeLanguageStandards({ ...current, ...(patch || {}) });
    this.save();
    this._emit();
    return proj.languageStandards;
  }

  /** Return raw library-level language standard overrides for `libName` on the active project. */
  getLibraryLanguageStandards(libName) {
    const proj = this.getActiveProject();
    const lib = proj && (proj.libraries || []).find(l => l.name === libName);
    return (lib && lib.languageStandards && typeof lib.languageStandards === 'object')
      ? { ...lib.languageStandards }
      : {};
  }

  /** Set (or clear when value is empty) a library-level language standard override. */
  setLibraryLanguageStandard(libName, langKey, value) {
    const proj = this.getActiveProject();
    const lib = proj && (proj.libraries || []).find(l => l.name === libName);
    if (!lib || !langKey) return null;
    if (!lib.languageStandards || typeof lib.languageStandards !== 'object') {
      lib.languageStandards = {};
    }
    if (!value) {
      delete lib.languageStandards[langKey];
      if (Object.keys(lib.languageStandards).length === 0) delete lib.languageStandards;
    } else if (isValidStandardForLanguage(langKey, value)) {
      lib.languageStandards[langKey] = value;
    }
    this.save();
    this._emit();
    return this.getEffectiveLanguageStandardsForLibrary(libName);
  }

  /** Return the per-file language standard override string, or '' if inherited. */
  getFileLanguageOverride(libName, fileRelOrAbs) {
    const proj = this.getActiveProject();
    const lib = proj && (proj.libraries || []).find(l => l.name === libName);
    if (!lib || !lib.fileLanguageStandards) return '';
    const rel = toPosixRel(this.workspaceRoot, resolveFromRoot(this.workspaceRoot, fileRelOrAbs));
    return lib.fileLanguageStandards[fileRelOrAbs] || lib.fileLanguageStandards[rel] || '';
  }

  /** Set (or clear when value is empty) a per-file language standard override inside a library. */
  setFileLanguageOverride(libName, fileRelOrAbs, value) {
    const proj = this.getActiveProject();
    const lib = proj && (proj.libraries || []).find(l => l.name === libName);
    if (!lib || !fileRelOrAbs) return '';
    const rel = lib.files.includes(fileRelOrAbs)
      ? fileRelOrAbs
      : toPosixRel(this.workspaceRoot, resolveFromRoot(this.workspaceRoot, fileRelOrAbs));
    const langKey = detectFileLanguage(rel);
    if (!lib.fileLanguageStandards || typeof lib.fileLanguageStandards !== 'object') {
      lib.fileLanguageStandards = {};
    }
    if (!value) {
      delete lib.fileLanguageStandards[rel];
      delete lib.fileLanguageStandards[fileRelOrAbs];
      if (Object.keys(lib.fileLanguageStandards).length === 0) delete lib.fileLanguageStandards;
    } else if (langKey && isValidStandardForLanguage(langKey, value)) {
      lib.fileLanguageStandards[rel] = value;
    }
    this.save();
    this._emit();
    return this.getFileLanguageOverride(libName, rel);
  }

  /** Find the library containing `filePath` in the active project, if any. */
  getLibraryForFile(filePath) {
    const proj = this.getActiveProject();
    if (!proj || !filePath) return null;
    const absTarget = path.resolve(filePath);
    for (const lib of proj.libraries || []) {
      for (const rel of lib.files || []) {
        if (resolveFromRoot(this.workspaceRoot, rel) === absTarget) {
          return { library: lib, relPath: rel };
        }
      }
    }
    return null;
  }

  /** Effective language standards for a library: project defaults + library overrides. */
  getEffectiveLanguageStandardsForLibrary(libName) {
    const projStds = this.getLanguageStandards();
    const libOverrides = this.getLibraryLanguageStandards(libName);
    return normalizeLanguageStandards({ ...projStds, ...libOverrides });
  }

  /**
   * Effective language standards for a specific file:
   *   file override > library override > project default.
   */
  getEffectiveLanguageStandardsForFile(filePath, libName) {
    let lib = null;
    let relPath = '';
    const proj = this.getActiveProject();
    if (libName && proj) {
      lib = (proj.libraries || []).find(l => l.name === libName) || null;
      if (lib && filePath) relPath = toPosixRel(this.workspaceRoot, resolveFromRoot(this.workspaceRoot, filePath));
    } else if (filePath) {
      const found = this.getLibraryForFile(filePath);
      if (found) {
        lib = found.library;
        relPath = found.relPath;
      }
    }
    const base = lib
      ? this.getEffectiveLanguageStandardsForLibrary(lib.name)
      : this.getLanguageStandards();
    const langKey = detectFileLanguage(filePath || relPath);
    if (lib && langKey) {
      const fileOverride = this.getFileLanguageOverride(lib.name, relPath || filePath);
      if (fileOverride && isValidStandardForLanguage(langKey, fileOverride)) {
        return normalizeLanguageStandards({ ...base, [langKey]: fileOverride });
      }
    }
    return base;
  }

  addProject(name, type = 'Generic Project') {
    const clean = (name || '').trim();
    if (!clean) return null;
    if (this.projects.some(p => p.name === clean)) {
      this.activeProjectName = clean;
      this.save();
      this._emit();
      return this.getActiveProject();
    }
    const proj = {
      name: clean,
      type,
      topModule: '',
      languageStandards: normalizeLanguageStandards(),
      sourceFolders: [],
      libraries: []
    };
    this.projects.push(proj);
    this.activeProjectName = clean;
    this.save();
    this._emit();
    return proj;
  }

  setActiveProject(name) {
    if (this.projects.some(p => p.name === name)) {
      this.activeProjectName = name;
      this.save();
      this._emit();
    }
  }

  removeProject(name) {
    this.projects = this.projects.filter(p => p.name !== name);
    if (this.activeProjectName === name) {
      this.activeProjectName = this.projects[0] ? this.projects[0].name : '';
    }
    this.save();
    this._emit();
  }

  addLibrary(libName) {
    const proj = this.getActiveProject();
    const clean = (libName || '').trim();
    if (!proj || !clean) return null;
    let lib = proj.libraries.find(l => l.name === clean);
    if (!lib) {
      lib = { name: clean, files: [] };
      proj.libraries.push(lib);
      this.save();
      this._emit();
    }
    return lib;
  }

  removeLibrary(libName) {
    const proj = this.getActiveProject();
    if (!proj) return;
    proj.libraries = proj.libraries.filter(l => l.name !== libName);
    this.save();
    this._emit();
  }

  addSourceFolder(folderPath, libraryName) {
    const proj = this.getActiveProject();
    if (!proj || !folderPath) return [];
    const absFolder = path.resolve(folderPath);
    const relFolder = toPosixRel(this.workspaceRoot, absFolder);
    if (!Array.isArray(proj.sourceFolders)) proj.sourceFolders = [];
    if (!proj.sourceFolders.includes(relFolder)) {
      proj.sourceFolders.push(relFolder);
    }
    const found = scanHdlFiles(absFolder, 10);
    const added = [];
    if (libraryName && String(libraryName).trim()) {
      const lib = this.addLibrary(String(libraryName).trim());
      for (const f of found) {
        const rel = toPosixRel(this.workspaceRoot, f);
        if (!lib.files.includes(rel)) {
          lib.files.push(rel);
          added.push(f);
        }
      }
    } else {
      added.push(...found);
    }
    if (!this.watchers.some(w => w.path === relFolder)) {
      this.watchers.push({ path: relFolder, kind: 'folder' });
    }
    this.save();
    this._emit();
    return added;
  }

  /** Add multiple RTL Source Folders to the active project (subfolders included automatically). */
  addSourceFolders(folderPaths) {
    const proj = this.getActiveProject();
    if (!proj || !Array.isArray(folderPaths)) return [];
    if (!Array.isArray(proj.sourceFolders)) proj.sourceFolders = [];
    const added = [];
    for (const fp of folderPaths) {
      if (!fp) continue;
      const absFolder = path.resolve(fp);
      const relFolder = toPosixRel(this.workspaceRoot, absFolder);
      if (!proj.sourceFolders.includes(relFolder)) {
        proj.sourceFolders.push(relFolder);
      }
      if (!this.watchers.some(w => w.path === relFolder)) {
        this.watchers.push({ path: relFolder, kind: 'folder' });
      }
      added.push(...scanHdlFiles(absFolder, 10));
    }
    this.save();
    this._emit();
    return Array.from(new Set(added)).sort();
  }

  /** True if `filePath` is inside one of the active project's RTL Source Folders (including subfolders). */
  isFileInProjectSourceFolders(filePath) {
    if (!filePath) return false;
    const folders = this.getResolvedSourceFolders();
    if (folders.length === 0) return false;
    const absFile = path.resolve(filePath);
    for (const sf of folders) {
      if (!sf.absPath) continue;
      const absDir = path.resolve(sf.absPath);
      if (absFile === absDir || absFile.startsWith(absDir + path.sep)) {
        return true;
      }
    }
    return false;
  }

  /** True if `filePath` is explicitly assigned to any library on the active project. */
  isFileInProjectLibraries(filePath) {
    if (!filePath) return false;
    return Boolean(this.getLibraryForFile(filePath));
  }

  /** Recursively collect all HDL files under the active project's RTL Source Folders. */
  getProjectSourceFiles() {
    const seen = new Set();
    for (const sf of this.getResolvedSourceFolders()) {
      if (!sf.absPath || !fs.existsSync(sf.absPath)) continue;
      for (const f of scanHdlFiles(sf.absPath, 10)) {
        seen.add(path.resolve(f));
      }
    }
    return Array.from(seen).sort();
  }

  removeSourceFolder(folderRelOrAbs) {
    const proj = this.getActiveProject();
    if (!proj) return;
    proj.sourceFolders = (proj.sourceFolders || []).filter(f => f !== folderRelOrAbs);
    this.watchers = this.watchers.filter(w => w.path !== folderRelOrAbs);
    this.save();
    this._emit();
  }

  addFilesToLibrary(libName, filePaths) {
    const proj = this.getActiveProject();
    if (!proj || !libName || !Array.isArray(filePaths)) return [];
    const lib = this.addLibrary(libName);
    const added = [];
    for (const fp of filePaths) {
      const rel = toPosixRel(this.workspaceRoot, fp);
      if (!lib.files.includes(rel)) {
        lib.files.push(rel);
        added.push(path.resolve(fp));
      }
    }
    this.save();
    this._emit();
    return added;
  }

  removeFileFromLibrary(libName, fileRelOrAbs) {
    const proj = this.getActiveProject();
    if (!proj) return;
    const lib = proj.libraries.find(l => l.name === libName);
    if (!lib) return;
    const absTarget = resolveFromRoot(this.workspaceRoot, fileRelOrAbs);
    lib.files = lib.files.filter(f => f !== fileRelOrAbs && resolveFromRoot(this.workspaceRoot, f) !== absTarget);
    if (lib.fileLanguageStandards) {
      delete lib.fileLanguageStandards[fileRelOrAbs];
      const rel = toPosixRel(this.workspaceRoot, absTarget);
      delete lib.fileLanguageStandards[rel];
      if (Object.keys(lib.fileLanguageStandards).length === 0) delete lib.fileLanguageStandards;
    }
    this.save();
    this._emit();
  }

  importFilelist(filelistPath) {
    if (!filelistPath || !fs.existsSync(filelistPath)) return 0;
    const baseDir = path.dirname(path.resolve(filelistPath));
    const lines = fs.readFileSync(filelistPath, 'utf8').split(/\r?\n/);
    let count = 0;
    for (const raw of lines) {
      const line = raw.replace(/\/\/.*$/, '').replace(/#.*$/, '').trim();
      if (!line || line.startsWith('-') || line.startsWith('+')) continue;
      const abs = path.resolve(baseDir, line);
      if (!fs.existsSync(abs) || !isHdlFile(abs)) continue;
      const rel = toPosixRel(this.workspaceRoot, abs);
      const parts = rel.split('/');
      const libName = parts.length > 1 ? parts[0] : 'work';
      const added = this.addFilesToLibrary(libName, [abs]);
      count += added.length;
    }
    const relList = toPosixRel(this.workspaceRoot, filelistPath);
    if (!this.watchers.some(w => w.path === relList)) {
      this.watchers.push({ path: relList, kind: 'filelist' });
      this.save();
      this._emit();
    }
    return count;
  }

  exportFilelist(outPath) {
    const proj = this.getActiveProject();
    if (!proj || !outPath) return 0;
    const lines = [];
    for (const lib of proj.libraries) {
      lines.push(`// Library: ${lib.name}`);
      for (const f of lib.files) {
        lines.push(f);
      }
    }
    fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
    return proj.libraries.reduce((s, l) => s + l.files.length, 0);
  }

  addWatcher(targetPath, kind = 'folder') {
    const rel = toPosixRel(this.workspaceRoot, targetPath);
    if (!this.watchers.some(w => w.path === rel)) {
      this.watchers.push({ path: rel, kind });
      this.save();
      this._emit();
    }
  }

  removeWatcher(relPath) {
    this.watchers = this.watchers.filter(w => w.path !== relPath);
    this.save();
    this._emit();
  }

  getResolvedLibraryFiles() {
    const proj = this.getActiveProject();
    if (!proj) return [];
    const out = [];
    for (const lib of proj.libraries) {
      for (const f of lib.files) {
        out.push({
          library: lib.name,
          relPath: f,
          absPath: resolveFromRoot(this.workspaceRoot, f),
          isVhdl: isVhdlFile(f)
        });
      }
    }
    return out;
  }

  getResolvedSourceFolders() {
    const proj = this.getActiveProject();
    if (!proj) return [];
    return (proj.sourceFolders || []).map(f => ({
      relPath: f,
      absPath: resolveFromRoot(this.workspaceRoot, f)
    }));
  }

  /**
   * Resolve the active project's root folder from its Project Settings
   * (RTL Source Folders first, then Library files, then fallbackFile / workspaceRoot).
   */
  getProjectRootDir(fallbackFile = '') {
    const sourceDirs = this.getResolvedSourceFolders()
      .map(sf => sf.absPath)
      .filter(Boolean);
    if (sourceDirs.length > 0) {
      return commonAncestorDir(sourceDirs);
    }
    const libDirs = this.getResolvedLibraryFiles()
      .map(lf => (lf.absPath ? path.dirname(lf.absPath) : ''))
      .filter(Boolean);
    if (libDirs.length > 0) {
      return commonAncestorDir(libDirs);
    }
    if (fallbackFile) return path.dirname(path.resolve(fallbackFile));
    return this.workspaceRoot || '';
  }

  /**
   * Simulation working directory for the active project: `<project_folder>/sim/work`.
   */
  getSimulationDir(fallbackFile = '') {
    const projRoot = this.getProjectRootDir(fallbackFile);
    return projRoot ? path.join(projRoot, 'sim', 'work') : '';
  }

  getTestbenchEntries(hdlIndex) {
    const entries = [];
    const seen = new Set();

    // 1. Check indexed symbols for tb_* or *_tb modules/entities
    if (hdlIndex) {
      for (const s of hdlIndex.getAllSymbols()) {
        if (s.kind !== 'module' && s.kind !== 'entity') continue;
        const lower = s.name.toLowerCase();
        const inTbDir = s.file && /(?:^|[/\\])tb(?:[/\\]|$)/i.test(s.file);
        if (lower.startsWith('tb_') || lower.endsWith('_tb') || lower.includes('testbench') || inTbDir) {
          if (!seen.has(s.name)) {
            seen.add(s.name);
            entries.push({
              name: s.name,
              file: s.file,
              line: s.line,
              isVhdl: s.isVhdl
            });
          }
        }
      }
    }

    // 2. Fallback: check `tb` library files
    for (const f of this.getResolvedLibraryFiles()) {
      if (f.library.toLowerCase() === 'tb' || /^tb_|_tb\./i.test(path.basename(f.absPath))) {
        const base = path.basename(f.absPath, path.extname(f.absPath));
        if (!seen.has(base)) {
          seen.add(base);
          entries.push({
            name: base,
            file: f.absPath,
            line: 0,
            isVhdl: f.isVhdl
          });
        }
      }
    }

    return entries;
  }

  /**
   * Discover waveform dump files (.fst prioritized, then .vcd / .ghw) in the active
   * project's simulation directory, project root, and workspace, sorted by recency.
   */
  findWaveformFiles(maxDepth = 4) {
    const roots = Array.from(new Set(
      [this.getSimulationDir(), this.getProjectRootDir(), this.workspaceRoot]
        .filter(d => d && fs.existsSync(d))
        .map(d => path.resolve(d))
    ));
    if (roots.length === 0) return [];
    const WAVE_EXTS = new Set(['.fst', '.vcd', '.ghw']);
    const found = [];
    const seenAbs = new Set();
    const walk = (dir, depth) => {
      if (depth > maxDepth) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of entries) {
        if (e.isDirectory()) {
          if (!shouldSkipDir(e.name)) walk(path.join(dir, e.name), depth + 1);
        } else if (e.isFile()) {
          const ext = path.extname(e.name).toLowerCase();
          if (WAVE_EXTS.has(ext)) {
            const abs = path.resolve(dir, e.name);
            if (seenAbs.has(abs)) continue;
            seenAbs.add(abs);
            let mtimeMs = 0;
            let size = 0;
            try {
              const st = fs.statSync(abs);
              mtimeMs = st.mtimeMs;
              size = st.size;
            } catch (_) {}
            found.push({
              name: e.name,
              ext,
              relPath: toPosixRel(this.workspaceRoot, abs),
              absPath: abs,
              mtimeMs,
              size
            });
          }
        }
      }
    };
    for (const r of roots) walk(r, 0);
    return found.sort((a, b) => {
      const aFst = a.ext === '.fst' ? 0 : 1;
      const bFst = b.ext === '.fst' ? 0 : 1;
      if (aFst !== bFst) return aFst - bFst;
      return b.mtimeMs - a.mtimeMs;
    });
  }

  recordTestbenchResult(result) {
    this.tbResults.unshift({
      ...result,
      timestamp: new Date().toLocaleTimeString()
    });
    if (this.tbResults.length > 20) this.tbResults.length = 20;
    this._emit();
  }

  exportBundle(extensionSettings) {
    return {
      version: '0.7.0',
      exportedAt: new Date().toISOString(),
      activeProject: this.activeProjectName,
      projects: this.projects,
      watchers: this.watchers,
      extensionSettings: extensionSettings || {}
    };
  }

  importBundle(data) {
    if (!data || typeof data !== 'object') return false;
    if (Array.isArray(data.projects) && data.projects.length > 0) {
      this.projects = data.projects;
      this.activeProjectName = data.activeProject || data.projects[0].name;
    }
    if (Array.isArray(data.watchers)) {
      this.watchers = data.watchers;
    }
    this.save();
    this._emit();
    return true;
  }
}

module.exports = {
  RtlProjectManager,
  CONFIG_FILENAME,
  settingsStore,
  toPosixRel,
  resolveFromRoot
};
