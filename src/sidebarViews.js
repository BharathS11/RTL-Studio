'use strict';

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { resolveFromRoot } = require('./projectManager');
const { resolveEffectiveYosysPath, saveDetectedToolchainPaths } = require('./toolchainInstaller');
const toolPaths = require('./toolPaths');
const {
  VERILOG_STANDARDS,
  SYSTEMVERILOG_STANDARDS,
  VHDL_STANDARDS,
  formatStandardsSummary,
  detectFileLanguage,
  formatSingleStandard
} = require('./languageStandards');
const { TOOL_ARG_KEYS } = require('./toolArgs');
const { detectPypelinecKind, resolvePipelinecExecutable } = require('./pipelinecSupport');
const { isDslxFile, resolveXlsToolchain } = require('./xlsSupport');

// ---------------------------------------------------------------------------
// 1. Projects View
// ---------------------------------------------------------------------------
class ProjectsTreeProvider {
  constructor(projectManager) {
    this.pm = projectManager;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.pm.onDidChange(() => this.refresh());
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(el) { return el; }
  getChildren() {
    const active = this.pm.getActiveProject();
    return this.pm.projects.map(p => {
      const isActive = active && p.name === active.name;
      const item = new vscode.TreeItem(p.name, vscode.TreeItemCollapsibleState.None);
      item.description = isActive ? 'Active' : (p.type || 'Generic Project');
      item.tooltip = `${p.name} (${isActive ? 'Active' : 'Inactive'}) — ${(p.sourceFolders || []).length} source folders, ${(p.libraries || []).length} libraries${isActive ? '' : '. Click the ✓ button to activate this project.'}`;
      item.iconPath = isActive
        ? new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('charts.green'))
        : new vscode.ThemeIcon('folder');
      item.contextValue = isActive ? 'activeProject' : 'inactiveProject';
      item.projectName = p.name;
      return item;
    });
  }
}

