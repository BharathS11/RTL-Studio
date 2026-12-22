'use strict';

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { elaborateModule, estimateGateStats, extractModuleName, findInstantiatedDut, isVhdlFile, collectProjectFiles, resolveDesignClosure } = require('./yosysRunner');
const { generateVhdlBlackboxStubs } = require('./vhdlStubGen');
const { ArtifactCache, computeFilesHash } = require('./artifactCache');
const { extractFsm, detectFsmVariables, computeFsmDotLayout } = require('./fsmExtractor');
const { HdlProjectIndex, isHdlFile } = require('./hdlIndex');
const { registerHdlLanguageFeatures } = require('./hdlLanguageFeatures');
const { HdlDiagnosticsManager } = require('./hdlDiagnostics');
const { HdlHierarchyProvider } = require('./hdlHierarchyView');
const { RtlProjectManager } = require('./projectManager');
const { RtlStudioLogger } = require('./logger');
const {
  promptToolchainSetupIfNeeded,
  resolveEffectiveYosysPath,
  runStandaloneToolInstaller
} = require('./toolchainInstaller');
const toolPaths = require('./toolPaths');
const settingsStore = require('./settingsStore');
const {
  TOOL_ARG_KEYS,
  normalizeToolArgs,
  getCompileArgs,
  getSimArgs,
  buildVerilatorCompileArgs,
  hasDumpfileCall,
  buildVerilatorWaveHookCode,
  buildGhdlSimArgs
} = require('./toolArgs');
const {
  VERILOG_STANDARDS,
  SYSTEMVERILOG_STANDARDS,
  VHDL_STANDARDS,
  ghdlStdFlag,
  slangStdArgs,
  detectFileLanguage,
  detectLibraryLanguages,
  getStandardsForLanguage,
  formatSingleStandard
} = require('./languageStandards');
const { checkForUpdates } = require('./autoUpdater');
const { HdlLspManager, ensureLspConfigs } = require('./hdlLspManager');
const { formatWithVerible, lintWithVerible } = require('./veribleTools');
const { McpRouter, McpHttpServer } = require('./mcpServer');
const { WcpClient, buildWaveSignalCandidates } = require('./wcpClient');
const {
  resolvePythonBinary,
  clearStaleXml,
  buildVunitRunArgs,
  parseVunitStdoutLine,
  parseCocotbMakefile,
  buildCocotbMakeArgs,
  parseJunitXml,
  spawnManaged
} = require('./verificationRunners');
const {
  detectPypelinecKind,
  isPypelinecFile,
  resolvePipelinecExecutable,
  buildPipelinecEnv,
  buildPipelinecCompileArgs,
  buildPipelinecSimCommand,
  findGeneratedHdlTop,
  findPipelinecWaveforms
} = require('./pipelinecSupport');
const {
  isDslxFile,
  parseDslxFile,
  resolveXlsToolchain,
  buildXlsInterpreterArgs,
  buildXlsIrConvertArgs,
  buildXlsOptArgs,
  buildXlsCodegenArgs,
  parseVerilogModulePorts,
  generateVerilatorHarnessForXlsVerilog,
  findXlsWaveforms
} = require('./xlsSupport');
const {
  ProjectsTreeProvider,
  FilesLibrariesTreeProvider,
  WatchersTreeProvider,
  TasksTreeProvider,
  TestbenchesTreeProvider,
  TestbenchOutputTreeProvider,
  ConfigurationWebviewProvider
} = require('./sidebarViews');

let currentPanel = null;
let currentGraph = null;
let currentTargetFile = null;
let navHistory = []; // [{ moduleName, targetFile }]
let navIndex = -1;
const graphCache = new Map(); // cacheKey -> graph (cleared on reload)
let artifactCache = null;
let fsmPanel = null;
let fsmSession = null; // { filePath, stateVar, language, rankdir }

function getArtifactCache(context) {
  if (!artifactCache) {
    const cacheDir = context && context.globalStorageUri && context.globalStorageUri.fsPath
      ? path.join(context.globalStorageUri.fsPath, 'artifact-cache')
      : '';
    artifactCache = new ArtifactCache({ cacheDir });
  }
  return artifactCache;
}
let sourceViewColumn = vscode.ViewColumn.One;
let highlightDecoration = null;

function getToolchain() {
  const cfg = vscode.workspace.getConfiguration('rtlStudio');
  const toolchain = toolPaths.resolveToolchain({
    'rtlStudio.yosysPath': cfg.get('yosysPath', ''),
    'rtlStudio.slangPath': cfg.get('slangPath', ''),
    'rtlStudio.ghdlPath': cfg.get('ghdlPath', ''),
    'rtlStudio.dotPath': cfg.get('dotPath', '')
  });
  return { ...toolchain, yosys: resolveEffectiveYosysPath(toolchain.yosys) };
}

function getYosysPath() {
  return getToolchain().yosys;
}

function getActiveProjectVhdlFiles(pm) {
  if (!pm) return [];
  const out = [];
  const seen = new Set();
  const addIfVhdl = (p) => {
    if (!p || !isVhdlFile(p)) return;
    const norm = path.resolve(p);
    if (seen.has(norm) || !fs.existsSync(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  if (typeof pm.getResolvedLibraryFiles === 'function') {
    for (const f of pm.getResolvedLibraryFiles()) addIfVhdl(f && f.absPath);
  }
  if (typeof pm.getProjectSourceFiles === 'function') {
    for (const f of pm.getProjectSourceFiles()) addIfVhdl(f);
  }
  return out;
}

/**
 * Verilog/SystemVerilog files where a module missing from the opened file's own folder
 * may be defined: the active project's sources, or the whole index without a project.
 */
function getModuleSearchFiles(pm) {
  const files = [];
  if (pm && typeof pm.getProjectSourceFiles === 'function') files.push(...pm.getProjectSourceFiles());
  if (pm && typeof pm.getResolvedLibraryFiles === 'function') {
    files.push(...pm.getResolvedLibraryFiles().map(f => f.absPath));
  }
  if (files.length === 0 && activeHdlIndex) files.push(...activeHdlIndex.fileData.keys());
  return files.filter(f => f && !isVhdlFile(f));
}

/**
 * Environment for child tool processes: puts the OSS CAD Suite `bin` and `lib`
 * directories on PATH (plus Qt/GTK plugin locations) so suite binaries resolve
 * their DLLs and plugins, exactly like the suite's bundled environment script.
 */
function getToolEnv(toolchain) {
  return toolPaths.buildToolEnv(toolchain || getToolchain());
}

/**
 * Read extra compilation and simulation arguments for each HDL tool directly
 * from VS Code Global Settings (`rtlStudio.*`). Never fall back to stale
 * `.rtl-studio.json` values when a Global Setting has been cleared or reset.
 */
function getToolArgs() {
  const cfg = vscode.workspace.getConfiguration(settingsStore.SETTINGS_SECTION);
  const merged = {};
  for (const key of TOOL_ARG_KEYS) {
    const configured = readConfiguredValue(cfg, key);
    merged[key] = typeof configured === 'string'
      ? configured
      : (cfg.get(key, '') || '');
  }
  return normalizeToolArgs(merged);
}

/**
 * Mirror the current `rtlStudio.*` configuration into the workspace settings file
 * so the file is always the single source of truth for locations and parameters.
 * Only keys the user actually changed are written for tool paths/booleans, while
 * Global extra tool argument keys are always synced so clearing/resetting them
 * in VS Code Global Settings immediately clears `.rtl-studio.json` as well.
 */
function readConfiguredValue(cfg, key) {
  // Only capture keys the user actually set: `get()` would hand back the declared
  // default and blank out entries the settings file already carries.
  if (typeof cfg.inspect !== 'function') return undefined;
  const info = cfg.inspect(key);
  if (!info) return undefined;
  const value = info.workspaceFolderValue !== undefined
    ? info.workspaceFolderValue
    : info.workspaceValue !== undefined
      ? info.workspaceValue
      : info.globalValue;
  return typeof value === 'string' || typeof value === 'boolean' ? value : undefined;
}

function captureSettingsIntoFile(projectManager) {
  if (!projectManager || typeof projectManager.updateSettings !== 'function') return;
  const cfg = vscode.workspace.getConfiguration(settingsStore.SETTINGS_SECTION);
  const patch = {};
  for (const key of [...settingsStore.TOOL_KEYS, ...settingsStore.PARAM_BOOL_KEYS]) {
    const value = readConfiguredValue(cfg, key);
    if (value !== undefined) patch[key] = value;
  }
  for (const key of settingsStore.TOOL_ARG_KEYS) {
    const value = readConfiguredValue(cfg, key);
    patch[key] = typeof value === 'string' ? value : (cfg.get(key, '') || '');
  }
  if (Object.keys(patch).length > 0) projectManager.updateSettings(patch);
}

/**
 * Migrate any legacy `rtlSchematic.*` values in VS Code User/Workspace settings
 * to `rtlStudio.*` and remove the obsolete `rtlSchematic.*` keys.
 */
async function migrateLegacySettings(logger) {
  const legacyCfg = vscode.workspace.getConfiguration('rtlSchematic');
  const newCfg = vscode.workspace.getConfiguration(settingsStore.SETTINGS_SECTION);
  if (!legacyCfg || typeof legacyCfg.inspect !== 'function' || typeof legacyCfg.update !== 'function') return 0;
  if (!newCfg || typeof newCfg.inspect !== 'function' || typeof newCfg.update !== 'function') return 0;
  const allKeys = [...settingsStore.TOOL_KEYS, ...settingsStore.PARAM_BOOL_KEYS, ...settingsStore.TOOL_ARG_KEYS];
  let migrated = 0;
  for (const key of allKeys) {
    const oldInfo = legacyCfg.inspect(key);
    const newInfo = newCfg.inspect(key);
    if (!oldInfo) continue;
    if (oldInfo.globalValue !== undefined) {
      if (!newInfo || newInfo.globalValue === undefined) {
        await newCfg.update(key, oldInfo.globalValue, vscode.ConfigurationTarget.Global);
      }
      await legacyCfg.update(key, undefined, vscode.ConfigurationTarget.Global);
      migrated++;
    }
    if (oldInfo.workspaceValue !== undefined) {
      if (!newInfo || newInfo.workspaceValue === undefined) {
        await newCfg.update(key, oldInfo.workspaceValue, vscode.ConfigurationTarget.Workspace);
      }
      await legacyCfg.update(key, undefined, vscode.ConfigurationTarget.Workspace);
      migrated++;
    }
  }
  if (migrated > 0 && logger) {
    logger.info(`Migrated ${migrated} legacy rtlSchematic.* setting(s) to rtlStudio.*`);
  }
  return migrated;
}

function ensureDecoration() {
  if (!highlightDecoration) {
    highlightDecoration = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
      border: '1px solid',
      borderColor: new vscode.ThemeColor('editor.findMatchBorder'),
      borderRadius: '2px',
      isWholeLine: false
    });
  }
  return highlightDecoration;
}

/**
 * Find the closing line of a SystemVerilog module instantiation starting at startLine (1-based).
 */
function findInstantiationEndLine(doc, startLine1) {
  const maxScan = Math.min(doc.lineCount - 1, startLine1 - 1 + 120);
  let parenDepth = 0;
  let seenParen = false;
  for (let l = startLine1 - 1; l <= maxScan; l++) {
    const text = doc.lineAt(l).text.replace(/\/\/.*/, '');
    for (const ch of text) {
      if (ch === '(') {
        parenDepth++;
        seenParen = true;
      } else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === ';' && seenParen && parenDepth === 0) {
        return l + 1; // 1-based
      }
    }
  }
  return startLine1;
}

/**
 * Open a source location in the VSCode text editor, highlight it, and bring it into focus.
 */
async function revealSourceLocation(loc, symbolName, isSubmoduleInst) {
  if (!loc || !loc.file || !fs.existsSync(loc.file)) {
    vscode.window.showInformationMessage(
      `No source location recorded for ${symbolName || 'selected element'}.`
    );
    return;
  }

  const uri = vscode.Uri.file(loc.file);
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc, {
    viewColumn: sourceViewColumn,
    preserveFocus: false,
    preview: false
  });

  const startLineIdx = Math.max(0, Math.min(doc.lineCount - 1, (loc.startLine || 1) - 1));
  let endLineIdx = Math.max(startLineIdx, Math.min(doc.lineCount - 1, (loc.endLine || loc.startLine || 1) - 1));
  let startColIdx = Math.max(0, (loc.startCol || 1) - 1);
  let endColIdx = Math.max(startColIdx, (loc.endCol || loc.startCol || 1) - 1);

  if (isSubmoduleInst && endLineIdx === startLineIdx) {
    const instEnd = findInstantiationEndLine(doc, loc.startLine || 1);
    endLineIdx = Math.max(startLineIdx, instEnd - 1);
    startColIdx = 0;
    endColIdx = doc.lineAt(endLineIdx).text.length;
  } else if (startLineIdx === endLineIdx && endColIdx <= startColIdx) {
    const lineText = doc.lineAt(startLineIdx).text;
    const baseSym = symbolName ? symbolName.split('.')[0] : '';
    const idx = baseSym ? lineText.indexOf(baseSym) : -1;
    if (idx >= 0) {
      startColIdx = idx;
      endColIdx = idx + baseSym.length;
    } else {
      const firstNonWs = lineText.search(/\S/);
      startColIdx = firstNonWs >= 0 ? firstNonWs : 0;
      endColIdx = lineText.length;
    }
  }

  const range = new vscode.Range(startLineIdx, startColIdx, endLineIdx, endColIdx);
  editor.selection = new vscode.Selection(range.start, range.start);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
  editor.setDecorations(ensureDecoration(), [range]);
}

/**
 * Resolve a cursor position + word in a source file to the matching block, net, or port in `graph`.
 */
function findElementForCursor(graph, doc, position) {
  if (!graph) return null;
  const absFile = path.resolve(doc.uri.fsPath);
  const line1 = position.line + 1;

  const wordRange = doc.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_$.]*/);
  const fullWord = wordRange ? doc.getText(wordRange) : '';
  const simpleWordRange = doc.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_$]*/);
  const simpleWord = simpleWordRange ? doc.getText(simpleWordRange) : '';

  // 1. Exact block instance name match
  if (simpleWord) {
    const byInst = graph.blocks.find(b => b.name === simpleWord || b.displayName === simpleWord);
    if (byInst) return { kind: 'block', id: byInst.id, label: byInst.displayName };

    const byType = graph.blocks.filter(b => b.type === simpleWord);
    if (byType.length === 1) return { kind: 'block', id: byType[0].id, label: byType[0].displayName };
  }

  // 2. Exact net or alias match (check dotted fullWord first, then simpleWord)
  for (const candidate of [fullWord, simpleWord].filter(Boolean)) {
    const exactNet = graph.nets.find(
      n => n.name === candidate || (n.aliases && n.aliases.includes(candidate))
    );
    if (exactNet) return { kind: 'net', id: exactNet.id, label: exactNet.name };

    const exactPort = graph.topPorts.find(p => p.name === candidate);
    if (exactPort) return { kind: 'port', id: exactPort.id, label: exactPort.name };

    const prefixNet = graph.nets.find(
      n => n.name.startsWith(candidate + '.') || (n.aliases && n.aliases.some(a => a.startsWith(candidate + '.')))
    );
    if (prefixNet) return { kind: 'net', id: prefixNet.id, label: prefixNet.name };

    const prefixPort = graph.topPorts.find(p => p.name.startsWith(candidate + '.'));
    if (prefixPort) return { kind: 'port', id: prefixPort.id, label: prefixPort.name };
  }

  // 3. Exact src range containment on blocks/cells (most specific span wins)
  let bestCell = null;
  let bestSpan = Infinity;
  for (const b of graph.blocks) {
    for (const loc of b.src || []) {
      if (path.resolve(loc.file) !== absFile) continue;
      if (line1 >= loc.startLine && line1 <= loc.endLine) {
        const span = (loc.endLine - loc.startLine) * 10000 + Math.abs((loc.endCol || 1) - (loc.startCol || 1));
        if (span < bestSpan) {
          bestSpan = span;
          bestCell = b;
        }
      }
    }
  }
  if (bestCell) return { kind: 'block', id: bestCell.id, label: bestCell.displayName };

  // 4. Cursor anywhere inside a submodule instantiation block (from startLine to closing `);`)
  for (const b of graph.blocks) {
    if (!b.isSubmodule) continue;
    for (const loc of b.src || []) {
      if (path.resolve(loc.file) !== absFile) continue;
      if (line1 >= loc.startLine) {
        const endLine = findInstantiationEndLine(doc, loc.startLine);
        if (line1 <= endLine) {
          return { kind: 'block', id: b.id, label: b.displayName };
        }
      }
    }
  }

  // 5. Nearest net or block declaration within ±2 lines
  let bestNear = null;
  let bestDist = 3;
  for (const n of graph.nets) {
    for (const loc of n.src || []) {
      if (path.resolve(loc.file) !== absFile) continue;
      const dist = Math.abs(loc.startLine - line1);
      if (dist < bestDist) {
        bestDist = dist;
        bestNear = { kind: 'net', id: n.id, label: n.name };
      }
    }
  }
  for (const b of graph.blocks) {
    for (const loc of b.src || []) {
      if (path.resolve(loc.file) !== absFile) continue;
      const dist = Math.abs(loc.startLine - line1);
      if (dist < bestDist) {
        bestDist = dist;
        bestNear = { kind: 'block', id: b.id, label: b.displayName };
      }
    }
  }

  return bestNear;
}

function getFsmWebviewHtml(context, webview) {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'fsmWebview.js'));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'fsmWebview.css'));
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);

  let cssText = '';
  try {
    cssText = fs.readFileSync(vscode.Uri.joinPath(context.extensionUri, 'media', 'fsmWebview.css').fsPath, 'utf8');
  } catch (_) {
    cssText = '';
  }
  const styleTag = cssText
    ? `<style id="fsmWebviewStyles">${cssText}</style>`
    : `<link rel="stylesheet" href="${styleUri}" />`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data: blob:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${styleTag}
  <title>RTLStudio FSM</title>
</head>
<body>
  <div id="fsmToolbar">
    <span id="fsmTitleBadge">FSM Diagram</span>
    <div id="fsmControls">
      <button id="btnFsmDir" title="Toggle layout direction (Left-to-Right / Top-to-Bottom)">Dir: LR</button>
      <button id="btnFsmHoverLabels" title="Hide transition signal names until hovering over a wire">Hover Labels</button>
      <button id="btnFsmConds" class="active-toggle" title="Show or hide transition conditions">Conditions</button>
      <button id="btnFsmComments" class="active-toggle" title="Show or hide inline code comments on transitions">Comments</button>
      <button id="btnFsmSelfLoops" class="active-toggle" title="Show or hide self-loop transitions">Self-loops</button>
      <button id="btnFsmTable" class="active-toggle" title="Toggle interactive State Transition Table">Table</button>
      <button id="btnFsmFit" title="Fit FSM to view">Fit</button>
      <button id="btnFsmZoomIn" title="Zoom in">+</button>
      <button id="btnFsmZoomOut" title="Zoom out">−</button>
      <button id="btnFsmReload" title="Re-parse FSM from source">Reload</button>
      <button id="btnFsmExport" title="Save FSM diagram as SVG">Export SVG</button>
    </div>
  </div>
  <div id="fsmCanvasWrap">
    <div id="fsmLegend">
      <span class="legend-item"><span class="legend-dot reset"></span>Reset</span>
      <span class="legend-item"><span class="legend-dot dead"></span>Dead-end</span>
      <span class="legend-item"><span class="legend-dot unused"></span>Unused</span>
      <span class="legend-item"><span class="legend-dot prev"></span>Previous</span>
      <span class="legend-item"><span class="legend-dot next"></span>Next</span>
    </div>
    <aside id="fsmTableDrawer" aria-label="State Transition Table">
      <div id="fsmTableResizer" title="Drag to resize State Transition Table"></div>
      <div id="fsmTableHeader">
        <span>State Transition Table</span>
        <button id="btnCloseFsmTable" class="icon-btn" title="Close State Transition Table">✕</button>
      </div>
      <div id="fsmTableFilterWrap">
        <input id="fsmTableFilter" type="text" placeholder="Filter states or signals..." />
      </div>
      <div id="fsmTableWrap">
        <table id="fsmTable">
          <thead>
            <tr>
              <th>From</th>
              <th>To</th>
              <th>Condition</th>
              <th class="num">Line</th>
            </tr>
          </thead>
          <tbody id="fsmTableBody"></tbody>
        </table>
      </div>
    </aside>
    <svg id="fsmSvg" xmlns="http://www.w3.org/2000/svg">
      <g id="fsmViewport"></g>
    </svg>
  </div>
  <div id="fsmInspector">
    <span id="fsmInspectorText">Click a state or transition to inspect. Double-click to jump to HDL source.</span>
    <button id="btnFsmGoToSource" class="hidden">Go to Source</button>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