// ---------------------------------------------------------------------------
// 2. Project Settings: RTL Source Folders & Libraries View
// ---------------------------------------------------------------------------
class FilesLibrariesTreeProvider {
  constructor(projectManager) {
    this.pm = projectManager;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.pm.onDidChange(() => this.refresh());
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(el) { return el; }
  getChildren(element) {
    const proj = this.pm.getActiveProject();
    if (!proj) return [];

    if (!element) {
      const nodes = [];
      // Project Language Standards quick-config item
      const stdItem = new vscode.TreeItem(
        'Language Standards',
        vscode.TreeItemCollapsibleState.None
      );
      stdItem.nodeKind = 'languageStandards';
      stdItem.contextValue = 'languageStandards';
      stdItem.description = typeof this.pm.getLanguageStandards === 'function'
        ? formatStandardsSummary(this.pm.getLanguageStandards())
        : '';
      stdItem.tooltip = 'Click to configure project default Verilog, SystemVerilog, and VHDL standards';
      stdItem.iconPath = new vscode.ThemeIcon('settings-gear');
      stdItem.command = {
        command: 'rtlStudio.configureLanguageStandards',
        title: 'Configure Language Standards'
      };
      nodes.push(stdItem);

      // Top-level Source Folders container
      const srcRoot = new vscode.TreeItem(
        'RTL Source Folders',
        vscode.TreeItemCollapsibleState.Collapsed
      );
      srcRoot.nodeKind = 'sourceFoldersRoot';
      srcRoot.contextValue = 'sourceFoldersRoot';
      srcRoot.description = `${(proj.sourceFolders || []).length}`;
      srcRoot.iconPath = new vscode.ThemeIcon('folder-library');
      nodes.push(srcRoot);

      // Library nodes (e.g., rtl, tb, work)
      for (const lib of proj.libraries || []) {
        const libItem = new vscode.TreeItem(
          lib.name,
          lib.files.length > 0
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed
        );
        libItem.nodeKind = 'library';
        libItem.libraryName = lib.name;
        libItem.contextValue = 'hdlLibrary';
        const libOverrides = typeof this.pm.getLibraryLanguageStandards === 'function'
          ? this.pm.getLibraryLanguageStandards(lib.name)
          : {};
        const overrideBadges = Object.entries(libOverrides)
          .map(([k, v]) => formatSingleStandard(k, v))
          .filter(Boolean);
        libItem.description = overrideBadges.length > 0
          ? `${lib.files.length} files · ${overrideBadges.join(', ')}`
          : `${lib.files.length} files`;
        libItem.tooltip = overrideBadges.length > 0
          ? `Library ${lib.name} (${lib.files.length} files) — Standards: ${overrideBadges.join(', ')}`
          : `Library ${lib.name} (${lib.files.length} files) — Inherits project language standards (click gear icon to override)`;
        libItem.iconPath = new vscode.ThemeIcon('library');
        nodes.push(libItem);
      }
      return nodes;
    }

    if (element.nodeKind === 'sourceFoldersRoot') {
      return (proj.sourceFolders || []).map(f => {
        const abs = resolveFromRoot(this.pm.workspaceRoot, f);
        const item = new vscode.TreeItem(f, vscode.TreeItemCollapsibleState.None);
        item.nodeKind = 'sourceFolder';
        item.folderPath = f;
        item.absPath = abs;
        item.contextValue = 'rtlSourceFolder';
        item.tooltip = `${abs} (subfolders included automatically)`;
        item.iconPath = new vscode.ThemeIcon('folder');
        return item;
      });
    }

    if (element.nodeKind === 'library') {
      const lib = (proj.libraries || []).find(l => l.name === element.libraryName);
      if (!lib) return [];
      return lib.files.map(relFile => {
        const abs = resolveFromRoot(this.pm.workspaceRoot, relFile);
        const ext = path.extname(relFile).toLowerCase();
        const pcKind = detectPypelinecKind(abs);
        const dslx = isDslxFile(abs);
        const badge = dslx ? '(X)'
          : pcKind === 'pipelinec' ? '(PC)'
          : pcKind === 'pypeline' ? '(PYP)'
          : (ext === '.vhd' || ext === '.vhdl') ? '(VHD)' : ext === '.v' ? '(V)' : '(SV)';
        const item = new vscode.TreeItem(
          `${path.basename(relFile)} ${badge}`,
          vscode.TreeItemCollapsibleState.None
        );
        item.nodeKind = 'libraryFile';
        item.libraryName = lib.name;
        item.relPath = relFile;
        item.file = abs;
        item.fileLanguage = detectFileLanguage(relFile);
        item.contextValue = dslx ? 'dslxFile'
          : pcKind === 'pipelinec' ? 'pipelinecFile'
          : pcKind === 'pypeline' ? 'pypelineFile'
          : (ext === '.vhd' || ext === '.vhdl') ? 'vhdlFile' : 'svFile';
        const fileOverride = typeof this.pm.getFileLanguageOverride === 'function'
          ? this.pm.getFileLanguageOverride(lib.name, relFile)
          : '';
        if (fileOverride && item.fileLanguage) {
          const stdLabel = formatSingleStandard(item.fileLanguage, fileOverride);
          item.description = stdLabel;
          item.tooltip = `${relFile} (library: ${lib.name} · override: ${stdLabel})`;
        } else {
          item.tooltip = `${relFile} (library: ${lib.name} · inherits library/project standard)`;
        }
        item.iconPath = new vscode.ThemeIcon('file-code');
        item.command = {
          command: 'vscode.open',
          title: 'Open Source File',
          arguments: [vscode.Uri.file(abs)]
        };
        return item;
      });
    }

    return [];
  }
}

// ---------------------------------------------------------------------------
// 3. Watchers View
// ---------------------------------------------------------------------------
class WatchersTreeProvider {
  constructor(projectManager) {
    this.pm = projectManager;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.pm.onDidChange(() => this.refresh());
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(el) { return el; }
  getChildren() {
    return (this.pm.watchers || []).map(w => {
      const item = new vscode.TreeItem(w.path, vscode.TreeItemCollapsibleState.None);
      item.description = w.kind === 'filelist' ? 'Filelist' : 'Folder';
      item.watcherPath = w.path;
      item.contextValue = 'hdlWatcher';
      item.iconPath = new vscode.ThemeIcon(w.kind === 'filelist' ? 'list-flat' : 'eye');
      return item;
    });
  }
}

// ---------------------------------------------------------------------------
// 4. Tasks View
// ---------------------------------------------------------------------------
class TasksTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(el) { return el; }
  getChildren() {
    const defs = [
      { label: 'Lint Active Project (slang / ghdl)', cmd: 'rtlStudio.lintProject', icon: 'check-all' },
      { label: 'Re-index HDL Workspace', cmd: 'rtlSchematic.refreshHierarchy', icon: 'refresh' },
      { label: 'Open Active File Schematic', cmd: 'rtlSchematic.openDiagram', icon: 'circuit-board' },
      { label: 'View Waveform (.fst)', cmd: 'rtlStudio.viewWaveform', icon: 'pulse' },
      { label: 'PipelineC/Pypeline: Compile to VHDL/Verilog', cmd: 'rtlStudio.pipelinecCompile', icon: 'tools' },
      { label: 'PipelineC/Pypeline: Simulate + Waveform', cmd: 'rtlStudio.pipelinecSimulateWaveform', icon: 'pulse' },
      { label: 'PipelineC/Pypeline: Open Generated Schematic', cmd: 'rtlStudio.pipelinecOpenSchematic', icon: 'circuit-board' },
      { label: 'DSLX: Run Full XLS Flow (Synth + Schematic + Sim)', cmd: 'rtlStudio.xlsFullFlow', icon: 'rocket' },
      { label: 'DSLX: Synthesize to Verilog/SV (XLS)', cmd: 'rtlStudio.xlsSynthesize', icon: 'tools' },
      { label: 'DSLX: Simulate + Waveform (XLS)', cmd: 'rtlStudio.xlsSimulateWaveform', icon: 'pulse' },
      { label: 'DSLX: Open Generated Schematic (XLS)', cmd: 'rtlStudio.xlsOpenSchematic', icon: 'circuit-board' },
      { label: 'Clean Simulation Results (wipe sim/work)', cmd: 'rtlStudio.cleanSimResults', icon: 'trash' },
      { label: 'Show RTL Studio Output Log', cmd: 'rtlStudio.showOutput', icon: 'output' },
      { label: 'Import filelist.f into Libraries', cmd: 'rtlStudio.importFilelist', icon: 'cloud-download' },
      { label: 'Export Libraries to filelist.f', cmd: 'rtlStudio.exportFilelist', icon: 'cloud-upload' }
    ];
    return defs.map(d => {
      const item = new vscode.TreeItem(d.label, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon(d.icon);
      item.command = { command: d.cmd, title: d.label };
      return item;
    });
  }
}

// ---------------------------------------------------------------------------
// 5. Testbenches View
// ---------------------------------------------------------------------------
class TestbenchesTreeProvider {
  constructor(projectManager, hdlIndex) {
    this.pm = projectManager;
    this.index = hdlIndex;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.pm.onDidChange(() => this.refresh());
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(el) { return el; }
  getChildren() {
    const tbs = this.pm.getTestbenchEntries(this.index);
    return tbs.map(tb => {
      const item = new vscode.TreeItem(tb.name, vscode.TreeItemCollapsibleState.None);
      item.moduleType = tb.name;
      item.file = tb.file;
      item.isVhdl = tb.isVhdl;
      item.isPipelinec = Boolean(tb.isPipelinec);
      item.isPypeline = Boolean(tb.isPypeline);
      item.isDslx = Boolean(tb.isDslx);
      item.isDslxTest = Boolean(tb.isDslxTest);
      item.contextValue = 'hdlTestbench';
      if (tb.isPipelinec) item.description = 'PipelineC';
      else if (tb.isPypeline) item.description = 'Pypeline';
      else if (tb.isDslx) item.description = tb.isDslxTest ? 'DSLX test' : 'DSLX';
      item.tooltip = `${tb.name} — ${tb.file}`;
      item.iconPath = new vscode.ThemeIcon('beaker');
      item.command = {
        command: 'vscode.open',
        title: 'Open Testbench',
        arguments: [vscode.Uri.file(tb.file)]
      };
      return item;
    });
  }
}

// ---------------------------------------------------------------------------
// 6. Testbenches - Output View
// ---------------------------------------------------------------------------
class TestbenchOutputTreeProvider {
  constructor(projectManager) {
    this.pm = projectManager;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.pm.onDidChange(() => this.refresh());
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(el) { return el; }
  getChildren() {
    const items = [];

    // 1. Active project's waveform history (up to 3 newest files, newest at top)
    const waves = typeof this.pm.getWaveformHistory === 'function'
      ? this.pm.getWaveformHistory()
      : this.pm.findWaveformFiles().slice(0, 3);
    for (const w of waves) {
      const sizeStr = w.size >= 1024 * 1024
        ? `${(w.size / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.max(1, Math.round(w.size / 1024))} KB`;
      const wItem = new vscode.TreeItem(`View Waveform: ${w.name}`, vscode.TreeItemCollapsibleState.None);
      wItem.description = sizeStr;
      wItem.tooltip = `Open ${w.relPath} in VS Code waveform viewer (VaporView)`;
      wItem.iconPath = new vscode.ThemeIcon('pulse', new vscode.ThemeColor('charts.blue'));
      wItem.contextValue = 'tbWaveform';
      wItem.waveformPath = w.absPath;
      wItem.command = {
        command: 'rtlStudio.viewWaveform',
        title: 'View Waveform',
        arguments: [w.absPath]
      };
      items.push(wItem);
    }

    // 2. Active project's testbench compile/run history (newest at top)
    const results = typeof this.pm.getTbResults === 'function' ? this.pm.getTbResults() : this.pm.tbResults;
    for (let idx = 0; idx < results.length; idx++) {
      const r = results[idx];
      const item = new vscode.TreeItem(r.name, vscode.TreeItemCollapsibleState.None);
      item.description = `${r.passed ? 'PASS' : 'FAIL'} · ${r.durationMs}ms · ${r.timestamp}`;
      item.tooltip = `${r.name}: ${r.errors} errors, ${r.warnings} warnings`;
      item.iconPath = new vscode.ThemeIcon(
        r.passed ? 'pass' : 'error',
        new vscode.ThemeColor(r.passed ? 'charts.green' : 'charts.red')
      );
      item.contextValue = 'tbResult';
      item.resultIndex = idx;
      item.command = {
        command: 'rtlStudio.showTbOutput',
        title: 'Show Testbench Log',
        arguments: [r]
      };
      items.push(item);
    }

    if (items.length === 0) {
      const empty = new vscode.TreeItem('View Waveform (.fst)', vscode.TreeItemCollapsibleState.None);
      empty.description = 'Select .fst file or run ▶';
      empty.iconPath = new vscode.ThemeIcon('pulse');
      empty.contextValue = 'tbWaveform';
      empty.command = {
        command: 'rtlStudio.viewWaveform',
        title: 'View Waveform'
      };
      items.push(empty);
    }
    return items;
  }
}

// ---------------------------------------------------------------------------
// 7. Configuration & Extension Settings Webview View
// ---------------------------------------------------------------------------
function checkToolVersion(binPath, args, extraEnv) {
  return new Promise((resolve) => {
    if (!binPath) {
      resolve({ ok: false, version: 'Not found' });
      return;
    }
    const isExplicitPath = path.isAbsolute(binPath) || binPath.includes(path.sep) || binPath.includes('/');
    if (isExplicitPath && !fs.existsSync(binPath)) {
      resolve({ ok: false, version: 'Not found' });
      return;
    }
    const opts = { timeout: 5000 };
    if (extraEnv) opts.env = extraEnv;
    execFile(binPath, args, opts, (err, stdout, stderr) => {
      const out = ((stdout || '') + '\n' + (stderr || '')).trim().split(/\r?\n/)[0] || '';
      resolve({ ok: !err, version: out.slice(0, 60) || (err ? 'Not found' : 'OK') });
    });
  });
}

async function verifyToolchainSetup() {
  const cfg = vscode.workspace.getConfiguration('rtlStudio');
  const toolchain = toolPaths.resolveToolchain({
    'rtlStudio.yosysPath': cfg.get('yosysPath', ''),
    'rtlStudio.slangPath': cfg.get('slangPath', ''),
    'rtlStudio.ghdlPath': cfg.get('ghdlPath', ''),
    'rtlStudio.dotPath': cfg.get('dotPath', '')
  });
  const yosysPath = resolveEffectiveYosysPath(toolchain.yosys);
  const suiteEnv = toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(yosysPath) });
  const ghdlPlugin = toolPaths.ghdlYosysPluginPath(yosysPath);
  const resolveVeribleBin = (settingKey, binName) => {
    const resolved = toolPaths.resolveToolPath(binName, cfg.get(settingKey, ''), yosysPath);
    if (resolved && toolPaths.isExplicitPath(resolved)) return resolved;
    const exe = toolPaths.exeName(binName);
    for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
      const cand = path.join(dir, exe);
      if (fs.existsSync(cand)) return cand;
    }
    return resolved;
  };
  const checks = [
    { name: 'yosys', path: yosysPath, args: ['-V'], env: suiteEnv },
    { name: 'slang', path: toolPaths.resolveToolPath('slang', toolchain.slang, yosysPath), args: ['--version'], env: suiteEnv },
    { name: 'dot (Graphviz)', path: toolPaths.resolveToolPath('dot', toolchain.dot, yosysPath), args: ['-V'], env: suiteEnv },
    { name: 'ghdl (VHDL)', path: toolPaths.resolveToolPath('ghdl', toolchain.ghdl, yosysPath), args: ['--version'], env: suiteEnv },
    { name: 'verible-verilog-format', path: resolveVeribleBin('veribleFormatPath', 'verible-verilog-format'), args: ['--version'], env: suiteEnv },
    { name: 'verible-verilog-lint', path: resolveVeribleBin('veribleLintPath', 'verible-verilog-lint'), args: ['--version'], env: suiteEnv }
  ];
  const results = [];
  for (const c of checks) {
    const res = await checkToolVersion(c.path, c.args, c.env);
    results.push({ name: c.name, ok: res.ok, version: res.version });
  }