async function loadAndRenderFsm(context, filePath, text, stateVar, language, rankdir = 'LR', { bypassCache = false } = {}) {
  const tc = getToolchain();
  const cache = getArtifactCache(context);
  const fsmCacheKey = computeFilesHash({
    kind: 'fsmLayout',
    topModule: stateVar || '',
    inlineText: text || '',
    extra: { filePath: path.resolve(filePath), language: language || '', rankdir, dotPath: tc.dot || '' }
  });
  let cached = !bypassCache ? cache.get(fsmCacheKey) : null;
  let fsm = cached && cached.fsm;
  let layout = cached && cached.layout;
  if (!fsm || !layout) {
    fsm = extractFsm({ text, filePath, stateVar, language });
    layout = await computeFsmDotLayout(fsm, {
      yosysPath: tc.yosys,
      dotPath: tc.dot,
      rankdir
    });
    cache.set(fsmCacheKey, { fsm, layout });
  } else if (activeLogger) {
    activeLogger.info(`FSM cache hit for ${fsm.moduleName}.${fsm.stateVar} (${rankdir})`);
  }

  if (!fsmPanel) {
    fsmPanel = vscode.window.createWebviewPanel(
      'rtlStudioFsmViewer',
      `FSM: ${fsm.stateVar}`,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
      }
    );

    fsmPanel.iconPath = {
      light: vscode.Uri.joinPath(context.extensionUri, 'media', 'sidebar-icon-light.svg'),
      dark: vscode.Uri.joinPath(context.extensionUri, 'media', 'sidebar-icon-dark.svg')
    };

    fsmPanel.webview.html = getFsmWebviewHtml(context, fsmPanel.webview);

    fsmPanel.onDidDispose(() => {
      fsmPanel = null;
      fsmSession = null;
    });

    fsmPanel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg) return;
      if (msg.type === 'goToSource' && msg.loc) {
        await revealSourceLocation(msg.loc, msg.label || '', false);
      } else if ((msg.type === 'changeDirection' || msg.type === 'reloadFsm') && fsmSession) {
        const nextDir = msg.rankdir || fsmSession.rankdir || 'LR';
        let freshText = '';
        try {
          const openDoc = vscode.workspace.textDocuments.find(
            d => d.uri.scheme === 'file' && path.resolve(d.uri.fsPath) === path.resolve(fsmSession.filePath)
          );
          freshText = openDoc ? openDoc.getText() : fs.readFileSync(fsmSession.filePath, 'utf8');
        } catch (_) {
          return;
        }
        await loadAndRenderFsm(context, fsmSession.filePath, freshText, fsmSession.stateVar, fsmSession.language, nextDir, { bypassCache: msg.type === 'reloadFsm' });
      } else if (msg.type === 'exportFsmSvg' && fsmSession && msg.svgText) {
        const defaultUri = vscode.Uri.file(
          path.join(path.dirname(fsmSession.filePath), `${fsmSession.stateVar}_fsm.svg`)
        );
        const saveUri = await vscode.window.showSaveDialog({
          defaultUri,
          filters: { 'SVG Image': ['svg'] }
        });
        if (saveUri) {
          fs.writeFileSync(saveUri.fsPath, msg.svgText, 'utf8');
          vscode.window.showInformationMessage(`Saved FSM diagram to ${saveUri.fsPath}`);
        }
      }
    });
  } else {
    fsmPanel.reveal(fsmPanel.viewColumn || vscode.ViewColumn.Beside, true);
  }

  fsmSession = {
    filePath,
    stateVar: fsm.stateVar,
    language: fsm.language,
    rankdir
  };

  fsmPanel.title = `FSM: ${fsm.moduleName}.${fsm.stateVar}`;
  fsmPanel.webview.postMessage({
    type: 'renderFsm',
    fsm,
    layout,
    rankdir
  });

  if (activeLogger) {
    activeLogger.info(`Rendered FSM diagram for ${fsm.moduleName}.${fsm.stateVar} (${fsm.states.length} states, ${fsm.transitions.length} transitions)`);
  }
  return fsm;
}

function getWebviewHtml(context, webview) {
  const routerUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'archRouter.js'));
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'webview.js'));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'webview.css'));
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);

  // Inline the stylesheet so the SVG export can embed it (and so the viewer needs
  // one less webview resource round-trip).
  let cssText = '';
  try {
    cssText = fs.readFileSync(vscode.Uri.joinPath(context.extensionUri, 'media', 'webview.css').fsPath, 'utf8');
  } catch (err) {
    cssText = '';
  }
  const styleTag = cssText
    ? `<style id="webviewStyles">${cssText}</style>`
    : `<link rel="stylesheet" href="${styleUri}" />`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data: blob:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${styleTag}
  <title>RTLStudio</title>
</head>
<body>
  <div id="toolbar">
    <div id="navLeft">
      <div id="navButtons">
        <button id="btnBack" class="nav-btn" title="Back (Mouse Back / Alt+←)" disabled>←</button>
        <button id="btnForward" class="nav-btn" title="Forward (Mouse Forward / Alt+→)" disabled>→</button>
      </div>
      <div id="breadcrumbs"></div>
    </div>
    <div id="controls">
      <input id="searchBox" type="text" placeholder="Search blocks, nets, ports..." />
      <button id="btnArch" title="Block level only: submodules and how they connect, without gates">Architecture</button>
      <button id="btnLogic" class="hidden" title="Show or hide the registers and logic written in this module itself">Show logic</button>
      <button id="btnStats" title="Show Yosys / GHDL cell and gate count statistics">Stats</button>
      <button id="btnClkRst" title="Toggle clock/reset nets">Hide clk/rst</button>
      <button id="btnFit" title="Fit diagram to view">Fit</button>
      <button id="btnZoomIn" title="Zoom in">+</button>
      <button id="btnZoomOut" title="Zoom out">−</button>
      <button id="btnReload" title="Re-elaborate with Yosys read_slang">Reload</button>
      <button id="btnExport" title="Save SVG">Export SVG</button>
    </div>
  </div>
  <div id="blackboxBar" class="hidden"></div>
  <div id="canvasWrap">
    <div id="loadingOverlay" class="hidden">Elaborating RTL with Yosys read_slang…</div>
    <aside id="statsDrawer" class="hidden" aria-label="Design Statistics">
      <div id="statsHeader">
        <span id="statsTitle">Statistics</span>
        <button id="btnCloseStats" class="icon-btn" title="Close Statistics">✕</button>
      </div>
      <div id="statsBody"></div>
    </aside>
    <svg id="schematicSvg" xmlns="http://www.w3.org/2000/svg">
      <g id="viewport"></g>
    </svg>
  </div>
  <div id="inspector">
    <span id="inspectorText">Click any block, port, or net to jump to its source code. Double-click a submodule to dive in.</span>
    <button id="btnGoToDef" class="hidden">Open Submodule Definition</button>
  </div>
  <script nonce="${nonce}" src="${routerUri}"></script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

function isEmptySchematicGraph(g) {
  return Boolean(
    g && Array.isArray(g.topPorts) && g.topPorts.length === 0 &&
    Array.isArray(g.blocks) && g.blocks.length === 0 &&
    Array.isArray(g.nets) && g.nets.length === 0
  );
}

function computeSchematicCacheKey({ targetFile, modName, standards, toolArgs, toolchain, extraVhdlFiles = [], searchFiles = [] }) {
  const projFiles = collectProjectFiles(targetFile).files;
  if (!isVhdlFile(targetFile)) {
    projFiles.push(...resolveDesignClosure({ targetFile, topModule: modName, files: projFiles, searchFiles }).extraFiles);
  }
  return computeFilesHash({
    kind: 'schematicGraph',
    topModule: modName,
    files: [...projFiles, ...extraVhdlFiles],
    extra: {
      schemaVersion: 13,
      targetFile: path.resolve(targetFile),
      standards,
      toolArgs,
      yosysPath: toolchain.yosys,
      dotPath: toolchain.dot
    }
  });
}

async function loadAndRenderModule(context, targetFile, topModule, mode = 'push') {
  if (!currentPanel) {
    currentPanel = vscode.window.createWebviewPanel(
      'rtlSchematicViewer',
      'RTLStudio',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
      }
    );

    currentPanel.iconPath = {
      light: vscode.Uri.joinPath(context.extensionUri, 'media', 'sidebar-icon-light.svg'),
      dark: vscode.Uri.joinPath(context.extensionUri, 'media', 'sidebar-icon-dark.svg')
    };

    currentPanel.webview.html = getWebviewHtml(context, currentPanel.webview);

    currentPanel.onDidDispose(() => {
      currentPanel = null;
      currentGraph = null;
      navHistory = [];
      navIndex = -1;
      graphCache.clear();
    });

    currentPanel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg) return;

      if (msg.type === 'openDut' && msg.file && msg.moduleName) {
        try {
          await loadAndRenderModule(context, msg.file, msg.moduleName, 'reset');
        } catch (err) {
          vscode.window.showErrorMessage(err.message);
        }
        return;
      }

      if (msg.type === 'goBack') {
        if (navIndex > 0) {
          navIndex -= 1;
          const entry = navHistory[navIndex];
          await loadAndRenderModule(context, entry.targetFile, entry.moduleName, 'navigate');
        }
        return;
      }

      if (msg.type === 'goForward') {
        if (navIndex < navHistory.length - 1) {
          navIndex += 1;
          const entry = navHistory[navIndex];
          await loadAndRenderModule(context, entry.targetFile, entry.moduleName, 'navigate');
        }
        return;
      }

      if (msg.type === 'navigateBreadcrumb') {
        const idx = msg.index;
        if (idx >= 0 && idx < navHistory.length && idx !== navIndex) {
          navIndex = idx;
          const entry = navHistory[navIndex];
          await loadAndRenderModule(context, entry.targetFile, entry.moduleName, 'navigate');
        }
        return;
      }

      if (!currentGraph) return;

      // Merged blocks and connections exist only in the architecture views.
      const findIn = (list, id) => [currentGraph, currentGraph && currentGraph.architecture, currentGraph && currentGraph.architectureWithLogic]
        .filter(Boolean).flatMap(g => g[list]).find(x => x.id === id);
      if (msg.type === 'selectBlock') {
        const block = findIn('blocks', msg.id);
        if (!block) return;
        const loc = (block.src && block.src[0]) || block.defSrc || currentGraph.moduleSrc;
        await revealSourceLocation(loc, block.displayName, block.isSubmodule);
      } else if (msg.type === 'openBlockDefinition') {
        const block = currentGraph.blocks.find(b => b.id === msg.id);
        if (!block) return;
        const loc = block.defSrc || (block.src && block.src[0]);
        await revealSourceLocation(loc, block.type, false);
      } else if (msg.type === 'selectNet') {
        const net = findIn('nets', msg.id);
        if (!net) return;
        let loc = net.src && net.src[0];
        if (!loc && net.driver) {
          if (net.driver.isTopPort) {
            const p = findIn('topPorts', net.driver.nodeId);
            loc = p && p.src && p.src[0];
          } else {
            const b = findIn('blocks', net.driver.nodeId);
            loc = b && b.src && b.src[0];
          }
        }
        await revealSourceLocation(loc || currentGraph.moduleSrc, net.name, false);
      } else if (msg.type === 'selectPort') {
        const port = findIn('topPorts', msg.id);
        if (!port) return;
        const loc = (port.src && port.src[0]) || currentGraph.moduleSrc;
        await revealSourceLocation(loc, port.name, false);
      } else if (msg.type === 'diveSubmodule') {
        const block = currentGraph.blocks.find(b => b.id === msg.id);
        if (!block || !block.isSubmodule) return;
        if (block.isBlackbox && block.blackboxReason !== 'excluded') {
          vscode.window.showInformationMessage(
            `'${block.type}' is a black box: ${block.blackboxReason === 'vendor'
              ? 'it is an FPGA primitive.'
              : block.blackboxReason === 'stub'
                ? 'the project only contains an empty stub for it.'
                : 'no source for it was found. Add its folder under RTL Source Folders to see inside.'}`
          );
          return;
        }
        const subFile = (block.defSrc && block.defSrc.file) || currentTargetFile;
        // GHDL names elaborated submodule modules `<entity>_B<arch>`, which is not a
        // valid elaboration target; use the entity declared in the submodule file.
        const subTop = isVhdlFile(subFile) ? (extractModuleName(subFile) || block.type) : block.type;
        await loadAndRenderModule(context, subFile, subTop, 'push');
      } else if (msg.type === 'reload') {
        if (currentTargetFile && currentGraph) {
          graphCache.clear();
          await loadAndRenderModule(context, currentTargetFile, currentGraph.moduleName, 'reload');
        }
      } else if (msg.type === 'exportSvg') {
        const defaultUri = vscode.Uri.file(
          path.join(currentGraph.projectRoot, `${currentGraph.moduleName}_schematic.svg`)
        );
        const saveUri = await vscode.window.showSaveDialog({
          defaultUri,
          filters: { 'SVG Image': ['svg'] }
        });
        if (saveUri && msg.svgText) {
          fs.writeFileSync(saveUri.fsPath, msg.svgText, 'utf8');
          vscode.window.showInformationMessage(`Saved schematic to ${saveUri.fsPath}`);
        }
      } else if (msg.type === 'estimateGateStats') {
        if (!currentTargetFile || !currentGraph) return;
        const reqMod = currentGraph.moduleName;
        if (currentGraph.gateStats) {
          currentPanel.webview.postMessage({
            type: 'gateStatsResult',
            moduleName: reqMod,
            stats: currentGraph.gateStats
          });
          return;
        }
        try {
          const standards = activeProjectManager
            ? activeProjectManager.getEffectiveLanguageStandardsForFile(currentTargetFile)
            : undefined;
          const toolArgs = getToolArgs(activeProjectManager);
          const yosysPath = getYosysPath();
          const projFiles = collectProjectFiles(currentTargetFile).files;
          const searchFiles = getModuleSearchFiles(activeProjectManager);
          if (!isVhdlFile(currentTargetFile)) {
            projFiles.push(...resolveDesignClosure({
              targetFile: currentTargetFile, topModule: reqMod, files: projFiles, searchFiles
            }).extraFiles);
          }
          const extraVhdlFiles = !isVhdlFile(currentTargetFile)
            ? getActiveProjectVhdlFiles(activeProjectManager)
            : [];
          const cache = getArtifactCache(context);
          const gateCacheKey = computeFilesHash({
            kind: 'gateStats',
            topModule: reqMod,
            files: [...projFiles, ...extraVhdlFiles],
            extra: { targetFile: path.resolve(currentTargetFile), standards, toolArgs, yosysPath }
          });
          let gateStats = cache.get(gateCacheKey);
          if (!gateStats) {
            gateStats = await estimateGateStats({
              yosysPath,
              targetFile: currentTargetFile,
              topModule: reqMod,
              logger: activeLogger,
              languageStandards: standards,
              toolArgs,
              extraVhdlFiles,
              searchFiles,
              slangPath: getToolchain().slang
            });
            cache.set(gateCacheKey, gateStats);
          } else if (activeLogger) {
            activeLogger.info(`Gate stats cache hit for ${reqMod}`);
          }
          if (currentGraph && currentGraph.moduleName === reqMod) {
            currentGraph.gateStats = gateStats;
          }
          if (currentPanel) {
            currentPanel.webview.postMessage({
              type: 'gateStatsResult',
              moduleName: reqMod,
              stats: gateStats
            });
          }
        } catch (err) {
          if (currentPanel) {
            currentPanel.webview.postMessage({
              type: 'gateStatsError',
              moduleName: reqMod,
              message: err && err.message ? err.message : 'Gate-level synthesis failed.'
            });
          }
        }
      }
    });
  }

  const modName = topModule || extractModuleName(targetFile);
  currentPanel.title = `RTL: ${modName}`;

  const standards = activeProjectManager ? activeProjectManager.getEffectiveLanguageStandardsForFile(targetFile) : undefined;
  const toolArgs = getToolArgs(activeProjectManager);
  const toolchain = getToolchain();
  const extraVhdlFiles = !isVhdlFile(targetFile)
    ? getActiveProjectVhdlFiles(activeProjectManager)
    : [];
  const searchFiles = getModuleSearchFiles(activeProjectManager);
  const cache = getArtifactCache(context);
  const graphCacheKey = computeSchematicCacheKey({
    targetFile,
    modName,
    standards,
    toolArgs,
    toolchain,
    extraVhdlFiles,
    searchFiles
  });

  let cachedGraph = mode !== 'reload' ? (graphCache.get(graphCacheKey) || cache.get(graphCacheKey)) : null;
  if (isEmptySchematicGraph(cachedGraph)) cachedGraph = null;
  let graph = cachedGraph;
  if (graph && !graphCache.has(graphCacheKey)) {
    graphCache.set(graphCacheKey, graph);
    if (activeLogger) activeLogger.info(`Schematic disk cache hit for ${modName}`);
  }
  if (!graph) {
    const frontend = isVhdlFile(targetFile) ? 'Yosys + GHDL' : 'Yosys read_slang';
    currentPanel.webview.postMessage({ type: 'loading', message: `Elaborating ${modName} with ${frontend}…` });
    try {
      graph = await elaborateModule({
        yosysPath: toolchain.yosys,
        targetFile,
        topModule: modName,
        logger: activeLogger,
        toolchain,
        languageStandards: standards,
        toolArgs,
        extraVhdlFiles,
        searchFiles
      });
      if (!isEmptySchematicGraph(graph)) {
        graphCache.set(graphCacheKey, graph);
        cache.set(graphCacheKey, graph);
      }
    } catch (err) {
      const dut = findInstantiatedDut(targetFile, extraVhdlFiles);
      currentPanel.webview.postMessage({
        type: 'error',
        moduleName: modName,
        message: err.message,
        dut
      });
      throw err;
    }
  }

  currentGraph = graph;
  currentTargetFile = targetFile;

  if (mode === 'reset') {
    navHistory = [{ moduleName: graph.moduleName, targetFile }];
    navIndex = 0;
  } else if (mode === 'push') {
    navHistory = navHistory.slice(0, navIndex + 1);
    navHistory.push({ moduleName: graph.moduleName, targetFile });
    navIndex = navHistory.length - 1;
  } else if (navHistory.length === 0) {
    navHistory = [{ moduleName: graph.moduleName, targetFile }];
    navIndex = 0;
  }

  currentPanel.webview.postMessage({
    type: 'renderGraph',
    graph,
    breadcrumbs: navHistory.slice(0, navIndex + 1).map(h => h.moduleName),
    canGoBack: navIndex > 0,
    canGoForward: navIndex < navHistory.length - 1,
    hideClkRst: Boolean(vscode.workspace.getConfiguration('rtlStudio').get('hideClkRstByDefault', false))
  });

  return graph;
}