  // The Yosys GHDL plugin (`ghdl.so`) is only shipped by the OSS CAD Suite for
  // linux-x64 and darwin-arm64 — never for Windows. When it is absent, VHDL
  // schematics fall back to a structural elaboration, so this is informational
  // rather than a hard failure.
  if (ghdlPlugin) {
    const res = await checkToolVersion(yosysPath, ['-m', 'ghdl', '-p', 'help ghdl'], suiteEnv);
    results.push({ name: 'yosys -m ghdl (VHDL schematics)', ok: res.ok, version: res.ok ? 'Ready' : res.version });
  } else {
    results.push({
      name: 'yosys -m ghdl (VHDL schematics)',
      ok: false,
      status: 'info',
      version: 'Plugin not shipped for this platform — structural VHDL fallback used'
    });
  }

  const pcExec = resolvePipelinecExecutable(cfg.get('pipelinecPath', '') || '');
  if (pcExec && pcExec.found) {
    results.push({
      name: 'PipelineC / Pypeline',
      ok: true,
      version: path.basename(pcExec.bin)
    });
  } else {
    results.push({
      name: 'PipelineC / Pypeline',
      ok: false,
      status: 'info',
      version: 'Optional — click Install PipelineC / Pypeline'
    });
  }

  const xlsTc = resolveXlsToolchain(cfg.get('xlsPath', '') || '');
  if (xlsTc && xlsTc.foundAny) {
    const tools = [xlsTc.irConverter && 'ir_converter', xlsTc.opt && 'opt', xlsTc.codegen && 'codegen', xlsTc.interpreter && 'interp'].filter(Boolean);
    results.push({
      name: 'Google XLS (DSLX)',
      ok: true,
      version: tools.join(', ') || 'Ready'
    });
  } else {
    results.push({
      name: 'Google XLS (DSLX)',
      ok: false,
      status: 'info',
      version: 'Optional — click Install Google XLS (DSLX)'
    });
  }

  if (vscode.extensions && typeof vscode.extensions.getExtension === 'function') {
    const vv = vscode.extensions.getExtension('lramseyer.vaporview');
    results.push({
      name: 'VaporView (waveforms)',
      ok: Boolean(vv),
      version: vv ? `v${(vv.packageJSON && vv.packageJSON.version) || 'installed'}` : 'Install lramseyer.vaporview'
    });
  }
  return results;
}

const GLOBAL_TOOL_KEYS = new Set([
  'yosysPath', 'slangPath', 'ghdlPath', 'dotPath',
  'veribleFormatPath', 'veribleLintPath',
  'pipelinecPath', 'pipelinecMode', 'pipelinecSimBackend', 'pipelinecAutoOpenWaveform',
  'xlsPath', 'xlsGenerator', 'xlsDelayModel', 'xlsPipelineStages', 'xlsClockPeriodPs',
  'xlsOptLevel', 'xlsUseSystemVerilog', 'xlsResetSignal', 'xlsResetActiveLow',
  'xlsFlopInputs', 'xlsFlopOutputs', 'xlsEnableResourceSharing',
  'xlsCompareMode', 'xlsSimCycles', 'xlsAutoOpenWaveform',
  'dslxStdlibPath', 'dslxLsPath',
  'enableLinting', 'lintOnOpen', 'showCodeLenses', 'hideClkRstByDefault',
  ...TOOL_ARG_KEYS
]);

class ConfigurationWebviewProvider {
  constructor(context, projectManager, getYosysPath, options = {}) {
    this.context = context;
    this.pm = projectManager;
    this.getYosysPath = getYosysPath;
    this.onLanguageStandardsChanged = options.onLanguageStandardsChanged || null;
    this._view = null;
    if (this.pm && typeof this.pm.onDidChange === 'function') {
      this.pm.onDidChange(() => this.refresh());
    }
  }