let statusBarItem = null;
let statusBusyCount = 0;

function setStatusBusy(text) {
  statusBusyCount++;
  if (statusBarItem) {
    statusBarItem.text = `$(sync~spin) RTL Studio: ${text}`;
    statusBarItem.tooltip = text;
    statusBarItem.show();
  }
}

function setStatusReady(hdlIndex) {
  statusBusyCount = Math.max(0, statusBusyCount - 1);
  if (statusBarItem && statusBusyCount === 0) {
    const fileCnt = hdlIndex ? hdlIndex.fileData.size : 0;
    const symCnt = hdlIndex ? hdlIndex.getAllSymbols().length : 0;
    statusBarItem.text = `$(circuit-board) RTL Studio: Ready (${fileCnt} files · ${symCnt} symbols)`;
    statusBarItem.tooltip = 'RTL Studio is indexed and ready. Click to re-index HDL workspace.';
    statusBarItem.show();
  }
}

let activeLogger = null;
let activeProjectManager = null;
let activeHdlIndex = null;
let activeLspManager = null;
let activeMcpServer = null;
let activeWcpClient = null;

function activate(context) {
  const hdlIndex = new HdlProjectIndex();
  activeHdlIndex = hdlIndex;
  const primaryRoot = (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0])
    ? vscode.workspace.workspaceFolders[0].uri.fsPath
    : '';
  const projectManager = new RtlProjectManager(primaryRoot);
  activeProjectManager = projectManager;
  projectManager.initialize();
  captureSettingsIntoFile(projectManager);

  const outputChannel = typeof vscode.window.createOutputChannel === 'function'
    ? vscode.window.createOutputChannel('RTL Studio')
    : { appendLine: () => {}, clear: () => {}, show: () => {}, dispose: () => {} };
  const logger = new RtlStudioLogger(outputChannel);
  activeLogger = logger;
  logger.info(`RTL Studio activated (workspace: ${primaryRoot || 'none'})`);
  const activeProj = projectManager.getActiveProject();
  if (activeProj) {
    logger.info(`Active project: ${activeProj.name} (${activeProj.libraries.length} libraries, ${(activeProj.sourceFolders || []).length} source folders)`);
  }

  // 1. Create bottom status bar progress indicator immediately
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'rtlStudio.openSidebar';
  statusBarItem.text = '$(sync~spin) RTL Studio: Indexing HDL workspace…';
  statusBarItem.tooltip = 'RTL Studio — click to open Project & Extension Settings sidebar.';
  statusBarItem.show();

  // 2. Register ALL commands, menus, providers, and views IMMEDIATELY (0 ms blocking!)
  registerHdlLanguageFeatures(context, hdlIndex, { getLspManager: () => activeLspManager });

  const projectsProvider = new ProjectsTreeProvider(projectManager);
  const filesProvider = new FilesLibrariesTreeProvider(projectManager);
  const hierarchyProvider = new HdlHierarchyProvider(hdlIndex, projectManager);
  projectManager.onDidChange(() => hierarchyProvider.refresh());
  const watchersProvider = new WatchersTreeProvider(projectManager);
  const tasksProvider = new TasksTreeProvider();
  const testbenchesProvider = new TestbenchesTreeProvider(projectManager, hdlIndex);
  const tbOutputProvider = new TestbenchOutputTreeProvider(projectManager);
  const diagManager = new HdlDiagnosticsManager(getYosysPath, {
    getLanguageStandards: (filePath) => projectManager.getEffectiveLanguageStandardsForFile(filePath),
    getToolArgs: () => getToolArgs(projectManager),
    getProjectVhdlFiles: () => getActiveProjectVhdlFiles(projectManager),
    onStart: (msg) => setStatusBusy(msg),
    onEnd: () => setStatusReady(hdlIndex),
    logger
  });

  const onLanguageStandardsChanged = (updated) => {
    graphCache.clear();
    diagManager.invalidateCache();
    logger.info(`Updated project language standards: Verilog=${updated.verilog}, SystemVerilog=${updated.systemVerilog}, VHDL=${updated.vhdl}`);
    if (vscode.window.activeTextEditor) {
      diagManager.scheduleLint(vscode.window.activeTextEditor.document, 100, { force: true });
    }
  };

  const configProvider = new ConfigurationWebviewProvider(context, projectManager, getYosysPath, { onLanguageStandardsChanged });

  const projectsView = vscode.window.createTreeView('rtlStudio.projectsView', { treeDataProvider: projectsProvider });
  const filesView = vscode.window.createTreeView('rtlStudio.filesView', { treeDataProvider: filesProvider, showCollapseAll: true });
  const treeView = vscode.window.createTreeView('rtlSchematic.hierarchyView', {
    treeDataProvider: hierarchyProvider,
    showCollapseAll: true
  });
  const watchersView = vscode.window.createTreeView('rtlStudio.watchersView', { treeDataProvider: watchersProvider });
  const tasksView = vscode.window.createTreeView('rtlStudio.tasksView', { treeDataProvider: tasksProvider });
  const testbenchesView = vscode.window.createTreeView('rtlStudio.testbenchesView', { treeDataProvider: testbenchesProvider });
  const tbOutputView = vscode.window.createTreeView('rtlStudio.tbOutputView', { treeDataProvider: tbOutputProvider });
  const configViewReg = typeof vscode.window.registerWebviewViewProvider === 'function'
    ? vscode.window.registerWebviewViewProvider('rtlStudio.configurationView', configProvider)
    : { dispose: () => {} };

  const onOpenSub = vscode.workspace.onDidOpenTextDocument((doc) => {
    if (doc.uri.scheme === 'file') {
      const txt = doc.getText();
      if (isHdlFile(doc.uri.fsPath, txt)) {
        hdlIndex.indexFileText(doc.uri.fsPath, txt);
        hierarchyProvider.refresh();
        if (activeLspManager) {
          if (!activeLspManager.notifyOpen(doc)) {
            ensureExternalLspForDoc(doc).catch(() => {});
          }
        }
        if (!isPypelinecFile(doc.uri.fsPath, txt) && !isDslxFile(doc.uri.fsPath)) {
          diagManager.scheduleLint(doc, 400, { isOpenEvent: true });
        }
      }
    }
  });
  // Capture every user settings change into the settings file (single source of truth).
  if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
    const configSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e && e.affectsConfiguration && !e.affectsConfiguration(settingsStore.SETTINGS_SECTION)) return;
      graphCache.clear();
      diagManager.invalidateCache();
      captureSettingsIntoFile(projectManager);
      configProvider.refresh();
    });
    context.subscriptions.push(configSub);
  }

  // Debounce live keystroke re-indexing per file (180ms) to avoid re-parsing on every character.
  const changeIndexTimers = new Map();
  context.subscriptions.push({
    dispose: () => {
      for (const t of changeIndexTimers.values()) clearTimeout(t);
      changeIndexTimers.clear();
    }
  });

  const onChangeSub = vscode.workspace.onDidChangeTextDocument((e) => {
    const doc = e.document;
    if (!e.contentChanges || e.contentChanges.length === 0) return;
    if (doc.uri.scheme === 'file') {
      const txt = doc.getText();
      if (isHdlFile(doc.uri.fsPath, txt)) {
        if (activeLspManager) activeLspManager.notifyChange(e);
        const key = path.resolve(doc.uri.fsPath);
        if (changeIndexTimers.has(key)) clearTimeout(changeIndexTimers.get(key));
        const timer = setTimeout(() => {
          changeIndexTimers.delete(key);
          hdlIndex.indexFileText(doc.uri.fsPath, doc.getText());
        }, 180);
        changeIndexTimers.set(key, timer);
        if (!isPypelinecFile(doc.uri.fsPath, txt) && !isDslxFile(doc.uri.fsPath)) {
          diagManager.scheduleLint(doc, 450, { isChangeEvent: true });
        }
      }
    }
  });
  const onSaveSub = vscode.workspace.onDidSaveTextDocument((doc) => {
    if (doc.uri.scheme === 'file') {
      const txt = doc.getText();
      if (isHdlFile(doc.uri.fsPath, txt)) {
        if (activeLspManager) activeLspManager.notifySave(doc);
        const key = path.resolve(doc.uri.fsPath);
        if (changeIndexTimers.has(key)) {
          clearTimeout(changeIndexTimers.get(key));
          changeIndexTimers.delete(key);
        }
        hdlIndex.indexFileText(doc.uri.fsPath, txt);
        hierarchyProvider.refresh();
        if (!isPypelinecFile(doc.uri.fsPath, txt) && !isDslxFile(doc.uri.fsPath)) {
          diagManager.scheduleLint(doc, 250);
        }
        if (fsmPanel && fsmSession && path.resolve(doc.uri.fsPath) === path.resolve(fsmSession.filePath)) {
          loadAndRenderFsm(context, fsmSession.filePath, txt, fsmSession.stateVar, fsmSession.language, fsmSession.rankdir)
            .catch(() => {});
        }
      }
    }
  });
  const onCloseSub = typeof vscode.workspace.onDidCloseTextDocument === 'function'
    ? vscode.workspace.onDidCloseTextDocument((doc) => {
        if (doc && doc.uri && doc.uri.scheme === 'file' && activeLspManager) {
          activeLspManager.notifyClose(doc);
        }
      })
    : { dispose: () => {} };
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.{sv,svh,sva,svp,v,vh,vl,vhd,vhdl,vho,vht,pc,pch,pipelinec,pyp,pypeline,c,h,py,x}');
  watcher.onDidCreate((uri) => { hdlIndex.indexFileFromDisk(uri.fsPath); hierarchyProvider.refresh(); });
  watcher.onDidDelete((uri) => { hdlIndex.removeFile(uri.fsPath); hierarchyProvider.refresh(); });

  const runBackgroundIndex = async () => {
    setStatusBusy('Indexing HDL workspace…');
    try {
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.uri.scheme === 'file') {
          const txt = doc.getText();
          if (isHdlFile(doc.uri.fsPath, txt)) {
            hdlIndex.indexFileText(doc.uri.fsPath, txt);
          }
        }
      }
      for (const folder of vscode.workspace.workspaceFolders || []) {
        await hdlIndex.scanDirectoryAsync(folder.uri.fsPath, (done, total) => {
          if (statusBarItem && total > 0) {
            statusBarItem.text = `$(sync~spin) RTL Studio: Indexing HDL (${done}/${total})…`;
          }
        });
      }
      for (const sf of projectManager.getResolvedSourceFolders()) {
        if (sf.absPath && fs.existsSync(sf.absPath)) {
          await hdlIndex.scanDirectoryAsync(sf.absPath);
        }
      }
      for (const lf of projectManager.getResolvedLibraryFiles()) {
        if (lf.absPath && fs.existsSync(lf.absPath)) {
          hdlIndex.indexFileFromDisk(lf.absPath);
        }
      }
      hierarchyProvider.refresh();
      testbenchesProvider.refresh();
      tbOutputProvider.refresh();
      logger.info(`Indexed ${hdlIndex.fileData.size} HDL files (${hdlIndex.getAllSymbols().length} symbols)`);
    } finally {
      setStatusReady(hdlIndex);
    }
  };

  const rebuildSchematicCache = async () => {
    const cache = getArtifactCache(context);
    graphCache.clear();
    cache.clear();
    diagManager.invalidateCache();
    logger.info('Cleared in-memory and disk schematic caches.');

    const units = typeof hierarchyProvider.getSearchableUnits === 'function'
      ? hierarchyProvider.getSearchableUnits()
      : [];
    const selectedTop = typeof hierarchyProvider.getTopModule === 'function'
      ? hierarchyProvider.getTopModule()
      : '';
    let targets = [];
    if (selectedTop) {
      const match = units.find(u => u.name && u.name.toLowerCase() === selectedTop.toLowerCase() && u.file);
      if (match) targets.push({ moduleName: match.name, file: match.file });
    }
    if (targets.length === 0) {
      const roots = units.filter(u => u.isRoot && u.file);
      targets = roots.map(u => ({ moduleName: u.name, file: u.file }));
    }
    if (currentPanel && currentTargetFile && currentGraph) {
      const openMod = currentGraph.moduleName;
      if (!targets.some(t => t.moduleName === openMod && path.resolve(t.file) === path.resolve(currentTargetFile))) {
        targets.unshift({ moduleName: openMod, file: currentTargetFile });
      }
    }

    if (targets.length === 0) return;

    setStatusBusy(`Rebuilding schematic cache (0/${targets.length})…`);
    let built = 0;
    try {
      const toolchain = getToolchain();
      const toolArgs = getToolArgs(projectManager);
      const extraVhdlFiles = getActiveProjectVhdlFiles(projectManager);
      for (let i = 0; i < targets.length; i++) {
        const { moduleName, file } = targets[i];
        if (!file || !fs.existsSync(file)) continue;
        if (statusBarItem) {
          statusBarItem.text = `$(sync~spin) RTL Studio: Rebuilding schematic cache (${i + 1}/${targets.length})…`;
        }
        try {
          const standards = projectManager.getEffectiveLanguageStandardsForFile(file);
          const vhFiles = !isVhdlFile(file) ? extraVhdlFiles : [];
          const searchFiles = getModuleSearchFiles(projectManager);
          const key = computeSchematicCacheKey({
            targetFile: file,
            modName: moduleName,
            standards,
            toolArgs,
            toolchain,
            extraVhdlFiles: vhFiles,
            searchFiles
          });
          const g = await elaborateModule({
            yosysPath: toolchain.yosys,
            targetFile: file,
            topModule: moduleName,
            logger,
            toolchain,
            languageStandards: standards,
            toolArgs,
            extraVhdlFiles: vhFiles,
            searchFiles
          });
          if (!isEmptySchematicGraph(g)) {
            graphCache.set(key, g);
            cache.set(key, g);
            built++;
          }
        } catch (err) {
          logger.warn(`Schematic cache rebuild skipped ${moduleName}: ${err && err.message ? err.message.split('\n')[0] : err}`);
        }
      }
      if (currentPanel && currentTargetFile && currentGraph) {
        try {
          await loadAndRenderModule(context, currentTargetFile, currentGraph.moduleName, 'navigate');
        } catch (_) {}
      }
      logger.info(`Rebuilt schematic cache for ${built}/${targets.length} top-level module(s).`);
    } finally {
      setStatusReady(hdlIndex);
    }
  };

  const refreshHierCmd = vscode.commands.registerCommand('rtlSchematic.refreshHierarchy', async () => {
    await runBackgroundIndex();
    await rebuildSchematicCache();
  });

  const setHierTopCmd = vscode.commands.registerCommand('rtlSchematic.setHierarchyTop', (node) => {
    if (!node || !node.moduleType) return;
    const currentTop = hierarchyProvider.getTopModule();
    if (currentTop && currentTop.toLowerCase() === node.moduleType.toLowerCase()) {
      hierarchyProvider.clearTopModule();
      logger.info('Cleared project top-level selection; showing all top-level modules/entities.');
      vscode.window.showInformationMessage('Cleared project top-level selection (showing all top levels).');
    } else {
      hierarchyProvider.setTopModule(node.moduleType, node.file || '');
      logger.info(`Selected project top-level: ${node.moduleType} (${node.file || ''})`);
      vscode.window.showInformationMessage(`Selected '${node.moduleType}' as project top level.`);
    }
  });

  const clearHierTopCmd = vscode.commands.registerCommand('rtlSchematic.clearHierarchyTop', () => {
    hierarchyProvider.clearTopModule();
    logger.info('Showing all top-level modules/entities in Hierarchy view.');
  });

  const searchHierCmd = vscode.commands.registerCommand('rtlSchematic.searchHierarchy', async () => {
    const units = hierarchyProvider.getSearchableUnits();
    if (units.length === 0) {
      vscode.window.showInformationMessage('No HDL modules or entities indexed yet.');
      return;
    }
    const currentTop = hierarchyProvider.getTopModule();
    const items = [];
    if (currentTop || hierarchyProvider.getSearchQuery()) {
      items.push({
        label: '$(list-tree) Show All Top Levels',
        description: currentTop ? `Clear selected top (${currentTop})` : 'Clear search filter',
        action: 'clear'
      });
    }
    // Sort natural top-level roots first, then remaining units alphabetically
    units.sort((a, b) => (a.isRoot === b.isRoot ? a.name.localeCompare(b.name) : (a.isRoot ? -1 : 1)));
    for (const u of units) {
      const isTop = currentTop && currentTop.toLowerCase() === u.name.toLowerCase();
      items.push({
        label: `${isTop ? '$(pass-filled) ' : '$(symbol-module) '}${u.name}`,
        description: `${u.kind}${u.isRoot ? ' · top-level' : ''}${isTop ? ' · selected' : ''}`,
        detail: u.file ? vscode.workspace.asRelativePath(u.file) : '',
        unit: u
      });
    }
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Search top-level module or entity name to select for the project…',
      matchOnDescription: true,
      matchOnDetail: true
    });
    if (!picked) return;
    if (picked.action === 'clear') {
      hierarchyProvider.clearTopModule();
      return;
    }
    if (picked.unit) {
      hierarchyProvider.setTopModule(picked.unit.name, picked.unit.file);
      logger.info(`Selected project top-level via search: ${picked.unit.name}`);
      if (picked.unit.file && fs.existsSync(picked.unit.file)) {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(picked.unit.file), {
          selection: new vscode.Range(picked.unit.line || 0, 0, picked.unit.line || 0, 0)
        });
      }
    }
  });

  const openHierSchematicCmd = vscode.commands.registerCommand('rtlSchematic.openHierarchyItemSchematic', async (node) => {
    if (!node || !node.file) return;
    if (isDslxFile(node.file)) {
      await openDslxGeneratedSchematic(node.file, node.moduleType);
      return;
    }
    if (isPypelinecFile(node.file)) {
      await openPipelinecGeneratedSchematic(node.file, node.moduleType);
      return;
    }
    setStatusBusy(`Elaborating ${node.moduleType}…`);
    try {
      await loadAndRenderModule(context, node.file, node.moduleType, 'reset');
    } catch (err) {
      vscode.window.showErrorMessage(err.message);
    } finally {
      setStatusReady(hdlIndex);
    }
  });

  const openCmd = vscode.commands.registerCommand('rtlSchematic.openDiagram', async (uri) => {
    const editor = vscode.window.activeTextEditor;
    const targetFile = (uri && uri.fsPath) || (editor && editor.document.uri.fsPath);
    if (!targetFile) {
      vscode.window.showWarningMessage('Open a SystemVerilog/Verilog/VHDL/PipelineC/Pypeline/DSLX file first.');
      return;
    }
    if (editor && editor.viewColumn) {
      sourceViewColumn = editor.viewColumn;
    }
    if (isDslxFile(targetFile)) {
      await openDslxGeneratedSchematic(targetFile, null);
      return;
    }
    if (isPypelinecFile(targetFile)) {
      await openPipelinecGeneratedSchematic(targetFile, null);
      return;
    }
    setStatusBusy(`Elaborating ${path.basename(targetFile)}…`);
    try {
      await loadAndRenderModule(context, targetFile, null, 'reset');
    } catch (err) {
      vscode.window.showErrorMessage(err.message);
    } finally {
      setStatusReady(hdlIndex);
    }
  });

  const viewInDiagramCmd = vscode.commands.registerCommand('rtlSchematic.viewInDiagram', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('Place the cursor in a SystemVerilog/Verilog/VHDL file first.');
      return;
    }
    if (editor.viewColumn) {
      sourceViewColumn = editor.viewColumn;
    }

    const doc = editor.document;
    const targetFile = doc.uri.fsPath;
    const fileMod = extractModuleName(targetFile);

    setStatusBusy(`Syncing ${fileMod} schematic…`);
    try {
      if (!currentPanel || !currentGraph || currentGraph.moduleName !== fileMod) {
        const mode = currentPanel && currentGraph ? 'push' : 'reset';
        await loadAndRenderModule(context, targetFile, fileMod, mode);
      } else {
        currentPanel.reveal(currentPanel.viewColumn || vscode.ViewColumn.Beside, false);
      }

      const match = findElementForCursor(currentGraph, doc, editor.selection.active);
      if (match) {
        currentPanel.reveal(currentPanel.viewColumn || vscode.ViewColumn.Beside, false);
        currentPanel.webview.postMessage({
          type: 'focusElement',
          kind: match.kind,
          id: match.id
        });
      } else {
        vscode.window.showInformationMessage(
          `Could not match line ${editor.selection.active.line + 1} to a specific block or net in ${currentGraph.moduleName}.`
        );
      }
    } catch (err) {
      vscode.window.showErrorMessage(err.message);
    } finally {
      setStatusReady(hdlIndex);
    }
  });

  // ---------------------------------------------------------------------------
  // PipelineC & Pypeline Compile / Simulate / Schematic Flow
  // ---------------------------------------------------------------------------
  const resolvePipelinecTarget = (arg, topName = '') => {
    let filePath = '';
    let topModule = typeof topName === 'string' ? topName : '';
    if (arg && typeof arg === 'object') {
      if (arg.file) filePath = arg.file;
      else if (arg.fsPath) filePath = arg.fsPath;
      if (!topModule && arg.moduleType) topModule = arg.moduleType;
    } else if (typeof arg === 'string' && fs.existsSync(arg)) {
      filePath = arg;
    }
    if (!filePath) {
      const editor = vscode.window.activeTextEditor;
      if (editor && editor.document && editor.document.uri.scheme === 'file') {
        filePath = editor.document.uri.fsPath;
      }
    }
    return { filePath, topModule };
  };

  const runPipelinecExec = (bin, cliArgs, cwd, env, timeoutMs = 180000) => new Promise((resolve) => {
    execFile(bin, cliArgs, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env }, (err, stdout, stderr) => {
      const text = ((stdout || '') + '\n' + (stderr || '')).trim();
      resolve({ err, text });
    });
  });

  const compilePipelinecDesign = async (filePath, { topModule = '', mode = '' } = {}) => {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const toolchain = getToolchain();
    const pcExec = resolvePipelinecExecutable(cfg.get('pipelinecPath', '') || '');
    if (!pcExec.found) {
      const choice = await vscode.window.showWarningMessage(
        'PipelineC / Pypeline compiler not found. Install it now or configure rtlStudio.pipelinecPath.',
        'Install PipelineC / Pypeline',
        'Open Settings'
      );
      if (choice === 'Install PipelineC / Pypeline') {
        await vscode.commands.executeCommand('rtlStudio.installPipelinec');
      } else if (choice === 'Open Settings') {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'rtlStudio.pipelinecPath');
      }
      return { ok: false, outDir: '', generatedTop: null, log: 'PipelineC compiler not found.' };
    }
    const effectiveMode = mode || cfg.get('pipelinecMode', 'comb') || 'comb';
    const toolArgs = getToolArgs(projectManager);
    const simDir = projectManager.getSimulationDir(filePath) || primaryRoot || path.dirname(filePath);
    const outDir = path.join(simDir, 'pipelinec_output');
    fs.mkdirSync(outDir, { recursive: true });
    const pyBin = resolvePythonBinary(cfg.get('pythonPath', '') || '', primaryRoot, { minMinor: 10 });
    const env = buildPipelinecEnv(getToolEnv(toolchain), { repoRoot: pcExec.repoRoot, yosysPath: toolchain.yosys, pythonPath: pyBin });
    const cliArgs = buildPipelinecCompileArgs({
      filePath,
      outDir,
      topModule,
      mode: effectiveMode,
      extraCompileArgs: getCompileArgs('pipelinec', toolArgs)
    });
    setStatusBusy(`Compiling ${path.basename(filePath)} with PipelineC (${effectiveMode})…`);
    logger.cmd(pcExec.bin, cliArgs, simDir);
    const res = await runPipelinecExec(pcExec.bin, cliArgs, simDir, env);
    if (res.text) logger.raw(res.text);
    const generatedTop = findGeneratedHdlTop(outDir, topModule || 'top');
    const ok = !res.err;
    if (ok) {
      logger.info(`PipelineC compile succeeded → ${outDir}${generatedTop ? ` (top: ${path.basename(generatedTop.file)})` : ''}`);
    } else {
      logger.warn(`PipelineC compile failed for ${path.basename(filePath)}`);
    }
    return { ok, outDir, generatedTop, log: res.text || (ok ? 'Compile succeeded.' : 'Compile failed.') };
  };

  const simulatePipelinecDesign = async (filePath, { topModule = '', generateWaveform = false } = {}) => {
    const kind = detectPypelinecKind(filePath) || 'pipelinec';
    const tbName = topModule || path.basename(filePath, path.extname(filePath));
    setStatusBusy(generateWaveform ? `Simulating ${tbName} (${kind}, waveform)…` : `Simulating ${tbName} (${kind})…`);
    const t0 = Date.now();
    try {
      const cfg = vscode.workspace.getConfiguration('rtlStudio');
      const toolchain = getToolchain();
      const pcExec = resolvePipelinecExecutable(cfg.get('pipelinecPath', '') || '');
      const mode = cfg.get('pipelinecMode', 'comb') || 'comb';
      const simBackend = cfg.get('pipelinecSimBackend', 'auto') || 'auto';
      const toolArgs = getToolArgs(projectManager);
      const runCwd = projectManager.getSimulationDir(filePath) || primaryRoot || path.dirname(filePath);
      const outDir = path.join(runCwd, 'pipelinec_output');
      fs.mkdirSync(runCwd, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      if (generateWaveform) {
        const archivedWave = projectManager.archivePreviousWaveform(runCwd);
        if (archivedWave) logger.info(`Archived previous waveform as ${archivedWave.name}`);
      }
      const simStartMs = Date.now();
      const simSpec = buildPipelinecSimCommand({
        filePath,
        kind,
        outDir,
        topModule,
        mode,
        simBackend,
        generateWaveform,
        extraCompileArgs: getCompileArgs('pipelinec', toolArgs),
        extraSimArgs: getSimArgs('pipelinec', toolArgs)
      });
      const pyBin = resolvePythonBinary(cfg.get('pythonPath', '') || '', primaryRoot, { minMinor: 10 });
      let bin = '';
      if (simSpec.runner === 'python') {
        bin = pyBin;
      } else {
        if (!pcExec.found) {
          const choice = await vscode.window.showWarningMessage(
            'PipelineC / Pypeline compiler not found. Install it now or configure rtlStudio.pipelinecPath.',
            'Install PipelineC / Pypeline',
            'Open Settings'
          );
          if (choice === 'Install PipelineC / Pypeline') {
            await vscode.commands.executeCommand('rtlStudio.installPipelinec');
          } else if (choice === 'Open Settings') {
            await vscode.commands.executeCommand('workbench.action.openSettings', 'rtlStudio.pipelinecPath');
          }
          return;
        }
        bin = pcExec.bin;
      }
      const env = buildPipelinecEnv(getToolEnv(toolchain), { repoRoot: pcExec.repoRoot, yosysPath: toolchain.yosys, pythonPath: pyBin });
      logger.cmd(bin, simSpec.args, runCwd);
      const runRes = await runPipelinecExec(bin, simSpec.args, runCwd, env);
      const log = runRes.text || (runRes.err ? String(runRes.err.message || runRes.err) : 'Simulation completed cleanly.');
      const errors = (log.match(/\berror:/gi) || []).length;
      const warnings = (log.match(/\bwarning:/gi) || []).length;
      const passed = !runRes.err && errors === 0;
      const durationMs = Date.now() - t0;

      let newestWave = null;
      if (generateWaveform) {
        const waves = findPipelinecWaveforms([runCwd, outDir, path.dirname(filePath)], simStartMs);
        for (const w of waves) {
          const dest = path.join(runCwd, w.name);
          if (path.resolve(w.absPath) !== path.resolve(dest)) {
            try { fs.copyFileSync(w.absPath, dest); } catch (_) {}
          }
        }
        const recorded = projectManager.recordSimulationWaveforms(runCwd, simStartMs);
        newestWave = (recorded && recorded[0] && recorded[0].absPath) || (waves[0] && waves[0].absPath) || null;
      }

      projectManager.recordTestbenchResult({ name: tbName, file: filePath, durationMs, passed, errors, warnings, log });
      logger.info(`PipelineC/Pypeline simulation ${tbName} (${simSpec.backend}): ${passed ? 'PASS' : 'FAIL'} in ${durationMs}ms`);
      logger.raw(log);

      if (passed) {
        if (generateWaveform && newestWave && cfg.get('pipelinecAutoOpenWaveform', true)) {
          await vscode.commands.executeCommand('rtlStudio.viewWaveform', newestWave);
        }
        vscode.window.showInformationMessage(
          `${tbName}: ${simSpec.backend} simulation passed (${durationMs}ms)${newestWave ? ` · waveform: ${path.basename(newestWave)}` : ''}`
        );
      } else {
        const choice = await vscode.window.showErrorMessage(
          `${tbName}: ${simSpec.backend} simulation failed (${errors} error(s)).`,
          'Show Output'
        );
        if (choice === 'Show Output') logger.show(true);
      }
    } finally {
      setStatusReady(hdlIndex);
    }
  };

  const openPipelinecGeneratedSchematic = async (filePath, topModule = '') => {
    setStatusBusy(`Generating schematic for ${path.basename(filePath)}…`);
    try {
      const simDir = projectManager.getSimulationDir(filePath) || primaryRoot || path.dirname(filePath);
      const outDir = path.join(simDir, 'pipelinec_output');
      let gen = findGeneratedHdlTop(outDir, topModule || 'top');
      if (!gen) {
        const compiled = await compilePipelinecDesign(filePath, { topModule });
        if (!compiled.ok) {
          const choice = await vscode.window.showErrorMessage(
            `PipelineC compile failed for ${path.basename(filePath)} — cannot generate schematic.`,
            'Show Output'
          );
          if (choice === 'Show Output') logger.show(true);
          return;
        }
        gen = compiled.generatedTop;
      }
      if (!gen || !gen.file) {
        vscode.window.showWarningMessage(
          `PipelineC compiled ${path.basename(filePath)}, but no generated top-level VHDL/Verilog file was found in ${outDir}.`
        );
        return;
      }
      await loadAndRenderModule(context, gen.file, gen.topModule, 'reset');
    } catch (err) {
      vscode.window.showErrorMessage(err.message);
    } finally {
      setStatusReady(hdlIndex);
    }
  };

  // --- Google XLS / DSLX (.x) Synthesis, Schematic, Interpreter & Verilator Waveform Flow ---
  const getXlsConfig = () => {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const toolArgs = getToolArgs(projectManager);
    const xlsPath = cfg.get('xlsPath', '') || '';
    const xlsTc = resolveXlsToolchain(xlsPath);
    return {
      xlsPath,
      generator: cfg.get('xlsGenerator', 'pipeline') || 'pipeline',
      delayModel: cfg.get('xlsDelayModel', 'unit') || 'unit',
      pipelineStages: Number(cfg.get('xlsPipelineStages', 1)) || 1,
      clockPeriodPs: Number(cfg.get('xlsClockPeriodPs', 0)) || 0,
      optLevel: cfg.get('xlsOptLevel', 3),
      useSystemVerilog: cfg.get('xlsUseSystemVerilog', true) !== false,
      resetSignal: cfg.get('xlsResetSignal', 'rst'),
      resetActiveLow: Boolean(cfg.get('xlsResetActiveLow', false)),
      flopInputs: cfg.get('xlsFlopInputs', true) !== false,
      flopOutputs: cfg.get('xlsFlopOutputs', true) !== false,
      enableResourceSharing: Boolean(cfg.get('xlsEnableResourceSharing', false)),
      compareMode: cfg.get('xlsCompareMode', 'jit') || 'jit',
      simCycles: Math.max(8, Number(cfg.get('xlsSimCycles', 64)) || 64),
      autoOpenWaveform: cfg.get('xlsAutoOpenWaveform', true) !== false,
      dslxStdlibPath: cfg.get('dslxStdlibPath', '') || xlsTc.stdlibDir || '',
      dslxLsPath: cfg.get('dslxLsPath', '') || '',
      xlsCompileArgs: toolArgs.xlsCompileArgs || '',
      xlsSimArgs: toolArgs.xlsSimArgs || ''
    };
  };

  const resolveXlsTarget = (arg, topName = '', isTestArg = false) => {
    let filePath = '';
    let topModule = typeof topName === 'string' ? topName : '';
    let isTest = Boolean(isTestArg);
    if (typeof arg === 'string') {
      filePath = arg;
    } else if (arg && typeof arg === 'object') {
      if (arg.fsPath) filePath = arg.fsPath;
      else if (arg.file) filePath = arg.file;
      if (!topModule) {
        if (arg.moduleType) topModule = arg.moduleType;
        else if (arg.topModule) topModule = arg.topModule;
      }
      if (arg.isDslxTest || arg.isTest) isTest = true;
    }
    if (!filePath && vscode.window.activeTextEditor) {
      filePath = vscode.window.activeTextEditor.document.uri.fsPath;
    }
    return { filePath, topModule, isTest };
  };

  const pickDslxTop = (filePath, preferredTop = '') => {
    if (preferredTop) return preferredTop;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = parseDslxFile(filePath, raw);
      const units = (parsed.symbols || []).filter(s => s.kind === 'module' && !s.isDslxTest);
      const pubUnit = units.find(u => u.isDslxPub || u.isDslxProc);
      if (pubUnit) return pubUnit.name;
      if (units.length > 0) return units[0].name;
    } catch (_) {}
    return path.basename(filePath, path.extname(filePath));
  };

  const promptMissingXls = async (missingDesc) => {
    const choice = await vscode.window.showErrorMessage(
      `Google XLS (${missingDesc}) not found. Install Google XLS or configure rtlStudio.xlsPath.`,
      'Install Google XLS (DSLX)',
      'Open Settings'
    );
    if (choice === 'Install Google XLS (DSLX)') {
      await vscode.commands.executeCommand('rtlStudio.installXls');
    } else if (choice === 'Open Settings') {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'rtlStudio.xlsPath');
    }
  };

  const runXlsExec = (bin, cliArgs, cwd, env, timeoutMs = 120000) => new Promise((resolve) => {
    const t0 = Date.now();
    logger.cmd(bin, cliArgs, cwd);
    execFile(bin, cliArgs, { cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        err,
        stdout: stdout || '',
        stderr: stderr || '',
        durationMs: Date.now() - t0
      });
    });
  });

  const recordXlsResult = (name, filePath, passed, durationMs, logText) => {
    const log = String(logText || '');
    const errors = passed ? 0 : Math.max(1, (log.match(/\berror:/gi) || []).length);
    const warnings = (log.match(/\bwarning:/gi) || []).length;
    projectManager.recordTestbenchResult({ name, file: filePath, durationMs, passed, errors, warnings, log });
    tbOutputProvider.refresh();
  };

  const synthesizeDslxDesign = async (filePath, { topModule = '' } = {}) => {
    const xcfg = getXlsConfig();
    const xlsTc = resolveXlsToolchain(xcfg.xlsPath);
    if (!xlsTc.foundCore) {
      const missing = [!xlsTc.irConverter && 'ir_converter_main', !xlsTc.opt && 'opt_main', !xlsTc.codegen && 'codegen_main'].filter(Boolean).join(', ');
      await promptMissingXls(missing || 'toolchain');
      return { ok: false, top: topModule, rtlFile: '' };
    }
    const top = pickDslxTop(filePath, topModule);
    const baseName = path.basename(filePath, path.extname(filePath));
    const simDir = projectManager.getSimulationDir(filePath) || primaryRoot || path.dirname(filePath);
    const outDir = path.join(simDir, 'xls_output', baseName);
    fs.mkdirSync(outDir, { recursive: true });

    const irFile = path.join(outDir, `${top}.ir`);
    const optIrFile = path.join(outDir, `${top}.opt.ir`);
    const rtlExt = xcfg.useSystemVerilog ? '.sv' : '.v';
    const rtlFile = path.join(outDir, `${top}${rtlExt}`);
    const env = getToolEnv();
    const tStart = Date.now();
    const logs = [];

    setStatusBusy(`XLS: Synthesizing ${top} (DSLX -> IR -> Opt -> ${xcfg.useSystemVerilog ? 'SV' : 'Verilog'})…`);
    try {
      const irArgs = buildXlsIrConvertArgs({
        filePath,
        topModule: top,
        dslxStdlibPath: xcfg.dslxStdlibPath,
        extraArgs: xcfg.xlsCompileArgs
      });
      const r1 = await runXlsExec(xlsTc.irConverter, irArgs, path.dirname(filePath), env);
      if (r1.stderr) logs.push(r1.stderr.trim());
      if (!r1.ok || !r1.stdout.trim()) {
        const logText = logs.join('\n') || (r1.err && r1.err.message) || 'ir_converter_main failed';
        logger.error(`XLS IR conversion failed for ${top}: ${logText}`);
        recordXlsResult(`${top} (XLS synth)`, filePath, false, Date.now() - tStart, logText);
        return { ok: false, top, rtlFile: '', outDir, log: logText };
      }
      fs.writeFileSync(irFile, r1.stdout, 'utf8');

      const optArgs = buildXlsOptArgs({
        irFile,
        optLevel: xcfg.optLevel,
        enableResourceSharing: xcfg.enableResourceSharing
      });
      const r2 = await runXlsExec(xlsTc.opt, optArgs, outDir, env);
      if (r2.stderr) logs.push(r2.stderr.trim());
      if (!r2.ok || !r2.stdout.trim()) {
        const logText = logs.join('\n') || (r2.err && r2.err.message) || 'opt_main failed';
        logger.error(`XLS IR optimization failed for ${top}: ${logText}`);
        recordXlsResult(`${top} (XLS synth)`, filePath, false, Date.now() - tStart, logText);
        return { ok: false, top, rtlFile: '', outDir, log: logText };
      }
      fs.writeFileSync(optIrFile, r2.stdout, 'utf8');

      const cgArgs = buildXlsCodegenArgs({
        optIrFile,
        generator: xcfg.generator,
        delayModel: xcfg.delayModel,
        pipelineStages: xcfg.pipelineStages,
        clockPeriodPs: xcfg.clockPeriodPs,
        useSystemVerilog: xcfg.useSystemVerilog,
        resetSignal: xcfg.resetSignal,
        resetActiveLow: xcfg.resetActiveLow,
        flopInputs: xcfg.flopInputs,
        flopOutputs: xcfg.flopOutputs
      });
      const r3 = await runXlsExec(xlsTc.codegen, cgArgs, outDir, env);
      if (r3.stderr) logs.push(r3.stderr.trim());
      if (!r3.ok || !r3.stdout.trim()) {
        const logText = logs.join('\n') || (r3.err && r3.err.message) || 'codegen_main failed';
        logger.error(`XLS codegen failed for ${top}: ${logText}`);
        recordXlsResult(`${top} (XLS synth)`, filePath, false, Date.now() - tStart, logText);
        return { ok: false, top, rtlFile: '', outDir, log: logText };
      }
      fs.writeFileSync(rtlFile, r3.stdout, 'utf8');

      const durationMs = Date.now() - tStart;
      const summary = `Synthesized ${path.basename(filePath)} (top: ${top}) -> ${rtlFile} in ${durationMs}ms`;
      logger.info(summary);
      recordXlsResult(`${top} (XLS synth)`, filePath, true, durationMs, [summary, ...logs].filter(Boolean).join('\n'));
      return { ok: true, top, irFile, optIrFile, rtlFile, outDir, durationMs, log: [summary, ...logs].filter(Boolean).join('\n') };
    } finally {
      setStatusReady(hdlIndex);
    }
  };

  const simulateDslxDesign = async (filePath, { topModule = '', generateWaveform = false, isTest = false, rtlFile = '' } = {}) => {
    const xcfg = getXlsConfig();
    const xlsTc = resolveXlsToolchain(xcfg.xlsPath);
    const env = getToolEnv();

    if (!generateWaveform) {
      if (!xlsTc.interpreter) {
        await promptMissingXls('interpreter_main');
        return { ok: false };
      }
      const label = topModule || path.basename(filePath, path.extname(filePath));
      setStatusBusy(`XLS: Running DSLX interpreter for ${label}…`);
      try {
        const args = buildXlsInterpreterArgs({
          filePath,
          compare: xcfg.compareMode,
          testFilter: isTest && topModule ? topModule : '',
          dslxStdlibPath: xcfg.dslxStdlibPath,
          extraArgs: xcfg.xlsSimArgs
        });
        const res = await runXlsExec(xlsTc.interpreter, args, path.dirname(filePath), env);
        const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim() || (res.ok ? 'All DSLX tests passed.' : 'DSLX interpreter failed.');
        logger.info(`DSLX interpreter ${label}: ${res.ok ? 'PASS' : 'FAIL'} in ${res.durationMs}ms`);
        if (combined) logger.raw(combined);
        recordXlsResult(`${label} (DSLX interp)`, filePath, res.ok, res.durationMs, combined);
        if (res.ok) {
          vscode.window.showInformationMessage(`DSLX interpreter PASSED (${label}) in ${res.durationMs}ms`);
        } else {
          const choice = await vscode.window.showErrorMessage(`DSLX interpreter FAILED (${label})`, 'Show Output');
          if (choice === 'Show Output') logger.show(true);
        }
        return { ok: res.ok, log: combined };
      } finally {
        setStatusReady(hdlIndex);
      }
    }

    let targetRtl = rtlFile;
    let top = topModule;
    if (!targetRtl || !fs.existsSync(targetRtl)) {
      const synth = await synthesizeDslxDesign(filePath, { topModule });
      if (!synth.ok) {
        const choice = await vscode.window.showErrorMessage(`XLS synthesis failed for ${path.basename(filePath)} — cannot simulate.`, 'Show Output');
        if (choice === 'Show Output') logger.show(true);
        return { ok: false };
      }
      targetRtl = synth.rtlFile;
      top = synth.top;
    } else if (!top) {
      top = pickDslxTop(filePath, '');
    }

    const toolchain = getToolchain();
    const toolEnv = getToolEnv(toolchain);
    const toolArgs = getToolArgs(projectManager);
    const verilatorBin = toolPaths.resolveToolPath('verilator', '', toolchain.yosys);
    const verilatorAvail = verilatorBin && (path.isAbsolute(verilatorBin) ? fs.existsSync(verilatorBin) : Boolean(toolPaths.findOnPath(verilatorBin)));
    if (!verilatorAvail) {
      vscode.window.showErrorMessage('Verilator is required for XLS waveform simulation. Install OSS CAD Suite via Tools & Configuration.');
      return { ok: false };
    }

    const outDir = path.dirname(targetRtl);
    const simDir = projectManager.getSimulationDir(filePath) || primaryRoot || outDir;
    const baseName = path.basename(filePath, path.extname(filePath));
    const srcDir = path.dirname(filePath);
    const userTbCandidates = [
      path.join(srcDir, `${top}_tb.sv`),
      path.join(srcDir, `tb_${top}.sv`),
      path.join(srcDir, `${baseName}_tb.sv`),
      path.join(srcDir, `tb_${baseName}.sv`)
    ];
    const userTbFile = userTbCandidates.find(c => fs.existsSync(c)) || '';
    let tbFile = userTbFile;
    let tbTopName = tbFile ? path.basename(tbFile, path.extname(tbFile)) : '';
    let wavePath = path.join(outDir, `${top}.fst`);
    const tSimStart = Date.now();
    const rtlText = !userTbFile ? fs.readFileSync(targetRtl, 'utf8') : '';

    const writeAutoHarness = (traceFile) => {
      const harness = generateVerilatorHarnessForXlsVerilog(rtlText, top, {
        cycles: xcfg.simCycles,
        traceFile,
        resetActiveLow: xcfg.resetActiveLow
      });
      if (!harness) return false;
      tbFile = path.join(outDir, `${harness.tbName}.sv`);
      tbTopName = harness.tbName;
      fs.writeFileSync(tbFile, harness.code, 'utf8');
      logger.info(`Generated Verilator harness ${tbFile} (${xcfg.simCycles} cycles, trace: ${path.basename(traceFile)})`);
      return true;
    };

    if (!userTbFile && !writeAutoHarness(wavePath)) {
      vscode.window.showErrorMessage(`Could not parse module ports in ${path.basename(targetRtl)} to generate simulation harness.`);
      return { ok: false };
    }

    setStatusBusy(`XLS: Simulating ${top} with Verilator (+waveform)…`);
    try {
      const objDir = path.join(outDir, 'obj_dir');
      const extraVCompile = getCompileArgs('verilator', toolArgs);
      const userHasTraceFlag = extraVCompile.some(a => a === '--trace' || a === '--trace-fst' || a === '--trace-vcd');
      const attempts = userHasTraceFlag
        ? [{ traceFlags: [], waveExt: 'fst' }]
        : [
            { traceFlags: ['--trace-fst'], waveExt: 'fst' },
            { traceFlags: ['--trace'], waveExt: 'vcd' }
          ];
      let buildRes = null;
      for (let i = 0; i < attempts.length; i++) {
        const { traceFlags, waveExt } = attempts[i];
        if (i > 0) {
          wavePath = path.join(outDir, `${top}.${waveExt}`);
          if (!userTbFile) writeAutoHarness(wavePath);
          try { fs.rmSync(objDir, { recursive: true, force: true }); } catch (_) {}
        }
        const vArgs = [
          '--binary', '--timing', ...traceFlags, '--trace-structs',
          '-Wno-fatal', '--Mdir', objDir, '--top-module', tbTopName,
          ...extraVCompile,
          targetRtl, tbFile
        ];
        buildRes = await runXlsExec(verilatorBin, vArgs, outDir, toolEnv, 120000);
        if (buildRes.ok) break;
        if (i < attempts.length - 1) {
          logger.warn(`Verilator ${traceFlags.join(' ')} failed; falling back to ${attempts[i + 1].traceFlags.join(' ')} (.${attempts[i + 1].waveExt}).`);
        }
      }
      if (!buildRes || !buildRes.ok) {
        const logText = buildRes ? [buildRes.stdout, buildRes.stderr].filter(Boolean).join('\n').trim() : 'Verilator build failed';
        logger.error(`Verilator build failed for XLS ${top}:\n${logText}`);
        recordXlsResult(`${top} (XLS sim)`, filePath, false, Date.now() - tSimStart, logText);
        const choice = await vscode.window.showErrorMessage(`XLS Verilator build failed for ${top}`, 'Show Output');
        if (choice === 'Show Output') logger.show(true);
        return { ok: false, log: logText };
      }

      const simBin = path.join(objDir, `V${tbTopName}${process.platform === 'win32' ? '.exe' : ''}`);
      const extraVSim = getSimArgs('verilator', toolArgs);
      const runRes = await runXlsExec(simBin, extraVSim, outDir, toolEnv, 60000);
      const logText = [buildRes.stdout, buildRes.stderr, runRes.stdout, runRes.stderr].filter(Boolean).join('\n').trim();
      const durationMs = Date.now() - tSimStart;
      logger.info(`XLS Verilator simulation ${top}: ${runRes.ok ? 'PASS' : 'FAIL'} in ${durationMs}ms`);
      if (runRes.stdout) logger.raw(runRes.stdout.trim());

      const waves = findXlsWaveforms([outDir, srcDir], tSimStart);
      let chosenWave = waves.length > 0 ? waves[0].absPath : (fs.existsSync(wavePath) ? wavePath : '');
      if (chosenWave && simDir) {
        fs.mkdirSync(simDir, { recursive: true });
        const destWave = path.join(simDir, path.basename(chosenWave));
        if (path.resolve(chosenWave) !== path.resolve(destWave)) {
          try { fs.copyFileSync(chosenWave, destWave); chosenWave = destWave; } catch (_) {}
        }
        projectManager.recordSimulationWaveforms(simDir, tSimStart);
      }
      recordXlsResult(`${top} (XLS sim)`, filePath, runRes.ok, durationMs, logText);

      if (runRes.ok && chosenWave && xcfg.autoOpenWaveform) {
        await vscode.commands.executeCommand('rtlStudio.viewWaveform', chosenWave);
      }
      if (runRes.ok) {
        vscode.window.showInformationMessage(
          chosenWave
            ? `XLS simulation PASSED (${top}) — waveform ${path.basename(chosenWave)} ready`
            : `XLS simulation PASSED (${top}) in ${durationMs}ms`
        );
      } else {
        const choice = await vscode.window.showErrorMessage(`XLS simulation FAILED (${top})`, 'Show Output');
        if (choice === 'Show Output') logger.show(true);
      }
      return { ok: runRes.ok, waveform: chosenWave, rtlFile: targetRtl, log: logText };
    } finally {
      setStatusReady(hdlIndex);
    }
  };

  const openDslxGeneratedSchematic = async (filePath, topModule = '') => {
    const xcfg = getXlsConfig();
    const top = pickDslxTop(filePath, topModule);
    const baseName = path.basename(filePath, path.extname(filePath));
    const simDir = projectManager.getSimulationDir(filePath) || primaryRoot || path.dirname(filePath);
    const outDir = path.join(simDir, 'xls_output', baseName);
    const svCand = path.join(outDir, `${top}.sv`);
    const vCand = path.join(outDir, `${top}.v`);
    let rtlFile = xcfg.useSystemVerilog
      ? (fs.existsSync(svCand) ? svCand : (fs.existsSync(vCand) ? vCand : ''))
      : (fs.existsSync(vCand) ? vCand : (fs.existsSync(svCand) ? svCand : ''));

    if (!rtlFile) {
      const synth = await synthesizeDslxDesign(filePath, { topModule: top });
      if (!synth.ok || !synth.rtlFile) {
        const choice = await vscode.window.showErrorMessage(`XLS synthesis failed for ${path.basename(filePath)} — cannot generate schematic.`, 'Show Output');
        if (choice === 'Show Output') logger.show(true);
        return false;
      }
      rtlFile = synth.rtlFile;
    }

    const resolveXlsRtlTop = (file, fallbackTop) => {
      try {
        const parsed = parseVerilogModulePorts(fs.readFileSync(file, 'utf8'), fallbackTop);
        if (parsed && parsed.moduleName) return parsed.moduleName;
      } catch (_) {}
      return extractModuleName(file) || fallbackTop;
    };
    const rtlTop = resolveXlsRtlTop(rtlFile, top);
    setStatusBusy(`Generating schematic for XLS ${rtlTop}…`);
    try {
      await loadAndRenderModule(context, rtlFile, rtlTop, 'reset');
      return true;
    } catch (err) {
      vscode.window.showErrorMessage(err.message);
      return false;
    } finally {
      setStatusReady(hdlIndex);
    }
  };

  const runFullXlsFlow = async (filePath, { topModule = '' } = {}) => {
    const synth = await synthesizeDslxDesign(filePath, { topModule });
    if (!synth.ok || !synth.rtlFile) {
      const choice = await vscode.window.showErrorMessage(
        `XLS synthesis failed for ${path.basename(filePath)}.`,
        'Show Output'
      );
      if (choice === 'Show Output') logger.show(true);
      return;
    }
    let rtlTop = synth.top;
    try {
      const parsed = parseVerilogModulePorts(fs.readFileSync(synth.rtlFile, 'utf8'), synth.top);
      if (parsed && parsed.moduleName) rtlTop = parsed.moduleName;
    } catch (_) {}
    try {
      await loadAndRenderModule(context, synth.rtlFile, rtlTop, 'reset');
    } catch (err) {
      logger.warn(`XLS schematic generation warning: ${err.message}`);
    }
    await simulateDslxDesign(filePath, {
      topModule: synth.top,
      generateWaveform: true,
      rtlFile: synth.rtlFile
    });
  };

  const executeTestbench = async (node, { generateWaveform = false } = {}) => {
    if (!node || !node.file) return;
    if (node.isDslx || isDslxFile(node.file)) {
      await simulateDslxDesign(node.file, {
        topModule: node.moduleType || '',
        generateWaveform,
        isTest: Boolean(node.isDslxTest)
      });
      return;
    }
    if (node.isPipelinec || node.isPypeline || isPypelinecFile(node.file)) {
      await simulatePipelinecDesign(node.file, { topModule: node.moduleType || '', generateWaveform });
      return;
    }
    const tbName = node.moduleType || path.basename(node.file);
    setStatusBusy(generateWaveform ? `Simulating ${tbName} (waveform)…` : `Running testbench ${tbName}…`);
    const t0 = Date.now();
    const runExec = (bin, cliArgs, cwd, env) => new Promise((resolve) => {
      execFile(bin, cliArgs, { cwd, timeout: 60000, env }, (err, stdout, stderr) => {
        const text = ((stdout || '') + '\n' + (stderr || '')).trim();
        resolve({ err, text });
      });
    });
    const isBinaryAvailable = (bin) => {
      if (!bin) return false;
      if (path.isAbsolute(bin)) return fs.existsSync(bin);
      return Boolean(toolPaths.findOnPath(bin));
    };
    try {
      const toolchain = getToolchain();
      const toolEnv = getToolEnv(toolchain);
      const toolArgs = getToolArgs(projectManager);
      const allFiles = projectManager.getResolvedLibraryFiles()
        .filter(f => f.isVhdl === !!node.isVhdl && fs.existsSync(f.absPath))
        .map(f => f.absPath);
      if (!allFiles.includes(path.resolve(node.file))) allFiles.push(path.resolve(node.file));
      const rankFile = (p) => {
        const b = path.basename(p).toLowerCase();
        if (b.includes('pkg')) return 0;
        if (b.includes('_if') || b.includes('interface')) return 1;
        if (b.startsWith('tb_') || b.includes('_tb')) return 3;
        return 2;
      };
      allFiles.sort((a, b) => rankFile(a) - rankFile(b) || a.localeCompare(b));
      const standards = projectManager.getEffectiveLanguageStandardsForFile(node.file);
      const runCwd = projectManager.getSimulationDir(node.file) || primaryRoot || path.dirname(node.file);
      if (runCwd) fs.mkdirSync(runCwd, { recursive: true });
      if (generateWaveform) {
        const archivedWave = projectManager.archivePreviousWaveform(runCwd);
        if (archivedWave) {
          logger.info(`Archived previous waveform as ${archivedWave.name}`);
        }
      }
      const simStartMs = Date.now();
      const logs = [];
      let failed = false;

      if (node.isVhdl) {
        const ghdlBin = toolchain.ghdl;
        const stdFlag = ghdlStdFlag(standards);
        const libInfo = projectManager.getLibraryForFile(node.file);
        const workArg = libInfo && libInfo.library && libInfo.library.name
          ? [`--work=${libInfo.library.name}`]
          : [];
        const ghdlCompileExtra = getCompileArgs('ghdl', toolArgs);
        const ghdlSimExtra = getSimArgs('ghdl', toolArgs);
        const ghdlEnv = toolEnv;

        const analyzeArgs = ['-a', stdFlag, ...workArg, '-fsynopsys', ...ghdlCompileExtra, ...allFiles];
        logger.cmd(ghdlBin, analyzeArgs, runCwd);
        const aRes = await runExec(ghdlBin, analyzeArgs, runCwd, ghdlEnv);
        if (aRes.text) logs.push(aRes.text);
        if (aRes.err) {
          failed = true;
        } else {
          const elabArgs = ['-e', stdFlag, ...workArg, '-fsynopsys', ...ghdlCompileExtra, tbName];
          logger.cmd(ghdlBin, elabArgs, runCwd);
          const eRes = await runExec(ghdlBin, elabArgs, runCwd, ghdlEnv);
          if (eRes.text) logs.push(eRes.text);
          if (eRes.err) {
            failed = true;
          } else {
            setStatusBusy(generateWaveform ? `Simulating ${tbName} (waveform)…` : `Simulating ${tbName}…`);
            const simArgs = buildGhdlSimArgs({
              stdFlag,
              workArg,
              topModule: tbName,
              extraSimArgs: ghdlSimExtra,
              generateWaveform
            });
            logger.cmd(ghdlBin, simArgs, runCwd);
            const rRes = await runExec(ghdlBin, simArgs, runCwd, ghdlEnv);
            if (rRes.text) logs.push(rRes.text);
            if (rRes.err) failed = true;
          }
        }
      } else {
        const slangCompileExtra = getCompileArgs('slang', toolArgs);
        const verilatorCompileExtra = getCompileArgs('verilator', toolArgs);
        const verilatorSimExtra = getSimArgs('verilator', toolArgs);
        const extraVhdlFiles = getActiveProjectVhdlFiles(projectManager);
        const vhdlStubs = generateVhdlBlackboxStubs({
          targetFile: node.file,
          svFiles: allFiles,
          extraVhdlFiles
        });
        try {
          const hasSlang = isBinaryAvailable(toolchain.slang);
          const verilatorCandidate = toolPaths.findOnPath('verilator')
            || (toolchain.yosys && path.isAbsolute(toolchain.yosys)
              ? path.join(path.dirname(toolchain.yosys), process.platform === 'win32' ? 'verilator.exe' : 'verilator')
              : '');
          const hasVerilator = isBinaryAvailable(verilatorCandidate);
          const verilatorBin = hasVerilator ? verilatorCandidate : 'verilator';

          if (hasSlang) {
            if (vhdlStubs.stubbedModules.length > 0) {
              logger.info(`Generated VHDL blackbox stubs for ${vhdlStubs.stubbedModules.join(', ')}`);
            }
            const slangInputFiles = vhdlStubs.stubFile ? [...allFiles, vhdlStubs.stubFile] : allFiles;
            const slangArgs = [
              ...slangStdArgs(allFiles, standards),
              '--timescale', '1ns/1ps',
              '--allow-use-before-declare',
              ...slangCompileExtra,
              '--top', tbName,
              ...slangInputFiles
            ];
            logger.cmd(toolchain.slang, slangArgs, runCwd);
            const sRes = await runExec(toolchain.slang, slangArgs, runCwd, toolEnv);
            if (sRes.text) logs.push(sRes.text);
            if (sRes.err) failed = true;
          }

          if (!failed && !generateWaveform) {
            if (hasVerilator) {
              const outDir = path.join(runCwd, 'obj_dir');
              const vCompileArgs = buildVerilatorCompileArgs({
                topModule: tbName,
                files: allFiles,
                extraCompileArgs: verilatorCompileExtra,
                outDir
              });
              setStatusBusy(`Compiling ${tbName} with Verilator…`);
              logger.cmd(verilatorBin, vCompileArgs, runCwd);
              const vcRes = await runExec(verilatorBin, vCompileArgs, runCwd, toolEnv);
              if (vcRes.text) logs.push(vcRes.text);
              if (vcRes.err) {
                failed = true;
              } else {
                const simBin = path.join(outDir, `V${tbName}`);
                if (fs.existsSync(simBin)) {
                  setStatusBusy(`Simulating ${tbName} with Verilator…`);
                  logger.cmd(simBin, verilatorSimExtra, runCwd);
                  const vsRes = await runExec(simBin, verilatorSimExtra, runCwd, toolEnv);
                  if (vsRes.text) logs.push(vsRes.text);
                  if (vsRes.err) failed = true;
                }
              }
            } else if (!hasSlang) {
              logs.push('Neither slang nor verilator was found on PATH.');
              failed = true;
            }
          } else if (!failed && generateWaveform) {
            if (!hasVerilator) {
              logs.push('Verilator is required to simulate and generate waveforms for SystemVerilog/Verilog testbenches.');
              failed = true;
            } else {
              const outDir = path.join(runCwd, 'obj_dir');
              const needsWaveHook = !hasDumpfileCall(allFiles);
              const userHasTraceFlag = verilatorCompileExtra.some(a =>
                a === '--trace' || a === '--trace-fst' || a === '--trace-vcd'
              );
              const attempts = userHasTraceFlag
                ? [{ traceFlags: [], waveExt: 'vcd' }]
                : [
                    { traceFlags: ['--trace-fst'], waveExt: 'fst' },
                    { traceFlags: ['--trace'], waveExt: 'vcd' }
                  ];
              let compiledOk = false;
              let lastVcRes = null;
              for (let i = 0; i < attempts.length; i++) {
                const { traceFlags, waveExt } = attempts[i];
                let hookFile = '';
                try {
                  const compileFiles = [...allFiles];
                  if (needsWaveHook) {
                    hookFile = path.join(require('os').tmpdir(), `rtl_studio_wave_${tbName}_${Date.now()}_${i}.sv`);
                    fs.writeFileSync(hookFile, buildVerilatorWaveHookCode({
                      topModule: tbName,
                      waveFileName: `${tbName}.${waveExt}`
                    }), 'utf8');
                    compileFiles.push(hookFile);
                  }
                  const vCompileArgs = buildVerilatorCompileArgs({
                    topModule: tbName,
                    files: compileFiles,
                    extraCompileArgs: [...traceFlags, ...verilatorCompileExtra],
                    outDir
                  });
                  setStatusBusy(`Compiling ${tbName} with Verilator (${waveExt.toUpperCase()})…`);
                  logger.cmd(verilatorBin, vCompileArgs, runCwd);
                  const vcRes = await runExec(verilatorBin, vCompileArgs, runCwd, toolEnv);
                  lastVcRes = vcRes;
                  if (!vcRes.err) {
                    if (vcRes.text) logs.push(vcRes.text);
                    compiledOk = true;
                    break;
                  }
                  if (i < attempts.length - 1) {
                    logger.warn(`Verilator ${traceFlags.join(' ')} failed; falling back to ${attempts[i + 1].traceFlags.join(' ')} (.${attempts[i + 1].waveExt}).`);
                  }
                } finally {
                  if (hookFile) {
                    try { fs.unlinkSync(hookFile); } catch (_) {}
                  }
                }
              }
              if (!compiledOk) {
                if (lastVcRes && lastVcRes.text) logs.push(lastVcRes.text);
                failed = true;
              } else {
                const simBin = path.join(outDir, `V${tbName}`);
                if (fs.existsSync(simBin)) {
                  setStatusBusy(`Simulating ${tbName} with Verilator…`);
                  logger.cmd(simBin, verilatorSimExtra, runCwd);
                  const vsRes = await runExec(simBin, verilatorSimExtra, runCwd, toolEnv);
                  if (vsRes.text) logs.push(vsRes.text);
                  if (vsRes.err) failed = true;
                } else {
                  logs.push(`Expected Verilator simulation binary not found: ${simBin}`);
                  failed = true;
                }
              }
            }
          }
        } finally {
          vhdlStubs.cleanup();
        }
      }

      const log = logs.filter(Boolean).join('\n').trim() || 'Clean compile (0 errors, 0 warnings).';
      const errors = (log.match(/\berror:/gi) || []).length;
      const warnings = (log.match(/\bwarning:/gi) || []).length;
      const res = { passed: !failed && errors === 0, errors, warnings, log };
      const durationMs = Date.now() - t0;
      if (generateWaveform) {
        projectManager.recordSimulationWaveforms(runCwd, simStartMs);
      }
      projectManager.recordTestbenchResult({ name: tbName, file: node.file, durationMs, ...res });
      logger.info(`Testbench ${generateWaveform ? 'simulation' : 'check'} ${tbName}: ${res.passed ? 'PASS' : 'FAIL'} in ${durationMs}ms (${res.errors} errors, ${res.warnings} warnings)`);
      logger.raw(res.log);
      logger.show(true);
    } finally {
      setStatusReady(hdlIndex);
    }
  };

  // RTL Studio Sidebar & Project/Library/Extension Settings Commands
  const studioCmds = [
    vscode.commands.registerCommand('rtlStudio.showFsmDiagram', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage('Open a VHDL, Verilog, or SystemVerilog file and select an FSM state variable first.');
        return;
      }
      if (editor.viewColumn) {
        sourceViewColumn = editor.viewColumn;
      }
      const doc = editor.document;
      const text = doc.getText();
      const filePath = doc.uri.fsPath;
      const langId = doc.languageId;

      // 1. Prefer explicit text selection, else identifier under cursor
      let candidateVar = '';
      if (!editor.selection.isEmpty) {
        const sel = doc.getText(editor.selection).trim();
        const m = sel.match(/^[A-Za-z_][A-Za-z0-9_$]*$/);
        if (m) candidateVar = m[0];
      }
      if (!candidateVar) {
        const wr = doc.getWordRangeAtPosition(editor.selection.active, /[A-Za-z_][A-Za-z0-9_$]*/);
        if (wr) candidateVar = doc.getText(wr);
      }

      let chosenVar = '';
      if (candidateVar) {
        const probe = extractFsm({ text, filePath, stateVar: candidateVar, language: langId });
        if (probe.states.length > 0 && (probe.transitions.length > 0 || probe.states.length >= 2)) {
          chosenVar = candidateVar;
        }
      }

      // 2. Fallback: auto-detect FSM state variables in the current file
      if (!chosenVar) {
        const detected = detectFsmVariables(text, filePath, langId);
        if (detected.length === 1) {
          chosenVar = detected[0].stateVar;
        } else if (detected.length > 1) {
          const picked = await vscode.window.showQuickPick(
            detected.map(d => ({
              label: `$(type-hierarchy) ${d.stateVar}${d.nextStateVar ? ' / ' + d.nextStateVar : ''}`,
              description: `${d.stateCount} states · ${d.transitionCount} transitions`,
              stateVar: d.stateVar
            })),
            { placeHolder: candidateVar
              ? `'${candidateVar}' is not an FSM state variable. Pick a detected FSM in this file:`
              : 'Select an FSM state variable to visualize:' }
          );
          if (!picked) return;
          chosenVar = picked.stateVar;
        } else {
          vscode.window.showWarningMessage(
            candidateVar
              ? `Could not extract an FSM for '${candidateVar}' in ${path.basename(filePath)}. Select the FSM state variable (used in a case statement or enum) and right-click.`
              : `No Finite State Machine detected in ${path.basename(filePath)}.`
          );
          return;
        }
      }

      const dir = (fsmSession && fsmSession.rankdir) || 'LR';
      await loadAndRenderFsm(context, filePath, text, chosenVar, langId, dir);
    }),
    vscode.commands.registerCommand('rtlStudio.openSidebar', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.rtlStudio');
    }),
    vscode.commands.registerCommand('rtlStudio.addProject', async () => {
      const name = await vscode.window.showInputBox({ prompt: 'New RTL Project Name', placeHolder: 'e.g. mdp3_orderbook' });
      if (name) {
        projectManager.addProject(name, 'Generic Project', hdlIndex);
        graphCache.clear();
        hierarchyProvider.refresh();
        testbenchesProvider.refresh();
        tbOutputProvider.refresh();
        configProvider.refresh();
        logger.info(`Created and activated clean project: ${name}`);
      }
    }),
    vscode.commands.registerCommand('rtlStudio.selectProject', async (nameOrNode) => {
      const name = typeof nameOrNode === 'string'
        ? nameOrNode
        : (nameOrNode && nameOrNode.projectName);
      if (!name) return;
      projectManager.setActiveProject(name, hdlIndex);
      graphCache.clear();
      logger.info(`Activated project: ${name}`);
      await runBackgroundIndex();
      configProvider.refresh();
    }),
    vscode.commands.registerCommand('rtlStudio.removeProject', (node) => {
      if (node && node.projectName) projectManager.removeProject(node.projectName);
    }),
    vscode.commands.registerCommand('rtlStudio.addSourceFolder', async () => {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: true,
        openLabel: 'Add RTL Source Folder(s)'
      });
      if (!picked || !picked.length) return;
      projectManager.addSourceFolders(picked.map(u => u.fsPath));
      await runBackgroundIndex();
    }),
    vscode.commands.registerCommand('rtlStudio.removeSourceFolder', async (node) => {
      if (node && node.folderPath) {
        projectManager.removeSourceFolder(node.folderPath);
        hierarchyProvider.refresh();
      }
    }),
    vscode.commands.registerCommand('rtlStudio.configureLibraryLanguage', async (node) => {
      const libName = node && node.libraryName;
      if (!libName) return;
      const proj = projectManager.getActiveProject();
      const lib = proj && (proj.libraries || []).find(l => l.name === libName);
      if (!lib) return;

      const detected = detectLibraryLanguages(lib.files || []);
      const candidateLangs = detected.length > 0 ? detected : ['verilog', 'systemVerilog', 'vhdl'];
      let langKey = candidateLangs.length === 1 ? candidateLangs[0] : '';

      const projDefaults = projectManager.getLanguageStandards();
      const libOverrides = projectManager.getLibraryLanguageStandards(libName);

      if (!langKey) {
        const langPick = await vscode.window.showQuickPick(
          candidateLangs.map(k => {
            const info = getStandardsForLanguage(k);
            const cur = libOverrides[k]
              ? `${formatSingleStandard(k, libOverrides[k])} (library)`
              : `${formatSingleStandard(k, projDefaults[k])} (project default)`;
            return { label: `${info.displayName} Standard`, description: cur, key: k };
          }),
          { placeHolder: `Select language standard to configure for library '${libName}'` }
        );
        if (!langPick) return;
        langKey = langPick.key;
      }

      const info = getStandardsForLanguage(langKey);
      if (!info) return;
      const currentOverride = libOverrides[langKey] || '';
      const inheritedLabel = formatSingleStandard(langKey, projDefaults[langKey]);
      const items = [
        {
          label: `$(reply) Inherit from Project (${inheritedLabel})`,
          description: !currentOverride ? '(current)' : '',
          value: ''
        },
        ...info.list.map(o => ({
          label: o.label,
          description: o.value === currentOverride ? '(current)' : '',
          value: o.value
        }))
      ];
      const stdPick = await vscode.window.showQuickPick(items, {
        placeHolder: `Select ${info.displayName} standard for library '${libName}'`
      });
      if (!stdPick) return;
      projectManager.setLibraryLanguageStandard(libName, langKey, stdPick.value);
      const eff = projectManager.getEffectiveLanguageStandardsForLibrary(libName);
      onLanguageStandardsChanged(eff);
      logger.info(`Library '${libName}' ${info.displayName} standard set to ${stdPick.value || 'inherit (' + projDefaults[langKey] + ')'}`);
    }),
    vscode.commands.registerCommand('rtlStudio.configureFileLanguage', async (node) => {
      if (!node || !node.libraryName || !(node.relPath || node.file)) return;
      const fileRef = node.relPath || node.file;
      const langKey = detectFileLanguage(node.file || node.relPath);
      const info = getStandardsForLanguage(langKey);
      if (!info) {
        vscode.window.showInformationMessage(`Unsupported HDL file type: ${path.basename(fileRef)}`);
        return;
      }
      const libEffective = projectManager.getEffectiveLanguageStandardsForLibrary(node.libraryName);
      const currentOverride = projectManager.getFileLanguageOverride(node.libraryName, fileRef);
      const inheritedLabel = formatSingleStandard(langKey, libEffective[langKey]);
      const items = [
        {
          label: `$(reply) Inherit from Library '${node.libraryName}' (${inheritedLabel})`,
          description: !currentOverride ? '(current)' : '',
          value: ''
        },
        ...info.list.map(o => ({
          label: o.label,
          description: o.value === currentOverride ? '(current)' : '',
          value: o.value
        }))
      ];
      const stdPick = await vscode.window.showQuickPick(items, {
        placeHolder: `Select ${info.displayName} standard for ${path.basename(fileRef)}`
      });
      if (!stdPick) return;
      projectManager.setFileLanguageOverride(node.libraryName, fileRef, stdPick.value);
      const eff = projectManager.getEffectiveLanguageStandardsForFile(node.file || fileRef, node.libraryName);
      onLanguageStandardsChanged(eff);
      logger.info(`File '${fileRef}' (${node.libraryName}) ${info.displayName} standard set to ${stdPick.value || 'inherit (' + libEffective[langKey] + ')'}`);
    }),
    vscode.commands.registerCommand('rtlStudio.addLibrary', async () => {
      const name = await vscode.window.showInputBox({ prompt: 'New HDL Library Name', placeHolder: 'e.g. rtl, tb, ip_core, work' });
      if (name) projectManager.addLibrary(name);
    }),
    vscode.commands.registerCommand('rtlStudio.removeLibrary', (node) => {
      if (node && node.libraryName) projectManager.removeLibrary(node.libraryName);
    }),
    vscode.commands.registerCommand('rtlStudio.addFilesToLibrary', async (node) => {
      let libName = node && node.libraryName;
      if (!libName) {
        const proj = projectManager.getActiveProject();
        const libs = (proj && proj.libraries || []).map(l => l.name);
        libName = await vscode.window.showQuickPick(libs.length ? libs : ['rtl'], { placeHolder: 'Select target library' });
      }
      if (!libName) return;
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: true, canSelectFolders: false, canSelectMany: true,
        filters: {
          'HDL / PipelineC / Pypeline / DSLX Files': ['sv', 'svh', 'v', 'vh', 'vhd', 'vhdl', 'pc', 'pch', 'pipelinec', 'c', 'h', 'pyp', 'pypeline', 'py', 'x']
        },
        openLabel: `Add to ${libName}`
      });
      if (!picked || !picked.length) return;
      projectManager.addFilesToLibrary(libName, picked.map(u => u.fsPath));
      await runBackgroundIndex();
    }),
    vscode.commands.registerCommand('rtlStudio.removeFileFromLibrary', (node) => {
      if (node && node.libraryName && node.relPath) {
        projectManager.removeFileFromLibrary(node.libraryName, node.relPath);
      }
    }),
    vscode.commands.registerCommand('rtlStudio.addWatcher', async () => {
      const picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: true, canSelectMany: false, openLabel: 'Watch Folder or Filelist' });
      if (!picked || !picked[0]) return;
      const p = picked[0].fsPath;
      const isDir = fs.existsSync(p) && fs.statSync(p).isDirectory();
      projectManager.addWatcher(p, isDir ? 'folder' : 'filelist');
    }),
    vscode.commands.registerCommand('rtlStudio.removeWatcher', (node) => {
      if (node && node.watcherPath) projectManager.removeWatcher(node.watcherPath);
    }),
    vscode.commands.registerCommand('rtlStudio.importFilelist', async () => {
      const picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, filters: { 'Filelist': ['f', 'flist', 'txt'] }, openLabel: 'Import Filelist' });
      if (!picked || !picked[0]) return;
      const count = projectManager.importFilelist(picked[0].fsPath);
      await runBackgroundIndex();
      vscode.window.showInformationMessage(`Imported ${count} HDL files into project libraries.`);
    }),
    vscode.commands.registerCommand('rtlStudio.exportFilelist', async () => {
      const defaultUri = primaryRoot ? vscode.Uri.file(path.join(primaryRoot, 'filelist.f')) : undefined;
      const saveUri = await vscode.window.showSaveDialog({ defaultUri, filters: { 'Filelist': ['f'] } });
      if (!saveUri) return;
      const count = projectManager.exportFilelist(saveUri.fsPath);
      vscode.window.showInformationMessage(`Exported ${count} files to ${saveUri.fsPath}`);
    }),
    vscode.commands.registerCommand('rtlStudio.lintProject', async () => {
      if (vscode.window.activeTextEditor) {
        diagManager.scheduleLint(vscode.window.activeTextEditor.document, 50, { force: true });
      } else {
        const files = projectManager.getResolvedLibraryFiles();
        if (files.length && fs.existsSync(files[0].absPath)) {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(files[0].absPath));
          diagManager.scheduleLint(doc, 50, { force: true });
        }
      }
    }),
    vscode.commands.registerCommand('rtlStudio.runTestbench', async (node) => {
      return executeTestbench(node, { generateWaveform: false });
    }),
    vscode.commands.registerCommand('rtlStudio.runTestbenchWithWaveform', async (node) => {
      return executeTestbench(node, { generateWaveform: true });
    }),
    vscode.commands.registerCommand('rtlStudio.cleanSimResults', async () => {
      const simDir = projectManager.getSimulationDir();
      if (!simDir) {
        vscode.window.showInformationMessage('No active project simulation directory (sim/work) is configured.');
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        `Delete all simulation files in ${simDir}?`,
        { modal: true },
        'Clean sim/work'
      );
      if (confirm !== 'Clean sim/work') return;
      const { removedCount } = projectManager.cleanSimulationDir();
      logger.info(`Cleaned simulation directory ${simDir} (${removedCount} item(s) removed).`);
      vscode.window.showInformationMessage(`Cleaned ${removedCount} item(s) from ${simDir}.`);
    }),
    vscode.commands.registerCommand('rtlStudio.showTbOutput', (res) => {
      if (!res) return;
      logger.info(`Showing saved testbench log for ${res.name} (${res.passed ? 'PASS' : 'FAIL'} at ${res.timestamp})`);
      logger.raw(res.log || '');
      logger.show(true);
    }),
    vscode.commands.registerCommand('rtlStudio.showOutput', () => {
      logger.show(false);
    }),
    vscode.commands.registerCommand('rtlStudio.viewWaveform', async (arg) => {
      let targetWave = null;
      if (typeof arg === 'string' && fs.existsSync(arg)) {
        targetWave = arg;
      } else if (arg && arg.waveformPath && fs.existsSync(arg.waveformPath)) {
        targetWave = arg.waveformPath;
      } else {
        const waves = projectManager.findWaveformFiles();
        if (waves.length === 1) {
          targetWave = waves[0].absPath;
        } else if (waves.length > 1) {
          const picked = await vscode.window.showQuickPick(
            waves.map(w => ({ label: w.name, description: w.relPath, absPath: w.absPath })),
            { placeHolder: 'Select waveform file (.fst / .vcd / .ghw) to open' }
          );
          if (picked) targetWave = picked.absPath;
        } else {
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            filters: { 'Waveform Files': ['fst', 'vcd', 'ghw'] },
            openLabel: 'Open Waveform'
          });
          if (picked && picked[0]) targetWave = picked[0].fsPath;
        }
      }
      if (!targetWave) {
        logger.warn('View Waveform cancelled or no .fst/.vcd/.ghw file found.');
        return;
      }
      if (vscode.extensions && typeof vscode.extensions.getExtension === 'function' && !vscode.extensions.getExtension('lramseyer.vaporview')) {
        logger.warn('VaporView extension (lramseyer.vaporview) is not installed; install it to view .fst waveforms.');
        vscode.window.showWarningMessage(
          'VaporView (lramseyer.vaporview) is required to view .fst waveforms in VS Code.',
          'Install VaporView'
        ).then((choice) => {
          if (choice === 'Install VaporView') {
            vscode.commands.executeCommand('workbench.extensions.search', 'lramseyer.vaporview');
          }
        });
      }
      logger.cmd('vscode.open', [targetWave], primaryRoot);
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(targetWave));
    }),
    vscode.commands.registerCommand('rtlStudio.exportSettings', async () => {
      const defaultUri = primaryRoot ? vscode.Uri.file(path.join(primaryRoot, 'rtl-studio-settings.json')) : undefined;
      const saveUri = await vscode.window.showSaveDialog({ defaultUri, filters: { 'JSON': ['json'] } });
      if (!saveUri) return;
      const cfg = vscode.workspace.getConfiguration('rtlStudio');
      const exportedToolArgs = getToolArgs(projectManager);
      const bundle = projectManager.exportBundle({
        yosysPath: cfg.get('yosysPath'),
        slangPath: cfg.get('slangPath'),
        ghdlPath: cfg.get('ghdlPath'),
        dotPath: cfg.get('dotPath'),
        pipelinecPath: cfg.get('pipelinecPath'),
        pipelinecMode: cfg.get('pipelinecMode'),
        pipelinecSimBackend: cfg.get('pipelinecSimBackend'),
        pipelinecAutoOpenWaveform: cfg.get('pipelinecAutoOpenWaveform'),
        xlsPath: cfg.get('xlsPath'),
        xlsGenerator: cfg.get('xlsGenerator'),
        xlsDelayModel: cfg.get('xlsDelayModel'),
        xlsPipelineStages: cfg.get('xlsPipelineStages'),
        xlsClockPeriodPs: cfg.get('xlsClockPeriodPs'),
        xlsOptLevel: cfg.get('xlsOptLevel'),
        xlsUseSystemVerilog: cfg.get('xlsUseSystemVerilog'),
        xlsResetSignal: cfg.get('xlsResetSignal'),
        xlsResetActiveLow: cfg.get('xlsResetActiveLow'),
        xlsFlopInputs: cfg.get('xlsFlopInputs'),
        xlsFlopOutputs: cfg.get('xlsFlopOutputs'),
        xlsEnableResourceSharing: cfg.get('xlsEnableResourceSharing'),
        xlsCompareMode: cfg.get('xlsCompareMode'),
        xlsSimCycles: cfg.get('xlsSimCycles'),
        xlsAutoOpenWaveform: cfg.get('xlsAutoOpenWaveform'),
        dslxStdlibPath: cfg.get('dslxStdlibPath'),
        dslxLsPath: cfg.get('dslxLsPath'),
        enableLinting: cfg.get('enableLinting'),
        lintOnOpen: cfg.get('lintOnOpen'),
        showCodeLenses: cfg.get('showCodeLenses'),
        hideClkRstByDefault: cfg.get('hideClkRstByDefault'),
        ...exportedToolArgs
      });
      fs.writeFileSync(saveUri.fsPath, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
      vscode.window.showInformationMessage(`Exported RTLStudio settings to ${saveUri.fsPath}`);
    }),
    vscode.commands.registerCommand('rtlStudio.loadSettings', async () => {
      const picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, filters: { 'JSON': ['json'] }, openLabel: 'Load RTLStudio Settings' });
      if (!picked || !picked[0]) return;
      const data = JSON.parse(fs.readFileSync(picked[0].fsPath, 'utf8'));
      projectManager.importBundle(data);
      if (data.extensionSettings) {
        const cfg = vscode.workspace.getConfiguration('rtlStudio');
        if (typeof cfg.update === 'function') {
          for (const [k, v] of Object.entries(data.extensionSettings)) {
            if (v !== undefined) {
              await cfg.update(k, v, vscode.ConfigurationTarget.Global);
            }
          }
        }
      }
      configProvider.refresh();
      await runBackgroundIndex();
      vscode.window.showInformationMessage('Loaded RTLStudio project & extension settings.');
    }),
    vscode.commands.registerCommand('rtlStudio.configureLanguageStandards', async () => {
      const current = projectManager.getLanguageStandards();
      const langPick = await vscode.window.showQuickPick([
        { label: 'Verilog Standard', description: current.verilog, key: 'verilog', options: VERILOG_STANDARDS },
        { label: 'SystemVerilog Standard', description: current.systemVerilog, key: 'systemVerilog', options: SYSTEMVERILOG_STANDARDS },
        { label: 'VHDL Standard', description: `--std=${current.vhdl}`, key: 'vhdl', options: VHDL_STANDARDS }
      ], { placeHolder: 'Select language standard to configure for this project' });
      if (!langPick) return;
      const stdPick = await vscode.window.showQuickPick(
        langPick.options.map(o => ({
          label: o.label,
          description: o.value === current[langPick.key] ? '(current)' : '',
          value: o.value
        })),
        { placeHolder: `Select ${langPick.label}` }
      );
      if (!stdPick) return;
      const updated = projectManager.setLanguageStandards({ [langPick.key]: stdPick.value });
      onLanguageStandardsChanged(updated);
      configProvider.refresh();
    }),
    vscode.commands.registerCommand('rtlStudio.setupToolchain', async () => {
      await promptToolchainSetupIfNeeded(context, {
        getYosysPath,
        logger,
        forcePrompt: true,
        onConfigured: async () => {
          captureSettingsIntoFile(projectManager);
          configProvider.refresh();
          await runBackgroundIndex();
        }
      });
    }),
    vscode.commands.registerCommand('rtlStudio.installVerible', async () => {
      await runStandaloneToolInstaller(context, 'verible', {
        logger,
        onConfigured: async () => {
          captureSettingsIntoFile(projectManager);
          configProvider.refresh();
        }
      });
    }),
    vscode.commands.registerCommand('rtlStudio.installPipelinec', async () => {
      await runStandaloneToolInstaller(context, 'pipelinec', {
        logger,
        onConfigured: async () => {
          captureSettingsIntoFile(projectManager);
          configProvider.refresh();
        }
      });
    }),
    vscode.commands.registerCommand('rtlStudio.pipelinecCompile', async (arg, topName) => {
      const { filePath, topModule } = resolvePipelinecTarget(arg, topName);
      if (!filePath || !isPypelinecFile(filePath)) {
        vscode.window.showWarningMessage('Open or select a PipelineC (.c/.pc) or Pypeline (.py/.pyp) file first.');
        return;
      }
      try {
        const res = await compilePipelinecDesign(filePath, { topModule });
        if (res.ok) {
          const choice = await vscode.window.showInformationMessage(
            `Compiled ${path.basename(filePath)} → ${res.outDir}`,
            'Open Generated Schematic',
            'Show Output'
          );
          if (choice === 'Open Generated Schematic') {
            await openPipelinecGeneratedSchematic(filePath, topModule);
          } else if (choice === 'Show Output') {
            logger.show(true);
          }
        } else {
          const choice = await vscode.window.showErrorMessage(
            `PipelineC compile failed for ${path.basename(filePath)}.`,
            'Show Output'
          );
          if (choice === 'Show Output') logger.show(true);
        }
      } finally {
        setStatusReady(hdlIndex);
      }
    }),
    vscode.commands.registerCommand('rtlStudio.pipelinecSimulate', async (arg, topName) => {
      const { filePath, topModule } = resolvePipelinecTarget(arg, topName);
      if (!filePath || !isPypelinecFile(filePath)) {
        vscode.window.showWarningMessage('Open or select a PipelineC (.c/.pc) or Pypeline (.py/.pyp) file first.');
        return;
      }
      await simulatePipelinecDesign(filePath, { topModule, generateWaveform: false });
    }),
    vscode.commands.registerCommand('rtlStudio.pipelinecSimulateWaveform', async (arg, topName) => {
      const { filePath, topModule } = resolvePipelinecTarget(arg, topName);
      if (!filePath || !isPypelinecFile(filePath)) {
        vscode.window.showWarningMessage('Open or select a PipelineC (.c/.pc) or Pypeline (.py/.pyp) file first.');
        return;
      }
      await simulatePipelinecDesign(filePath, { topModule, generateWaveform: true });
    }),
    vscode.commands.registerCommand('rtlStudio.pipelinecOpenSchematic', async (arg, topName) => {
      const { filePath, topModule } = resolvePipelinecTarget(arg, topName);
      if (!filePath || !isPypelinecFile(filePath)) {
        vscode.window.showWarningMessage('Open or select a PipelineC (.c/.pc) or Pypeline (.py/.pyp) file first.');
        return;
      }
      await openPipelinecGeneratedSchematic(filePath, topModule);
    }),
    vscode.commands.registerCommand('rtlStudio.installXls', async () => {
      await runStandaloneToolInstaller(context, 'xls', {
        logger,
        onConfigured: async (xlsPath) => {
          projectManager.updateSettings({ xlsPath });
          configProvider.refresh();
          await startExternalLspsIfEnabled().catch(() => {});
        }
      });
    }),
    vscode.commands.registerCommand('rtlStudio.xlsFullFlow', async (arg, topName) => {
      const { filePath, topModule } = resolveXlsTarget(arg, topName);
      if (!filePath || !isDslxFile(filePath)) {
        vscode.window.showWarningMessage('Open or select a DSLX (.x) file first.');
        return;
      }
      await runFullXlsFlow(filePath, { topModule });
    }),
    vscode.commands.registerCommand('rtlStudio.xlsSynthesize', async (arg, topName) => {
      const { filePath, topModule } = resolveXlsTarget(arg, topName);
      if (!filePath || !isDslxFile(filePath)) {
        vscode.window.showWarningMessage('Open or select a DSLX (.x) file first.');
        return;
      }
      const res = await synthesizeDslxDesign(filePath, { topModule });
      if (res.ok) {
        vscode.window.showInformationMessage(`XLS synthesized ${res.top} -> ${path.basename(res.rtlFile)}`);
      } else if (res.log) {
        const choice = await vscode.window.showErrorMessage(`XLS synthesis failed for ${path.basename(filePath)}`, 'Show Output');
        if (choice === 'Show Output') logger.show(true);
      }
    }),
    vscode.commands.registerCommand('rtlStudio.xlsTestInterpreter', async (arg, topName, isTestArg) => {
      const { filePath, topModule, isTest } = resolveXlsTarget(arg, topName, isTestArg);
      if (!filePath || !isDslxFile(filePath)) {
        vscode.window.showWarningMessage('Open or select a DSLX (.x) file first.');
        return;
      }
      await simulateDslxDesign(filePath, { topModule, generateWaveform: false, isTest });
    }),
    vscode.commands.registerCommand('rtlStudio.xlsSimulateWaveform', async (arg, topName) => {
      const { filePath, topModule } = resolveXlsTarget(arg, topName);
      if (!filePath || !isDslxFile(filePath)) {
        vscode.window.showWarningMessage('Open or select a DSLX (.x) file first.');
        return;
      }
      await simulateDslxDesign(filePath, { topModule, generateWaveform: true });
    }),
    vscode.commands.registerCommand('rtlStudio.xlsOpenSchematic', async (arg, topName) => {
      const { filePath, topModule } = resolveXlsTarget(arg, topName);
      if (!filePath || !isDslxFile(filePath)) {
        vscode.window.showWarningMessage('Open or select a DSLX (.x) file first.');
        return;
      }
      await openDslxGeneratedSchematic(filePath, topModule);
    }),
    vscode.commands.registerCommand('rtlStudio.checkForUpdates', async () => {
      await checkForUpdates(context, { logger, force: true });
    })
  ];

  // --- v0.10.0 Track 1: Optional External HDL LSP (slang-server / vhdl_ls) & Verible ---
  const lspDiagnostics = vscode.languages && typeof vscode.languages.createDiagnosticCollection === 'function'
    ? vscode.languages.createDiagnosticCollection('rtl-studio-lsp')
    : { set: () => {}, delete: () => {}, clear: () => {}, dispose: () => {} };
  const veribleDiagnostics = vscode.languages && typeof vscode.languages.createDiagnosticCollection === 'function'
    ? vscode.languages.createDiagnosticCollection('rtl-studio-verible')
    : { set: () => {}, delete: () => {}, clear: () => {}, dispose: () => {} };

  const resolveOptionalBin = (configured, fallbackName) => {
    if (configured && String(configured).trim()) {
      const expanded = toolPaths.expandHome(String(configured).trim());
      if (fs.existsSync(expanded)) return expanded;
    }
    const onPath = toolPaths.findOnPath(fallbackName);
    if (onPath) return onPath;
    const isWin = process.platform === 'win32';
    const exeName = isWin && !fallbackName.endsWith('.exe') ? `${fallbackName}.exe` : fallbackName;
    const tc = getToolchain();
    const home = process.env.HOME || process.env.USERPROFILE || '';
    const yosysDir = tc && tc.yosys && path.isAbsolute(tc.yosys) ? path.dirname(tc.yosys) : '';
    const customRtlRoot = yosysDir ? path.dirname(path.dirname(yosysDir)) : '';
    const extraDirs = [
      yosysDir,
      tc && tc.slang && path.isAbsolute(tc.slang) ? path.dirname(tc.slang) : '',
      customRtlRoot ? path.join(customRtlRoot, 'verible', 'bin') : '',
      home ? path.join(home, 'rtlstudio', 'verible', 'bin') : '',
      home ? path.join(home, 'rtlstudio', 'oss-cad-suite', 'bin') : '',
      home ? path.join(home, 'verible', 'bin') : '',
      home ? path.join(home, '.rtl-studio', 'verible', 'bin') : '',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      home ? path.join(home, 'oss-cad-suite', 'bin') : '',
      home ? path.join(home, '.local', 'bin') : '',
      home ? path.join(home, 'bin') : '',
      home ? path.join(home, '.cargo', 'bin') : ''
    ].filter(Boolean);
    for (const dir of extraDirs) {
      const cand = path.join(dir, exeName);
      if (fs.existsSync(cand)) return cand;
    }
    return '';
  };

  const toVscodeDiagnostics = (lspDiags, sourceLabel) => (lspDiags || []).map((d) => {
    const startLine = Math.max(0, (d.range && d.range.start && d.range.start.line) || 0);
    const startChar = Math.max(0, (d.range && d.range.start && d.range.start.character) || 0);
    const endLine = Math.max(startLine, (d.range && d.range.end && d.range.end.line) || startLine);
    const endChar = Math.max(0, (d.range && d.range.end && d.range.end.character) || (startChar + 1));
    const sev = d.severity === 1
      ? vscode.DiagnosticSeverity.Error
      : d.severity === 2
        ? vscode.DiagnosticSeverity.Warning
        : d.severity === 3
          ? vscode.DiagnosticSeverity.Information
          : vscode.DiagnosticSeverity.Hint;
    const diag = new vscode.Diagnostic(new vscode.Range(startLine, startChar, endLine, endChar), d.message || '', sev);
    diag.source = sourceLabel;
    if (d.code !== undefined) diag.code = String(d.code);
    return diag;
  });

  const lspManager = new HdlLspManager({
    logger,
    onDiagnostics: (key, uriStr, diags) => {
      try {
        const uri = vscode.Uri.parse(uriStr);
        const label = key === 'vhdl' ? 'vhdl_ls' : (key === 'dslx' ? 'dslx_ls' : 'slang-server');
        lspDiagnostics.set(uri, toVscodeDiagnostics(diags, label));
      } catch (_) {}
    },
    onOwnershipChange: (key, isReady, serverName) => {
      if (logger) {
        logger.info(`External LSP ${serverName} (${key}) is now ${isReady ? 'ready' : 'inactive'}.`);
      }
    }
  });
  activeLspManager = lspManager;

  const startDslxLsp = async (extraSearchDir = '') => {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    if (!cfg.get('enableExternalLsp', true)) return;
    const cwd = primaryRoot || extraSearchDir || process.cwd();
    const rootUri = vscode.Uri.file(cwd).toString();
    const xlsTc = resolveXlsToolchain(cfg.get('xlsPath', '') || '');
    const dslxLsBin = resolveOptionalBin(cfg.get('dslxLsPath', '') || xlsTc.dslxLs, 'dslx_ls');
    if (!dslxLsBin) return;
    const dslxStdlib = cfg.get('dslxStdlibPath', '') || xlsTc.stdlibDir || '';
    const dslxArgs = [];
    if (dslxStdlib) dslxArgs.push(`--stdlib_path=${dslxStdlib}`);
    const searchPaths = [primaryRoot, extraSearchDir].filter(Boolean);
    if (searchPaths.length > 0) {
      dslxArgs.push(`--dslx_path=${[...new Set(searchPaths)].join(':')}`);
    }
    await lspManager.startServer('dslx', {
      command: dslxLsBin,
      args: dslxArgs,
      cwd,
      rootUri,
      env: getToolEnv()
    }).then(() => {
      lspManager.syncOpenDocuments(vscode.workspace.textDocuments);
    }).catch((err) => logger.warn(`dslx_ls did not start: ${err.message}`));
  };

  const ensureExternalLspForDoc = async (doc) => {
    if (!doc || !doc.uri || doc.uri.scheme !== 'file') return;
    const key = HdlLspManager.getKeyForLanguage(doc.languageId, doc.uri.fsPath);
    if (!key || lspManager.isLanguageServed(doc.languageId)) return;
    if (key === 'dslx') {
      await startDslxLsp(path.dirname(doc.uri.fsPath));
    }
  };

  const startExternalLspsIfEnabled = async () => {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    if (!cfg.get('enableExternalLsp', true) || !primaryRoot) return;
    const allSrc = projectManager.getProjectSourceFiles();
    const openDocs = vscode.workspace.textDocuments || [];
    const svFiles = allSrc.filter(f => !isVhdlFile(f) && !isDslxFile(f));
    const vhdlFiles = allSrc.filter(f => isVhdlFile(f));
    const dslxFiles = allSrc.filter(f => isDslxFile(f));
    const hasOpenDslx = openDocs.some(d => d && d.uri && d.uri.scheme === 'file' && isDslxFile(d.uri.fsPath));
    const stds = projectManager.getLanguageStandards();
    ensureLspConfigs({
      projectRoot: primaryRoot,
      svFiles,
      vhdlLibraries: vhdlFiles.length ? [{ name: 'work', files: vhdlFiles }] : [],
      vhdlStandard: stds.vhdl || '08',
      topModule: projectManager.getTopModule()
    });
    const rootUri = vscode.Uri.file(primaryRoot).toString();
    const slangServerBin = resolveOptionalBin(cfg.get('slangServerPath', ''), 'slang-server');
    if (slangServerBin && svFiles.length > 0) {
      await lspManager.startServer('sv', {
        command: slangServerBin,
        cwd: primaryRoot,
        rootUri,
        env: getToolEnv()
      }).then(() => {
        lspManager.syncOpenDocuments(openDocs);
      }).catch((err) => logger.warn(`slang-server did not start: ${err.message}`));
    }
    const vhdlLsBin = resolveOptionalBin(cfg.get('vhdlLsPath', ''), 'vhdl_ls');
    if (vhdlLsBin && vhdlFiles.length > 0) {
      await lspManager.startServer('vhdl', {
        command: vhdlLsBin,
        cwd: primaryRoot,
        rootUri,
        env: getToolEnv()
      }).then(() => {
        lspManager.syncOpenDocuments(openDocs);
      }).catch((err) => logger.warn(`vhdl_ls did not start: ${err.message}`));
    }
    if (dslxFiles.length > 0 || hasOpenDslx) {
      await startDslxLsp();
    }
  };

  const formatDocWithVerible = async (doc, range) => {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const bin = resolveOptionalBin(cfg.get('veribleFormatPath', ''), 'verible-verilog-format');
    if (!bin) return [];
    const opts = { stdinName: doc.uri.fsPath, cwd: path.dirname(doc.uri.fsPath), env: getToolEnv() };
    if (range) {
      opts.startLine = range.start.line + 1;
      opts.endLine = range.end.line + 1;
    }
    const formatted = await formatWithVerible(bin, doc.getText(), opts);
    if (formatted === doc.getText()) return [];
    const fullRange = new vscode.Range(
      0, 0,
      doc.lineCount - 1,
      doc.lineAt(doc.lineCount - 1).text.length
    );
    return [vscode.TextEdit.replace(fullRange, formatted)];
  };

  const veribleFmtProvider = vscode.languages && typeof vscode.languages.registerDocumentFormattingEditProvider === 'function'
    ? vscode.languages.registerDocumentFormattingEditProvider(['systemverilog', 'verilog'], {
        provideDocumentFormattingEdits: (doc) => formatDocWithVerible(doc, null).catch((err) => {
          logger.warn(`verible-verilog-format failed: ${err.message}`);
          return [];
        })
      })
    : { dispose: () => {} };

  const formatCmd = vscode.commands.registerCommand('rtlStudio.formatDocument', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || (editor.document.languageId !== 'systemverilog' && editor.document.languageId !== 'verilog')) {
      vscode.window.showInformationMessage('Open a SystemVerilog or Verilog file to format with Verible.');
      return;
    }
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const bin = resolveOptionalBin(cfg.get('veribleFormatPath', ''), 'verible-verilog-format');
    if (!bin) {
      const pick = await vscode.window.showWarningMessage(
        'verible-verilog-format not found. Run Install Dependencies / Install Verible or set rtlStudio.veribleFormatPath.',
        'Install Verible'
      );
      if (pick === 'Install Verible') {
        await vscode.commands.executeCommand('rtlStudio.installVerible');
      }
      return;
    }
    try {
      const sel = editor.selection && !editor.selection.isEmpty ? editor.selection : null;
      const edits = await formatDocWithVerible(editor.document, sel);
      if (edits.length > 0 && typeof editor.edit === 'function') {
        await editor.edit((eb) => {
          for (const e of edits) eb.replace(e.range, e.newText);
        });
      }
      logger.info(`Formatted ${path.basename(editor.document.uri.fsPath)} with verible-verilog-format.`);
    } catch (err) {
      vscode.window.showErrorMessage(`Verible format failed: ${err.message}`);
    }
  });

  const veribleLintCmd = vscode.commands.registerCommand('rtlStudio.veribleLint', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || (editor.document.languageId !== 'systemverilog' && editor.document.languageId !== 'verilog')) {
      vscode.window.showInformationMessage('Open a SystemVerilog or Verilog file to lint with Verible.');
      return;
    }
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const bin = resolveOptionalBin(cfg.get('veribleLintPath', ''), 'verible-verilog-lint');
    if (!bin) {
      const pick = await vscode.window.showWarningMessage(
        'verible-verilog-lint not found. Run Install Dependencies / Install Verible or set rtlStudio.veribleLintPath.',
        'Install Verible'
      );
      if (pick === 'Install Verible') {
        await vscode.commands.executeCommand('rtlStudio.installVerible');
      }
      return;
    }
    const filePath = editor.document.uri.fsPath;
    try {
      const { diagnostics } = await lintWithVerible(bin, [filePath], { cwd: path.dirname(filePath), env: getToolEnv() });
      const vsDiags = diagnostics.map((d) => {
        const sev = d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
        const msg = d.rule ? `${d.message} [${d.rule}]` : d.message;
        const diag = new vscode.Diagnostic(new vscode.Range(d.line, d.col, d.line, d.col + 1), msg, sev);
        diag.source = 'verible-verilog-lint';
        if (d.rule) diag.code = d.rule;
        return diag;
      });
      veribleDiagnostics.set(editor.document.uri, vsDiags);
      logger.info(`Verible lint finished for ${path.basename(filePath)}: ${vsDiags.length} issue(s).`);
      vscode.window.showInformationMessage(`Verible lint: ${vsDiags.length} issue(s) in ${path.basename(filePath)}.`);
    } catch (err) {
      vscode.window.showErrorMessage(`Verible lint failed: ${err.message}`);
    }
  });

  // --- v0.10.0 Track 2: Built-In Read-Only MCP Server (127.0.0.1) ---
  const buildMcpRouter = () => new McpRouter({
    serverVersion: '0.12.4',
    workspaceRoots: [primaryRoot, ...projectManager.getResolvedSourceFolders().map(sf => sf.absPath)].filter(Boolean),
    handlers: {
      rtl_list_projects: async () => ({
        activeProject: projectManager.activeProjectName,
        projects: projectManager.projects.map(p => ({
          name: p.name,
          topModule: p.topModule || '',
          sourceFolders: p.sourceFolders || [],
          libraryCount: (p.libraries || []).length
        })),
        indexedFiles: hdlIndex.fileData.size
      }),
      rtl_get_hierarchy: async (args = {}) => {
        const units = hierarchyProvider.getSearchableUnits();
        return {
          topModule: args.topModule || projectManager.getTopModule() || '',
          units: units.slice(0, 200)
        };
      },
      rtl_find_definition: async (args = {}) => {
        const sym = String(args.symbol || '').trim();
        const matches = hdlIndex.getAllSymbols().filter(s => s.name === sym);
        return { symbol: sym, matches: matches.slice(0, 50) };
      },
      rtl_find_references: async (args = {}) => {
        const sym = String(args.symbol || '').trim();
        const refs = typeof hdlIndex.findReferences === 'function' ? hdlIndex.findReferences(sym) : [];
        return { symbol: sym, references: refs.slice(0, args.limit || 50) };
      },
      rtl_list_symbols: async (args = {}) => {
        let syms = hdlIndex.getAllSymbols();
        if (args.file) {
          const target = path.resolve(args.file);
          syms = syms.filter(s => s.file && path.resolve(s.file) === target);
        }
        if (args.kind && args.kind !== 'all') {
          syms = syms.filter(s => s.kind === args.kind);
        }
        return { count: syms.length, symbols: syms.slice(0, 200) };
      },
      rtl_lint_project: async () => {
        if (vscode.window.activeTextEditor) {
          diagManager.scheduleLint(vscode.window.activeTextEditor.document, 10, { force: true });
        }
        return { triggered: true };
      },
      rtl_get_diagnostics: async (args = {}) => {
        const out = [];
        const col = diagManager.collection;
        if (col && typeof col.forEach === 'function') {
          col.forEach((uri, list) => {
            if (args.file && path.resolve(uri.fsPath) !== path.resolve(args.file)) return;
            for (const d of list || []) {
              const sev = d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning';
              if (args.severity && args.severity !== 'all' && args.severity !== sev) continue;
              out.push({
                file: uri.fsPath,
                line: (d.range && d.range.start ? d.range.start.line : 0) + 1,
                severity: sev,
                message: d.message,
                source: d.source || ''
              });
            }
          });
        }
        return { count: out.length, diagnostics: out.slice(0, args.limit || 100) };
      },
      rtl_get_schematic_summary: async (args = {}) => {
        const target = args.moduleName;
        if (currentGraph && (!target || currentGraph.moduleName === target)) {
          return {
            moduleName: currentGraph.moduleName,
            portCount: (currentGraph.topPorts || []).length,
            blockCount: (currentGraph.blocks || []).length,
            netCount: (currentGraph.nets || []).length,
            ports: (currentGraph.topPorts || []).slice(0, args.maxItems || 100),
            blocks: (currentGraph.blocks || []).slice(0, args.maxItems || 100).map(b => ({ id: b.id, name: b.displayName || b.name, type: b.type, isSubmodule: Boolean(b.isSubmodule), isBlackbox: Boolean(b.isBlackbox) }))
          };
        }
        return { moduleName: target, cached: false, message: 'Open the schematic for this module first to inspect its summary.' };
      },
      rtl_get_fsm_summary: async (args = {}) => {
        const filePath = args.file || (vscode.window.activeTextEditor ? vscode.window.activeTextEditor.document.uri.fsPath : '');
        if (!filePath || !fs.existsSync(filePath)) return { states: [], transitions: [], message: 'No HDL file specified.' };
        const text = fs.readFileSync(filePath, 'utf8');
        const fsm = extractFsm({ text, filePath, stateVar: args.fsmName || '' });
        return { moduleName: fsm.moduleName, stateVar: fsm.stateVar, states: fsm.states, transitions: fsm.transitions };
      },
      rtl_list_waveforms: async () => ({
        waveforms: projectManager.findWaveformFiles()
      })
    }
  });

  const startMcpServer = async () => {
    if (activeMcpServer) return activeMcpServer.getInfo();
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const server = new McpHttpServer({
      router: buildMcpRouter(),
      port: cfg.get('mcp.port', 0) || 0,
      requireAuth: Boolean(cfg.get('mcp.requireAuth', true)),
      workspaceRoot: primaryRoot
    });
    const info = await server.start();
    activeMcpServer = server;
    logger.info(`MCP server listening at ${info.url} (auth: ${info.authRequired ? 'Bearer' : 'disabled'})`);
    return info;
  };

  const stopMcpServer = async () => {
    if (!activeMcpServer) return;
    await activeMcpServer.stop();
    activeMcpServer = null;
    logger.info('MCP server stopped.');
  };

  const toggleMcpCmd = vscode.commands.registerCommand('rtlStudio.toggleMcpServer', async () => {
    try {
      if (activeMcpServer) {
        await stopMcpServer();
        vscode.window.showInformationMessage('RTLStudio MCP server stopped.');
      } else {
        const info = await startMcpServer();
        vscode.window.showInformationMessage(`RTLStudio MCP server running at ${info.url}`);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`MCP server error: ${err.message}`);
    }
  });

  const copyMcpConfigCmd = vscode.commands.registerCommand('rtlStudio.copyMcpConfig', async () => {
    try {
      const info = activeMcpServer ? activeMcpServer.getInfo() : await startMcpServer();
      const snippet = JSON.stringify({
        mcpServers: {
          'rtl-studio': {
            url: info.url,
            headers: info.authRequired ? { Authorization: `Bearer ${info.token}` } : {}
          }
        }
      }, null, 2);
      if (vscode.env && vscode.env.clipboard && typeof vscode.env.clipboard.writeText === 'function') {
        await vscode.env.clipboard.writeText(snippet);
      }
      vscode.window.showInformationMessage('Copied RTLStudio MCP client config to clipboard.');
    } catch (err) {
      vscode.window.showErrorMessage(`Could not copy MCP config: ${err.message}`);
    }
  });

  // --- v0.10.0 Track 3: VUnit, cocotb & WCP Waveform Integration ---
  const runVunitCmd = vscode.commands.registerCommand('rtlStudio.runVunitSuite', async () => {
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const projRoot = projectManager.getProjectRootDir() || primaryRoot;
    const runPy = projRoot ? path.join(projRoot, 'run.py') : '';
    if (!runPy || !fs.existsSync(runPy)) {
      vscode.window.showWarningMessage(`No VUnit run.py found in ${projRoot || 'workspace'}.`);
      return;
    }
    const pyBin = resolvePythonBinary(cfg.get('pythonPath', ''), projRoot);
    const outDir = path.join(projRoot, 'vunit_out');
    const xmlPath = path.join(outDir, 'xunit.xml');
    clearStaleXml(xmlPath);
    const args = buildVunitRunArgs({ runPyPath: runPy, outputPath: outDir, xunitXmlPath: xmlPath });
    setStatusBusy('Running VUnit suite…');
    logger.cmd(pyBin, args, projRoot);
    logger.show(true);
    try {
      await new Promise((resolve) => {
        const child = spawnManaged(pyBin, args, { cwd: projRoot, env: getToolEnv() });
        child.stdout.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          logger.raw(text);
          for (const line of text.split(/\r?\n/)) {
            const ev = parseVunitStdoutLine(line);
            if (ev) logger.info(`VUnit ${ev.passed ? 'PASS' : 'FAIL'}: ${ev.name} (${ev.durationSec}s)`);
          }
        });
        child.stderr.on('data', (chunk) => logger.raw(chunk.toString('utf8')));
        child.on('close', () => resolve());
        child.on('error', (err) => { logger.error(`VUnit failed to start: ${err.message}`); resolve(); });
      });
      if (fs.existsSync(xmlPath)) {
        const summary = parseJunitXml(fs.readFileSync(xmlPath, 'utf8'));
        logger.info(`VUnit summary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed, ${summary.skipped} skipped.`);
        vscode.window.showInformationMessage(`VUnit: ${summary.passed}/${summary.total} passed (${summary.failed} failed).`);
      }
    } finally {
      setStatusReady(hdlIndex);
    }
  });

  const runCocotbCmd = vscode.commands.registerCommand('rtlStudio.runCocotbSuite', async () => {
    const projRoot = projectManager.getProjectRootDir() || primaryRoot;
    const makefilePath = projRoot ? path.join(projRoot, 'Makefile') : '';
    if (!makefilePath || !fs.existsSync(makefilePath)) {
      vscode.window.showWarningMessage(`No cocotb Makefile found in ${projRoot || 'workspace'}.`);
      return;
    }
    const meta = parseCocotbMakefile(fs.readFileSync(makefilePath, 'utf8'));
    if (!meta) {
      vscode.window.showWarningMessage(`${makefilePath} does not appear to be a cocotb Makefile.`);
      return;
    }
    const xmlPath = path.join(projRoot, 'results.xml');
    clearStaleXml(xmlPath);
    const args = buildCocotbMakeArgs({ sim: meta.sim || 'verilator', generateWaveform: false, resultsXml: xmlPath });
    setStatusBusy('Running cocotb suite…');
    logger.cmd('make', args, projRoot);
    logger.show(true);
    try {
      await new Promise((resolve) => {
        const child = spawnManaged('make', args, { cwd: projRoot, env: getToolEnv() });
        child.stdout.on('data', (chunk) => logger.raw(chunk.toString('utf8')));
        child.stderr.on('data', (chunk) => logger.raw(chunk.toString('utf8')));
        child.on('close', () => resolve());
        child.on('error', (err) => { logger.error(`cocotb make failed to start: ${err.message}`); resolve(); });
      });
      if (fs.existsSync(xmlPath)) {
        const summary = parseJunitXml(fs.readFileSync(xmlPath, 'utf8'));
        logger.info(`cocotb summary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed, ${summary.skipped} skipped.`);
        vscode.window.showInformationMessage(`cocotb: ${summary.passed}/${summary.total} passed (${summary.failed} failed).`);
      }
    } finally {
      setStatusReady(hdlIndex);
    }
  });

  const sendSignalToWaveCmd = vscode.commands.registerCommand('rtlStudio.sendSignalToWaveform', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('Place the cursor on an HDL signal first.');
      return;
    }
    const wr = editor.document.getWordRangeAtPosition(editor.selection.active, /[A-Za-z_][A-Za-z0-9_$]*/);
    const sigName = wr ? editor.document.getText(wr) : '';
    if (!sigName) {
      vscode.window.showWarningMessage('Could not determine signal name under cursor.');
      return;
    }
    const cfg = vscode.workspace.getConfiguration('rtlStudio');
    const port = cfg.get('wcpPort', 0) || 0;
    if (!port) {
      vscode.window.showWarningMessage('Set rtlStudio.wcpPort to your Surfer/VaporView WCP TCP port first.');
      return;
    }
    try {
      if (!activeWcpClient || !activeWcpClient.isConnected() || activeWcpClient.port !== port) {
        if (activeWcpClient) activeWcpClient.close();
        activeWcpClient = new WcpClient({ port });
        await activeWcpClient.connect();
      }
      const modName = extractModuleName(editor.document.uri.fsPath) || '';
      const candidates = buildWaveSignalCandidates({
        signalName: sigName,
        moduleName: modName,
        topModule: projectManager.getTopModule() || ''
      });
      await activeWcpClient.addVariables(candidates);
      vscode.window.showInformationMessage(`Sent '${sigName}' to waveform viewer via WCP (port ${port}).`);
    } catch (err) {
      vscode.window.showErrorMessage(`WCP send failed: ${err.message}`);
    }
  });

  context.subscriptions.push(
    lspDiagnostics,
    veribleDiagnostics,
    veribleFmtProvider,
    formatCmd,
    veribleLintCmd,
    toggleMcpCmd,
    copyMcpConfigCmd,
    runVunitCmd,
    runCocotbCmd,
    sendSignalToWaveCmd,
    statusBarItem,
    outputChannel,
    openCmd,
    viewInDiagramCmd,
    refreshHierCmd,
    setHierTopCmd,
    clearHierTopCmd,
    searchHierCmd,
    openHierSchematicCmd,
    projectsView,
    filesView,
    treeView,
    watchersView,
    tasksView,
    testbenchesView,
    tbOutputView,
    configViewReg,
    ...studioCmds,
    diagManager,
    onOpenSub,
    onChangeSub,
    onSaveSub,
    onCloseSub,
    watcher
  );

  // 3. Migrate legacy rtlSchematic.* settings to rtlStudio.*, then kick off non-blocking background work
  migrateLegacySettings(logger).then((count) => {
    if (count > 0) {
      captureSettingsIntoFile(projectManager);
      configProvider.refresh();
    }
  }).catch(() => {});
  runBackgroundIndex().then(() => {
    if (vscode.window.activeTextEditor) {
      diagManager.scheduleLint(vscode.window.activeTextEditor.document, 300, { isOpenEvent: true });
    }
    promptToolchainSetupIfNeeded(context, {
      getYosysPath,
      logger,
      onConfigured: async () => {
        captureSettingsIntoFile(projectManager);
        configProvider.refresh();
        await runBackgroundIndex();
      }
    }).catch((err) => {
      if (logger) logger.error(`Toolchain setup check failed: ${err.message}`);
    });
    startExternalLspsIfEnabled().catch((err) => {
      if (logger) logger.warn(`External LSP startup skipped: ${err.message}`);
    });
    if (vscode.workspace.getConfiguration('rtlStudio').get('mcp.enabled', false)) {
      startMcpServer().catch((err) => {
        if (logger) logger.warn(`MCP server auto-start failed: ${err.message}`);
      });
    }
    checkForUpdates(context, { logger }).catch((err) => {
      if (logger) logger.warn(`Background update check failed: ${err.message}`);
    });
  });
}

function deactivate() {
  if (highlightDecoration) {
    highlightDecoration.dispose();
  }
  if (activeLspManager) {
    activeLspManager.stopAll().catch(() => {});
    activeLspManager = null;
  }
  if (activeMcpServer) {
    activeMcpServer.stop().catch(() => {});
    activeMcpServer = null;
  }
  if (activeWcpClient) {
    activeWcpClient.close();
    activeWcpClient = null;
  }
}

module.exports = { activate, deactivate, captureSettingsIntoFile, readConfiguredValue, migrateLegacySettings, getToolArgs };