  _getCurrentSettings() {
    // The settings file is the single source of truth; VS Code configuration is the
    // input channel that feeds it (captured on activation and on every change).
    const settings = this.pm.getSettings();
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const stds = typeof this.pm.getLanguageStandards === 'function'
      ? this.pm.getLanguageStandards()
      : {};
    const proj = typeof this.pm.getActiveProject === 'function' ? this.pm.getActiveProject() : null;
    const toolArgsOut = {};
    for (const key of TOOL_ARG_KEYS) {
      toolArgsOut[key] = cfg.get(key, '') || '';
    }
    return {
      yosysPath: resolveEffectiveYosysPath(settings.toolchain.yosysPath || cfg.get('yosysPath', '')),
      slangPath: settings.toolchain.slangPath || cfg.get('slangPath', '') || '',
      ghdlPath: settings.toolchain.ghdlPath || cfg.get('ghdlPath', '') || '',
      dotPath: settings.toolchain.dotPath || cfg.get('dotPath', '') || '',
      enableLinting: settings.parameters.enableLinting,
      lintOnOpen: settings.parameters.lintOnOpen,
      showCodeLenses: settings.parameters.showCodeLenses,
      hideClkRstByDefault: settings.parameters.hideClkRstByDefault,
      ...toolArgsOut,
      projectName: proj ? proj.name : '',
      verilogStandard: stds.verilog || '1364-2005',
      systemVerilogStandard: stds.systemVerilog || '1800-2017',
      vhdlStandard: stds.vhdl || '08'
    };
  }

  refresh() {
    if (this._view) {
      this._view.webview.postMessage({
        type: 'syncSettings',
        settings: this._getCurrentSettings()
      });
    }
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this._buildHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (!msg) return;
      if (msg.type === 'ready') {
        this.refresh();
      } else if (msg.type === 'updateSetting') {
        const cfg = vscode.workspace.getConfiguration('rtlStudio');
        const target = GLOBAL_TOOL_KEYS.has(msg.key)
          ? vscode.ConfigurationTarget.Global
          : vscode.ConfigurationTarget.Workspace;
        if (typeof cfg.update === 'function') {
          await cfg.update(msg.key, msg.value, target);
        }
        // Mirror the change into the settings file so it stays the single source of truth.
        this.pm.updateSettings({ [msg.key]: msg.value });
        // If yosysPath was set, also record any auto-detected sibling tools in Global Settings.
        if (msg.key === 'yosysPath' && msg.value) {
          const detected = await saveDetectedToolchainPaths(msg.value, { overwrite: false });
          if (detected && Object.keys(detected).length > 0) {
            this.pm.updateSettings(detected);
          }
        }
        this.refresh();
      } else if (msg.type === 'updateLanguageStandard') {
        if (typeof this.pm.setLanguageStandards === 'function' && msg.language && msg.value) {
          const updated = this.pm.setLanguageStandards({ [msg.language]: msg.value });
          if (typeof this.onLanguageStandardsChanged === 'function') {
            this.onLanguageStandardsChanged(updated);
          }
        }
        this.refresh();
      } else if (msg.type === 'verifySetup') {
        const results = await verifyToolchainSetup();
        webviewView.webview.postMessage({ type: 'verifyResults', results });
      } else if (msg.type === 'setupToolchain') {
        await vscode.commands.executeCommand('rtlStudio.setupToolchain');
      } else if (msg.type === 'installPipelinec') {
        await vscode.commands.executeCommand('rtlStudio.installPipelinec');
      } else if (msg.type === 'installXls') {
        await vscode.commands.executeCommand('rtlStudio.installXls');
      } else if (msg.type === 'checkUpdates') {
        await vscode.commands.executeCommand('rtlStudio.checkForUpdates');
      } else if (msg.type === 'openGlobalSettings') {
        await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:2siliconai.rtl-studio');
      } else if (msg.type === 'exportSettings') {
        await vscode.commands.executeCommand('rtlStudio.exportSettings');
      } else if (msg.type === 'loadSettings') {
        await vscode.commands.executeCommand('rtlStudio.loadSettings');
      } else if (msg.type === 'openDocs') {
        const readmeUri = vscode.Uri.joinPath(this.context.extensionUri, 'README.md');
        await vscode.commands.executeCommand('markdown.showPreview', readmeUri);
      } else if (msg.type === 'addSourceFolder') {
        await vscode.commands.executeCommand('rtlStudio.addSourceFolder');
      } else if (msg.type === 'addLibrary') {
        await vscode.commands.executeCommand('rtlStudio.addLibrary');
      }
    });
  }

  _buildHtml(webview) {
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>
  body { font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); padding: 8px 10px 14px; margin: 0; }
  button.primary {
    display: block; width: 100%; padding: 6px 10px; margin-bottom: 6px;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    border: none; border-radius: 3px; cursor: pointer; font-size: 12px; font-weight: 500; text-align: center;
  }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  #verifyBox { margin: 6px 0 8px; padding: 6px 8px; background: var(--vscode-editorWidget-background); border-radius: 3px; display: none; font-size: 11px; }
  .chk { display: flex; justify-content: space-between; padding: 2px 0; gap: 6px; }
  .ok { color: #3fb950; font-weight: 600; }
  .fail { color: #f85149; font-weight: 600; }
  .info { color: #d29922; font-weight: 600; }
  .ver { color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 130px; }
</style>
</head>
<body>
  <button class="primary" id="btnSetupToolchain">Install / Locate Toolchain</button>
  <button class="primary" id="btnInstallPipelinec">Install PipelineC / Pypeline</button>
  <button class="primary" id="btnInstallXls">Install Google XLS (DSLX)</button>
  <button class="primary" id="btnVerify">Verify Setup</button>
  <div id="verifyBox"></div>
  <button class="primary" id="btnCheckUpdates">Check for Updates (GitHub)</button>
  <button class="primary" id="btnGlobalSettings">Open Global Settings Menu</button>
  <button class="primary" id="btnExport">Export Settings</button>
  <button class="primary" id="btnLoad">Load Settings</button>
  <button class="primary" id="btnDocs">Documentation</button>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);

  $('btnSetupToolchain').onclick = () => vscode.postMessage({ type: 'setupToolchain' });
  $('btnInstallPipelinec').onclick = () => vscode.postMessage({ type: 'installPipelinec' });
  $('btnInstallXls').onclick = () => vscode.postMessage({ type: 'installXls' });
  $('btnCheckUpdates').onclick = () => vscode.postMessage({ type: 'checkUpdates' });
  $('btnVerify').onclick = () => {
    $('verifyBox').style.display = 'block';
    $('verifyBox').textContent = 'Checking toolchain…';
    vscode.postMessage({ type: 'verifySetup' });
  };
  $('btnGlobalSettings').onclick = () => vscode.postMessage({ type: 'openGlobalSettings' });
  $('btnExport').onclick = () => vscode.postMessage({ type: 'exportSettings' });
  $('btnLoad').onclick = () => vscode.postMessage({ type: 'loadSettings' });
  $('btnDocs').onclick = () => vscode.postMessage({ type: 'openDocs' });

  window.addEventListener('message', ev => {
    const msg = ev.data;
    if (msg.type === 'verifyResults') {
      const box = $('verifyBox');
      box.style.display = 'block';
      box.innerHTML = msg.results.map(r => {
        const cls = r.status === 'info' ? 'info' : (r.ok ? 'ok' : 'fail');
        const mark = r.status === 'info' ? '•' : (r.ok ? '✓ ' : '✗ ');
        return '<div class="chk"><span class="' + cls + '">' + mark + r.name + '</span><span class="ver" title="' + r.version + '">' + r.version + '</span></div>';
      }).join('');
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}

module.exports = {
  ProjectsTreeProvider,
  FilesLibrariesTreeProvider,
  WatchersTreeProvider,
  TasksTreeProvider,
  TestbenchesTreeProvider,
  TestbenchOutputTreeProvider,
  ConfigurationWebviewProvider,
  GLOBAL_TOOL_KEYS,
  verifyToolchainSetup
};
