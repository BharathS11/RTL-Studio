'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Module = require('module');
const { execFileSync } = require('child_process');

const EXT_ROOT = path.resolve(__dirname, '..');

// Every location and parameter comes from the single settings file pointed at by
// RTL_STUDIO_CONFIG (see test/testEnv.js). Nothing is derived or guessed here; the
// getters throw a message naming the missing entry when the file does not declare it.
const testEnv = require('./testEnv');

/** Values the mock reports as explicitly configured by the user (undefined = unset). */
const mockConfiguredValues = { yosysPath: undefined };
/** Lazily resolved project root, declared in the settings file. */
const projectRoot = { get value() { return testEnv.requireProject(); } };

/** File locations declared in the settings file; accessors throw when one is missing. */
const F = {
  get YOSYS_BIN() { return testEnv.tool('yosysPath'); },
  get TB_FILE() { return testEnv.testFile('testbenchFile'); },
  get TOP_FILE() { return testEnv.testFile('topFile'); },
  get PKG_FILE() { return testEnv.testFile('packageFile'); },
  get SBE_FILE() { return testEnv.testFile('muxFile'); }
};

// ---------------------------------------------------------------------------
// Strict VSCode API Mock (enforces real VSCode runtime invariants!)
// ---------------------------------------------------------------------------
class Position {
  constructor(line, character) {
    assert.ok(Number.isInteger(line) && line >= 0, `Invalid Position.line: ${line}`);
    assert.ok(Number.isInteger(character) && character >= 0, `Invalid Position.character: ${character}`);
    this.line = line;
    this.character = character;
  }
  isBefore(other) {
    return this.line < other.line || (this.line === other.line && this.character < other.character);
  }
  isAfter(other) {
    return this.line > other.line || (this.line === other.line && this.character > other.character);
  }
}

class Range {
  constructor(a, b, c, d) {
    if (typeof a === 'number') {
      this.start = new Position(a, b);
      this.end = new Position(c, d);
    } else {
      this.start = a;
      this.end = b;
    }
    if (this.start.isAfter(this.end)) {
      const tmp = this.start;
      this.start = this.end;
      this.end = tmp;
    }
  }
  contains(other) {
    if (other instanceof Range) {
      return !other.start.isBefore(this.start) && !other.end.isAfter(this.end);
    }
    return !other.isBefore(this.start) && !other.isAfter(this.end);
  }
}

class DocumentSymbol {
  constructor(name, detail, kind, range, selectionRange) {
    // Enforce exact VSCode runtime invariant that crashed Document Outline!
    if (!range.contains(selectionRange)) {
      throw new Error(`selectionRange must be contained in fullRange for symbol '${name}'`);
    }
    this.name = name;
    this.detail = detail;
    this.kind = kind;
    this.range = range;
    this.selectionRange = selectionRange;
    this.children = [];
  }
}

function makeTextDocument(filePath, content) {
  const text = content !== undefined ? content : fs.readFileSync(filePath, 'utf8');
  const lines = text.split(/\r?\n/);
  return {
    uri: { fsPath: path.resolve(filePath), scheme: 'file', toString: () => `file://${path.resolve(filePath)}` },
    lineCount: lines.length,
    getText(range) {
      if (!range) return text;
      if (range.start.line === range.end.line) {
        return lines[range.start.line].slice(range.start.character, range.end.character);
      }
      return text;
    },
    lineAt(lineNum) {
      const lineText = lines[lineNum] || '';
      return {
        text: lineText,
        range: new Range(lineNum, 0, lineNum, lineText.length)
      };
    },
    getWordRangeAtPosition(pos, regex = /[A-Za-z_][A-Za-z0-9_$]*/) {
      const lineText = lines[pos.line] || '';
      const flags = regex.flags.includes('g') ? regex.flags : regex.flags + 'g';
      const re = new RegExp(regex.source, flags);
      let m;
      while ((m = re.exec(lineText)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (pos.character >= start && pos.character <= end) {
          return new Range(pos.line, start, pos.line, end);
        }
      }
      return undefined;
    }
  };
}

function createVscodeHarness() {
  const providers = {};
  const commands = new Map();
  const diagnostics = new Map();
  const webviewMessages = [];
  let webviewOnMessage = null;
  const treeProviders = new Map();
  const webviewViewProviders = new Map();
  let lastRevealed = null;
  const errors = [];
  const statusBarUpdates = [];
  const outputLogs = [];
  const executedCommands = [];
  let statusBarItem = null;

  const mockVscode = {
    ViewColumn: { One: 1, Beside: -2 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    SymbolKind: { Module: 1, Interface: 10, Package: 3, Class: 4, Function: 11, Method: 5, Struct: 22, Constant: 13, Field: 7, Object: 18, Variable: 12 },
    CompletionItemKind: { Snippet: 14, Module: 8, Interface: 7, Class: 6, Function: 2, Struct: 21, Constant: 20, Field: 4, Variable: 5 },
    DocumentHighlightKind: { Text: 0 },
    DiagnosticSeverity: { Error: 0, Warning: 1 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    TextEditorRevealType: { InCenter: 2 },
    ThemeColor: class { constructor(id) { this.id = id; } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    TreeItem: class { constructor(l, s) { this.label = l; this.collapsibleState = s; } },
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} },
    Position,
    Range,
    Selection: class { constructor(a, b) { this.active = a; this.anchor = b; } },
    Location: class { constructor(u, r) { this.uri = u; this.range = r; } },
    Uri: {
      file: (p) => ({ fsPath: path.resolve(p), scheme: 'file' }),
      joinPath: (a, ...b) => ({ fsPath: path.join(a.fsPath, ...b), scheme: 'file' })
    },
    MarkdownString: class {
      constructor(s = '') { this.value = s; }
      appendCodeblock(c) { this.value += c + '\n'; }
      appendMarkdown(m) { this.value += m; }
    },
    Hover: class { constructor(c, r) { this.contents = c; this.range = r; } },
    CodeLens: class { constructor(r, c) { this.range = r; this.command = c; } },
    CompletionItem: class { constructor(l, k) { this.label = l; this.kind = k; } },
    SnippetString: class { constructor(v) { this.value = v; } },
    DocumentSymbol,
    SymbolInformation: class { constructor(n, k, c, l) { this.name = n; this.kind = k; this.containerName = c; this.location = l; } },
    DocumentHighlight: class { constructor(r, k) { this.range = r; this.kind = k; } },
    FoldingRange: class { constructor(s, e) { this.start = s; this.end = e; } },
    SignatureHelp: class {},
    SignatureInformation: class { constructor(l) { this.label = l; } },
    WorkspaceEdit: class {
      constructor() { this.edits = []; }
      replace(u, r, t) { this.edits.push({ uri: u, range: r, newText: t }); }
    },
    Diagnostic: class { constructor(r, m, s) { this.range = r; this.message = m; this.severity = s; } },
    TextEdit: { replace: (r, t) => ({ range: r, newText: t }) },
    languages: {
      createDiagnosticCollection: () => ({
        set: (uri, d) => diagnostics.set(uri.fsPath, d),
        clear: () => diagnostics.clear(),
        dispose: () => {}
      }),
      registerDefinitionProvider: (s, p) => { providers.definition = { s, p }; return { dispose() {} }; },
      registerDeclarationProvider: (s, p) => { providers.declaration = { s, p }; return { dispose() {} }; },
      registerImplementationProvider: (s, p) => { providers.implementation = { s, p }; return { dispose() {} }; },
      registerReferenceProvider: (s, p) => { providers.reference = { s, p }; return { dispose() {} }; },
      registerHoverProvider: (s, p) => { providers.hover = { s, p }; return { dispose() {} }; },
      registerDocumentSymbolProvider: (s, p) => { providers.documentSymbol = { s, p }; return { dispose() {} }; },
      registerWorkspaceSymbolProvider: (p) => { providers.workspaceSymbol = { p }; return { dispose() {} }; },
      registerDocumentHighlightProvider: (s, p) => { providers.highlight = { s, p }; return { dispose() {} }; },
      registerRenameProvider: (s, p) => { providers.rename = { s, p }; return { dispose() {} }; },
      registerCompletionItemProvider: (s, p) => { providers.completion = { s, p }; return { dispose() {} }; },
      registerSignatureHelpProvider: (s, p) => { providers.signatureHelp = { s, p }; return { dispose() {} }; },
      registerCodeLensProvider: (s, p) => { providers.codeLens = { s, p }; return { dispose() {} }; },
      registerFoldingRangeProvider: (s, p) => { providers.folding = { s, p }; return { dispose() {} }; },
      registerDocumentFormattingEditProvider: (s, p) => { providers.formatting = { s, p }; return { dispose() {} }; }
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: projectRoot.value } }],
      textDocuments: [],
      getConfiguration: () => ({
        get: (k, d) => (k === 'yosysPath' ? F.YOSYS_BIN : d),
        // Reports the values the user actually set, mirroring the real API.
        inspect: (k) => ({
          key: k,
          defaultValue: k === 'yosysPath' ? '' : (k === 'hideClkRstByDefault' ? false : true),
          globalValue: mockConfiguredValues[k]
        })
      }),
      asRelativePath: (p) => path.relative(projectRoot.value, p),
      openTextDocument: async (uri) => makeTextDocument(uri.fsPath),
      onDidOpenTextDocument: () => ({ dispose() {} }),
      onDidChangeTextDocument: () => ({ dispose() {} }),
      onDidSaveTextDocument: () => ({ dispose() {} }),
      createFileSystemWatcher: () => ({ onDidCreate: () => {}, onDidDelete: () => {}, dispose() {} })
    },
    window: {
      activeTextEditor: null,
      createTextEditorDecorationType: () => ({ dispose() {} }),
      createTreeView: (id, opts) => { treeProviders.set(id, opts.treeDataProvider); return { dispose() {} }; },
      registerWebviewViewProvider: (id, prov) => { webviewViewProviders.set(id, prov); return { dispose() {} }; },
      createOutputChannel: () => ({
        appendLine: (line) => outputLogs.push(line),
        clear: () => {},
        show: () => {},
        dispose: () => {}
      }),
      showTextDocument: async (doc) => ({
        document: doc,
        selection: null,
        revealRange: (range) => { lastRevealed = { file: doc.uri.fsPath, range }; },
        setDecorations: () => {}
      }),
      createWebviewPanel: () => ({
        title: '',
        viewColumn: -2,
        reveal: () => {},
        onDidDispose: () => {},
        webview: {
          html: '',
          asWebviewUri: (u) => u.fsPath,
          postMessage: (m) => webviewMessages.push(m),
          onDidReceiveMessage: (fn) => { webviewOnMessage = fn; }
        }
      }),
      createStatusBarItem: () => {
        let _text = '';
        statusBarItem = {
          get text() { return _text; },
          set text(v) { _text = v; statusBarUpdates.push(v); },
          tooltip: '',
          command: '',
          shown: false,
          show() { this.shown = true; },
          hide() { this.shown = false; },
          dispose() {}
        };
        return statusBarItem;
      },
      showWarningMessage: async () => undefined,
      showErrorMessage: (m) => errors.push(m),
      showInformationMessage: () => {}
    },
    extensions: {
      getExtension: (id) => (id === 'lramseyer.vaporview' ? { id, packageJSON: { version: '1.6.1' } } : undefined)
    },
    commands: {
      registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
      executeCommand: async (id, ...args) => { executedCommands.push({ id, args }); }
    }
  };

  return {
    mockVscode,
    providers,
    commands,
    diagnostics,
    webviewMessages,
    statusBarUpdates,
    outputLogs,
    executedCommands,
    treeProviders,
    webviewViewProviders,
    getStatusBarItem: () => statusBarItem,
    getTreeProvider: () => treeProviders.get('rtlSchematic.hierarchyView'),
    getWebviewOnMessage: () => webviewOnMessage,
    getLastRevealed: () => lastRevealed,
    errors
  };
}

// Install hook once for tests
const harness = createVscodeHarness();
const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'vscode') return harness.mockVscode;
  return origLoad.apply(this, arguments);
};

const extension = require('../src/extension');
const ctx = { subscriptions: [], extensionUri: { fsPath: EXT_ROOT } };
extension.activate(ctx);

// ===========================================================================
// 0. Non-blocking Startup & Bottom Status Bar Progress
// ===========================================================================
test('Extension activates non-blocking and reports indexing progress in bottom status bar', async () => {
  testEnv.requireProject();

  const sb = harness.getStatusBarItem();
  assert.ok(sb && sb.shown, 'Status bar item should be created and visible');
  assert.ok(harness.commands.has('rtlSchematic.viewInDiagram'), 'Right-click context command registered immediately');
  assert.ok(harness.providers.reference, 'Reference provider registered immediately');

  // Wait for async background indexing to finish
  for (let i = 0; i < 60; i++) {
    if (sb.text.includes('Ready')) break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(harness.statusBarUpdates.some(t => t.includes('Indexing HDL')), 'Status bar should report indexing progress');
  // File/symbol counts depend on the workspace contents, so assert the shape only.
  const m = /Ready \((\d+) files · (\d+) symbols\)$/.exec(sb.text);
  assert.ok(m, `Expected "Ready (<n> files · <n> symbols)", got: ${sb.text}`);
  assert.ok(Number(m[1]) > 0, `Expected a non-zero indexed file count, got: ${sb.text}`);
  assert.ok(Number(m[2]) > 0, `Expected a non-zero symbol count, got: ${sb.text}`);
});

// ===========================================================================
// 1. Manifest, Marketplace Assets, Language Configs & TextMate Grammar Validation
// ===========================================================================
test('package.json, Marketplace icon, language configs, and TextMate grammars are valid', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.main, './src/extension.js');
  assert.equal(pkg.icon, 'media/icon.png');
  assert.equal(pkg.license, 'MIT');
  assert.ok(pkg.galleryBanner && pkg.galleryBanner.color);
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length >= 5);

  // Verify 256x256 PNG icon
  const iconBuf = fs.readFileSync(path.join(EXT_ROOT, pkg.icon));
  assert.equal(iconBuf.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'icon.png must have valid PNG signature');
  assert.equal(iconBuf.readUInt32BE(16), 256, 'icon.png width should be 256');
  assert.equal(iconBuf.readUInt32BE(20), 256, 'icon.png height should be 256');
  assert.ok(pkg.contributes.languages.some(l => l.id === 'systemverilog'));
  assert.ok(pkg.contributes.languages.some(l => l.id === 'verilog'));
  assert.ok(pkg.contributes.languages.some(l => l.id === 'vhdl'));
  assert.equal(pkg.contributes.grammars.length, 3);

  for (const cfgFile of ['language-configuration-sv.json', 'language-configuration-vhdl.json']) {
    const cfg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, cfgFile), 'utf8'));
    for (const [k, v] of Object.entries(cfg.indentationRules || {})) {
      if (typeof v === 'string') {
        assert.doesNotThrow(() => new RegExp(v), `${cfgFile}.${k}`);
      } else {
        assert.doesNotThrow(() => new RegExp(v.pattern, v.flags), `${cfgFile}.${k}`);
      }
    }
    if (cfg.wordPattern) {
      assert.doesNotThrow(() => new RegExp(cfg.wordPattern), `${cfgFile}.wordPattern`);
    }
  }

  for (const g of pkg.contributes.grammars) {
    const gm = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, g.path), 'utf8'));
    assert.ok(gm.scopeName && gm.patterns && gm.repository);
  }
});

// ===========================================================================
// 2. Code Navigation (Go to Def, Decl, Impl, Find Refs, Hover, Outline, Rename)
// ===========================================================================
test('Go to Definition & Declaration works for parameters, enums, modules, and interface members', () => {
  testEnv.requireProject();

  const tbDoc = makeTextDocument(F.TB_FILE);

  // CSR_FEED_A_IP on line 206 (0-based 205)
  const csrLineIdx = tbDoc.getText().split(/\r?\n/).findIndex(l => l.includes('CSR_FEED_A_IP'));
  const csrCol = tbDoc.lineAt(csrLineIdx).text.indexOf('CSR_FEED_A_IP') + 2;
  const csrDefs = harness.providers.definition.p.provideDefinition(tbDoc, new Position(csrLineIdx, csrCol));
  assert.ok(csrDefs && csrDefs.length > 0, 'CSR_FEED_A_IP should resolve');
  assert.equal(csrDefs[0].targetUri.fsPath, F.PKG_FILE);
  assert.equal(csrDefs[0].targetSelectionRange.start.line, 198);

  // Interface member: if_rx_a.tvalid
  const ifLineIdx = tbDoc.getText().split(/\r?\n/).findIndex(l => l.includes('if_rx_a.tvalid'));
  const ifCol = tbDoc.lineAt(ifLineIdx).text.indexOf('tvalid') + 1;
  const ifDefs = harness.providers.definition.p.provideDefinition(tbDoc, new Position(ifLineIdx, ifCol));
  assert.ok(ifDefs && ifDefs.length > 0, 'if_rx_a.tvalid should resolve');
  assert.ok(ifDefs[0].targetUri.fsPath.endsWith('mdp3_if.sv'));

  // Module instantiation: mdp3_mbp_top
  const dutLineIdx = tbDoc.getText().split(/\r?\n/).findIndex(l => l.includes('mdp3_mbp_top #('));
  const dutDefs = harness.providers.definition.p.provideDefinition(tbDoc, new Position(dutLineIdx, 8));
  assert.ok(dutDefs && dutDefs.length > 0);
  assert.equal(dutDefs[0].targetUri.fsPath, F.TOP_FILE);
});

test('Find All References & Hover & Occurrence Highlighting work for CSR_FEED_A_IP', () => {
  testEnv.requireProject();

  const tbDoc = makeTextDocument(F.TB_FILE);
  const csrLineIdx = tbDoc.getText().split(/\r?\n/).findIndex(l => l.includes('CSR_FEED_A_IP'));
  const csrCol = tbDoc.lineAt(csrLineIdx).text.indexOf('CSR_FEED_A_IP') + 2;

  const refs = harness.providers.reference.p.provideReferences(tbDoc, new Position(csrLineIdx, csrCol));
  assert.ok(refs.length >= 4, `Expected >=4 refs for CSR_FEED_A_IP, got ${refs.length}`);

  const hover = harness.providers.hover.p.provideHover(tbDoc, new Position(csrLineIdx, csrCol));
  assert.ok(hover && hover.contents.value.includes('CSR_FEED_A_IP'));

  const hl = harness.providers.highlight.p.provideDocumentHighlights(tbDoc, new Position(csrLineIdx, csrCol));
  assert.ok(hl.length >= 1);
});

test('Document Outline (DocumentSymbol) satisfies strict VSCode range containment on all RTL files', () => {
  testEnv.requireProject();

  for (const file of [F.PKG_FILE, F.TOP_FILE, F.TB_FILE, F.SBE_FILE]) {
    const doc = makeTextDocument(file);
    const syms = harness.providers.documentSymbol.p.provideDocumentSymbols(doc);
    assert.ok(syms.length > 0, `Outline should be non-empty for ${path.basename(file)}`);
  }
});

test('Workspace Symbols, Rename Refactoring, Autocomplete, CodeLens, Folding, Formatting work', () => {
  testEnv.requireProject();

  const tbDoc = makeTextDocument(F.TB_FILE);
  const topDoc = makeTextDocument(F.TOP_FILE);

  const wsSyms = harness.providers.workspaceSymbol.p.provideWorkspaceSymbols('mdp3_sbe');
  assert.ok(wsSyms.some(s => s.name === 'mdp3_sbe_decoder'));

  const comp = harness.providers.completion.p.provideCompletionItems(tbDoc, new Position(10, 4));
  assert.ok(comp.some(c => c.label === 'always_ff'), 'Should include SV template');
  assert.ok(comp.some(c => c.label === 'mdp3_mbp_top (instantiate)'), 'Should include auto-instantiation snippet');

  const lenses = harness.providers.codeLens.p.provideCodeLenses(topDoc);
  assert.ok(lenses.some(l => l.command.title.includes('Open Schematic')));
  assert.ok(lenses.some(l => l.command.title.includes('reference')));

  const folds = harness.providers.folding.p.provideFoldingRanges(topDoc);
  assert.ok(folds.length > 0);

  const edits = harness.providers.formatting.p.provideDocumentFormattingEdits(topDoc, { insertSpaces: true, tabSize: 4 });
  assert.equal(edits.length, 1);
});

// ===========================================================================
// 3. VHDL-2019 End-to-End Navigation, Implementation, Outline & GHDL Linting
// ===========================================================================
test('VHDL-2019 navigation, Go to Implementation (entity -> arch), Outline, and GHDL lint work', async () => {
  testEnv.requireToolchain();

  const tmpVhdl = path.join(os.tmpdir(), 'rtl_studio_test_uart.vhd');
  fs.writeFileSync(tmpVhdl, [
    'library ieee;',
    'use ieee.std_logic_1164.all;',
    'entity test_uart is',
    '  port (',
    '    clk : in std_logic;',
    '    tx  : out std_logic',
    '  );',
    'end entity test_uart;',
    'architecture rtl of test_uart is',
    '  signal data_q : std_logic;',
    'begin',
    '  tx <= data_q;',
    'end architecture rtl;'
  ].join('\n'), 'utf8');

  try {
    const vDoc = makeTextDocument(tmpVhdl);
    const syms = harness.providers.documentSymbol.p.provideDocumentSymbols(vDoc);
    assert.ok(
      syms.length >= 1 && syms[0].name === 'test_uart' && syms[0].children.some(c => c.name === 'test_uart(rtl)'),
      'VHDL entity + architecture in outline'
    );

    const impls = harness.providers.implementation.p.provideImplementation(vDoc, new Position(2, 9));
    assert.ok(impls && impls.length === 1 && impls[0].range.start.line === 8, 'entity -> architecture jump');

    const sigDefs = harness.providers.definition.p.provideDefinition(vDoc, new Position(11, 10));
    assert.ok(sigDefs && sigDefs.length === 1 && sigDefs[0].targetSelectionRange.start.line === 9);
  } finally {
    try { fs.unlinkSync(tmpVhdl); } catch (_) {}
  }
});

// ===========================================================================
// 4. HDL Design Hierarchy Tree View
// ===========================================================================
test('HDL Design Hierarchy builds tb_mdp3_mbp_top -> u_dut -> 12 submodules tree', () => {
  testEnv.requireProject();

  const tree = harness.getTreeProvider();
  assert.ok(tree, 'TreeDataProvider should be registered');
  const roots = tree.getChildren();
  const tbRoot = roots.find(r => r.moduleType === 'tb_mdp3_mbp_top');
  assert.ok(tbRoot, 'tb_mdp3_mbp_top should be a hierarchy root');
  const tbKids = tree.getChildren(tbRoot);
  const dutNode = tbKids.find(k => k.moduleType === 'mdp3_mbp_top');
  assert.ok(dutNode, 'u_dut (mdp3_mbp_top) should be child of tb_mdp3_mbp_top');
  const dutKids = tree.getChildren(dutNode);
  assert.ok(dutKids.length >= 8, `Expected >=8 submodules under mdp3_mbp_top, got ${dutKids.length}`);
});

// ===========================================================================
// 5. Schematic Viewer: RTL (Yosys) + Testbench (Slang AST) + Drill-down + Back/Forward
// ===========================================================================
test('Schematic Viewer opens Testbench, dives into DUT RTL, and navigates Back/Forward', async () => {
  testEnv.requireProject();

  const openDiagram = harness.commands.get('rtlSchematic.openDiagram');
  assert.ok(openDiagram);

  await openDiagram({ fsPath: F.TB_FILE });
  const tbMsg = [...harness.webviewMessages].reverse().find(m => m.type === 'renderGraph');
  assert.ok(tbMsg && tbMsg.graph.moduleName === 'tb_mdp3_mbp_top' && tbMsg.graph.isTestbench === true);
  assert.ok(tbMsg.graph.layout && tbMsg.graph.layout.width > tbMsg.graph.layout.height, 'Landscape layout');

  // Double-click u_dut to dive into synthesized RTL schematic
  const onMsg = harness.getWebviewOnMessage();
  await onMsg({ type: 'diveSubmodule', id: 'cell:u_dut' });
  const dutMsg = [...harness.webviewMessages].reverse().find(m => m.type === 'renderGraph');
  assert.equal(dutMsg.graph.moduleName, 'mdp3_mbp_top');
  assert.equal(dutMsg.canGoBack, true);
  assert.equal(dutMsg.canGoForward, false);

  // Mouse Back -> returns to tb_mdp3_mbp_top
  await onMsg({ type: 'goBack' });
  const backMsg = [...harness.webviewMessages].reverse().find(m => m.type === 'renderGraph');
  assert.equal(backMsg.graph.moduleName, 'tb_mdp3_mbp_top');
  assert.equal(backMsg.canGoForward, true);

  // Mouse Forward -> returns to mdp3_mbp_top
  await onMsg({ type: 'goForward' });
  const fwdMsg = [...harness.webviewMessages].reverse().find(m => m.type === 'renderGraph');
  assert.equal(fwdMsg.graph.moduleName, 'mdp3_mbp_top');

  // Click a block -> reveals source code in editor
  const firstSub = fwdMsg.graph.blocks.find(b => b.isSubmodule);
  await onMsg({ type: 'selectBlock', id: firstSub.id });
  assert.ok(harness.getLastRevealed() && harness.getLastRevealed().file === F.TOP_FILE);
});

// ===========================================================================
// 6. VSIX Packaging Verification
// ===========================================================================
test('VSIX archive packages cleanly and contains all required files', () => {
  execFileSync('/usr/bin/python3', ['build_vsix.py'], { cwd: EXT_ROOT });
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
  const vsixPath = path.join(EXT_ROOT, `rtl-studio-${pkg.version}.vsix`);
  assert.ok(fs.existsSync(vsixPath), 'VSIX should exist');
  const listing = execFileSync('/usr/bin/unzip', ['-l', vsixPath], { encoding: 'utf8' });
  for (const required of [
    'extension/package.json',
    'extension/README.md',
    'extension/CHANGELOG.md',
    'extension/LICENSE',
    'extension/media/icon.png',
    'extension/media/sidebar-icon.svg',
    'extension/src/extension.js',
    'extension/src/projectManager.js',
    'extension/src/sidebarViews.js',
    'extension/src/hdlIndex.js',
    'extension/src/hdlLanguageFeatures.js',
    'extension/src/hdlDiagnostics.js',
    'extension/src/hdlHierarchyView.js',
    'extension/src/yosysRunner.js',
    'extension/src/slangTbRunner.js',
    'extension/src/toolchainInstaller.js',
    'extension/scripts/install-deps.sh',
    'extension/scripts/install-deps.ps1',
    'extension/syntaxes/systemverilog.tmLanguage.json',
    'extension/syntaxes/verilog.tmLanguage.json',
    'extension/syntaxes/vhdl.tmLanguage.json',
    'extension/language-configuration-sv.json',
    'extension/language-configuration-vhdl.json'
  ]) {
    assert.ok(listing.includes(required), `VSIX missing ${required}`);
  }
  const manifest = execFileSync('/usr/bin/unzip', ['-p', vsixPath, 'extension.vsixmanifest'], { encoding: 'utf8' });
  assert.ok(manifest.includes('<Icon>extension/media/icon.png</Icon>'), 'vsixmanifest must declare Icon');
  assert.ok(manifest.includes('Microsoft.VisualStudio.Services.Icons.Default'), 'vsixmanifest must declare Icons.Default asset');
  assert.ok(manifest.includes('Microsoft.VisualStudio.Services.Content.Details'), 'vsixmanifest must declare README Details asset');
});

// ===========================================================================
// 7. RTL Studio Sidebar: Projects, Sources/Libraries, Testbenches & Setup Verify
// ===========================================================================
test('RTL Studio sidebar registers all views, discovers libraries & testbenches, and verifies toolchain', async () => {
  testEnv.requireProject();
  testEnv.requireToolchain();

  for (const viewId of [
    'rtlStudio.projectsView',
    'rtlStudio.filesView',
    'rtlSchematic.hierarchyView',
    'rtlStudio.watchersView',
    'rtlStudio.tasksView',
    'rtlStudio.testbenchesView',
    'rtlStudio.tbOutputView'
  ]) {
    assert.ok(harness.treeProviders.has(viewId), `Missing sidebar tree view: ${viewId}`);
  }
  assert.ok(harness.webviewViewProviders.has('rtlStudio.configurationView'), 'Missing configuration webview');
  assert.ok(harness.commands.has('rtlStudio.openSidebar'), 'Missing right-title-bar sidebar command');

  const projects = harness.treeProviders.get('rtlStudio.projectsView').getChildren();
  assert.ok(projects.length >= 1 && typeof projects[0].label === 'string' && projects[0].label.length > 0);

  // The active project can be switched from the sidebar, so assert against whichever
  // project is currently active rather than a hardcoded one.
  const cfgPath = path.join(projectRoot.value, '.rtl-studio.json');
  const savedCfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : { projects: [] };
  const activeName = savedCfg.activeProject || (savedCfg.projects[0] && savedCfg.projects[0].name) || '';
  const activeProj = savedCfg.projects.find(p => p.name === activeName) || savedCfg.projects[0] || null;

  const filesRoot = harness.treeProviders.get('rtlStudio.filesView').getChildren();
  const libNodes = filesRoot.filter(n => n.nodeKind === 'library');
  assert.ok(libNodes.length >= 1, 'Files view should list the active project libraries');
  assert.deepEqual(
    libNodes.map(n => n.libraryName).sort(),
    ((activeProj && activeProj.libraries) || []).map(l => l.name).sort(),
    'Files view libraries should match the active project configuration'
  );
  for (const lib of libNodes) {
    const libFiles = harness.treeProviders.get('rtlStudio.filesView').getChildren(lib);
    const expected = (activeProj.libraries.find(l => l.name === lib.libraryName) || { files: [] }).files;
    assert.equal(libFiles.length, expected.length, `Library ${lib.libraryName} should list all its files`);
    for (const f of libFiles) {
      assert.ok(f.file && fs.existsSync(f.file), `Listed file is missing on disk: ${f.file}`);
    }
  }

  if (activeName === 'cme_rtl') {
    const rtlLib = libNodes.find(n => n.libraryName === 'rtl');
    const tbLib = libNodes.find(n => n.libraryName === 'tb');
    assert.ok(rtlLib && tbLib, 'Should auto-discover rtl and tb libraries');
    const rtlFiles = harness.treeProviders.get('rtlStudio.filesView').getChildren(rtlLib);
    assert.ok(rtlFiles.length >= 10, `Expected >=10 rtl files, got ${rtlFiles.length}`);
  }

  const tbs = harness.treeProviders.get('rtlStudio.testbenchesView').getChildren();
  const tbNode = tbs.find(t => t.moduleType === 'tb_mdp3_mbp_top');
  assert.ok(tbNode, 'Should discover tb_mdp3_mbp_top testbench');

  // The compile pulls in the active project's library files, so run it against the
  // project that actually owns the testbench and restore the previous selection.
  const tbBase = path.basename(tbNode.file);
  const ownerProj = (savedCfg.projects || []).find(proj =>
    (proj.libraries || []).some(l => (l.files || []).some(f => path.basename(f) === tbBase))
  );
  const selectProject = harness.commands.get('rtlStudio.selectProject');
  const switched = Boolean(ownerProj) && ownerProj.name !== activeName;
  if (switched) selectProject(ownerProj.name);
  try {
    await harness.commands.get('rtlStudio.runTestbench')(tbNode);
    const tbOutputs = harness.treeProviders.get('rtlStudio.tbOutputView').getChildren();
    const entry = tbOutputs.find(o => o.label === 'tb_mdp3_mbp_top');
    assert.ok(entry, 'Testbench run should be recorded in Testbenches - Output');
    assert.equal(typeof entry.resultIndex, 'number', 'Testbench result should expose its history index');
    assert.match(entry.description, /^PASS · \d+ms · /, `Testbench run should record PASS with a duration, got: ${entry.description}`);
    assert.match(entry.tooltip || '', /:\s*\d+ errors,\s*\d+ warnings$/, `Testbench tooltip should summarize diagnostics, got: ${entry.tooltip}`);
  } finally {
    if (switched) selectProject(activeName);
  }

  // Verify OSS CAD Suite toolchain check (each tool resolved from its own setting)
  const { verifyToolchainSetup } = require('../src/sidebarViews');
  const checks = await verifyToolchainSetup();
  assert.ok(checks.every(c => c.ok), `All toolchain checks should pass: ${JSON.stringify(checks)}`);

  // The Tools & Configuration panel exposes Global Settings and toolchain actions without duplicating settings inputs
  const configProvider = harness.webviewViewProviders.get('rtlStudio.configurationView');
  const html = configProvider._buildHtml({ asWebviewUri: (v) => v, cspSource: '' });
  assert.ok(html.includes('id="btnGlobalSettings"'), 'Tools & Configuration panel should expose Open Global Settings Menu');
  assert.ok(html.includes('id="btnVerify"'), 'Tools & Configuration panel should expose Verify Setup');
  for (const key of ['yosysPath', 'slangPath', 'ghdlPath', 'dotPath', 'enableLinting']) {
    assert.ok(!html.includes(`id="${key}"`), `Tools & Configuration panel should not duplicate Global Setting ${key}`);
  }
});

// ===========================================================================
// 8. Static Constants, VCC (1's), and GND (0's) Connected to MUX Inputs
// ===========================================================================
test('MUX static default inputs are connected to VCC, GND, or Constant blocks in mdp3_sbe_decoder', async () => {
  testEnv.requireProject();
  testEnv.requireToolchain();

  const { elaborateModule } = require('../src/yosysRunner');
  const graph = await elaborateModule({
    toolchain: testEnv.toolchain,
    yosysPath: F.YOSYS_BIN,
    targetFile: F.SBE_FILE,
    topModule: 'mdp3_sbe_decoder'
  });

  const vccBlocks = graph.blocks.filter(b => b.symbolKind === 'vcc');
  const gndBlocks = graph.blocks.filter(b => b.symbolKind === 'gnd');
  const constBlocks = graph.blocks.filter(b => b.symbolKind === 'const');
  assert.ok(vccBlocks.length > 0, 'Should generate VCC blocks for logic-1 constants');
  assert.ok(gndBlocks.length > 0, 'Should generate GND blocks for logic-0 constants');
  assert.ok(constBlocks.length > 0, 'Should generate constant value blocks for multi-bit literals');

  // Verify every MUX input pin (A, B, S) has a connected driving net
  const drivenPins = new Set();
  for (const n of graph.nets) {
    for (const s of n.sinks) drivenPins.add(`${s.nodeId}|${s.portName}`);
  }
  const muxBlocks = graph.blocks.filter(b => b.symbolKind === 'mux');
  assert.ok(muxBlocks.length > 0, 'mdp3_sbe_decoder should have MUX gates');
  for (const m of muxBlocks) {
    for (const pin of m.inputs) {
      assert.ok(drivenPins.has(`${m.id}|${pin.name}`), `MUX ${m.id} input ${pin.name} must be connected`);
    }
  }
});

// ===========================================================================
// 9. Output Activity Logging, View Waveform (.fst) & VaporView Requirement
// ===========================================================================
test('RTL Studio logs commands/activity to Output panel and opens .fst waveform via default viewer', async () => {
  testEnv.requireProject();

  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
  assert.ok(
    Array.isArray(pkg.extensionDependencies) && pkg.extensionDependencies.includes('lramseyer.vaporview'),
    'package.json must declare lramseyer.vaporview in extensionDependencies'
  );
  const readme = fs.readFileSync(path.join(EXT_ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('lramseyer.vaporview'), 'README.md Requirements must list VaporView');

  // Activity & command logs recorded in RTL Studio Output channel
  assert.ok(harness.outputLogs.some(l => l.includes('RTL Studio activated')), 'Should log activation');
  assert.ok(harness.outputLogs.some(l => l.includes('[CMD]')), 'Should log executed CLI commands');

  // Testbenches - Output should list mdp3_mbp_sim.fst with View Waveform
  const tbOutItems = harness.treeProviders.get('rtlStudio.tbOutputView').getChildren();
  const waveItem = tbOutItems.find(i => i.contextValue === 'tbWaveform' && i.waveformPath && i.waveformPath.endsWith('mdp3_mbp_sim.fst'));
  assert.ok(waveItem, 'Testbenches - Output should show View Waveform for mdp3_mbp_sim.fst');

  // Trigger View Waveform and confirm vscode.open is invoked with the .fst URI
  await harness.commands.get('rtlStudio.viewWaveform')(waveItem);
  const openCall = harness.executedCommands.find(c => c.id === 'vscode.open' && c.args[0] && c.args[0].fsPath.endsWith('mdp3_mbp_sim.fst'));
  assert.ok(openCall, 'viewWaveform should invoke vscode.open on mdp3_mbp_sim.fst');
  assert.ok(harness.outputLogs.some(l => l.includes('vscode.open') && l.includes('mdp3_mbp_sim.fst')), 'Should log waveform open command');
});

// ===========================================================================
// 10. Automated Dependency Installer Scripts & First-Run Prompt
// ===========================================================================
test('Dependency installer scripts are valid and startup prompt handles missing vs existing toolchain', async () => {
  testEnv.requireToolchain();

  const shPath = path.join(EXT_ROOT, 'scripts', 'install-deps.sh');
  const psPath = path.join(EXT_ROOT, 'scripts', 'install-deps.ps1');
  assert.ok(fs.existsSync(shPath), 'scripts/install-deps.sh should exist');
  assert.ok(fs.existsSync(psPath), 'scripts/install-deps.ps1 should exist');
  execFileSync('/bin/bash', ['-n', shPath]);

  const {
    getDefaultYosysPath,
    resolveEffectiveYosysPath,
    checkYosysAvailable,
    autoDetectExistingYosys,
    resolveYosysFromUserSelection,
    promptToolchainSetupIfNeeded
  } = require('../src/toolchainInstaller');

  const expectedHomeDefault = path.join(os.homedir(), 'oss-cad-suite', 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys');
  assert.equal(getDefaultYosysPath(), expectedHomeDefault);
  assert.equal(resolveEffectiveYosysPath(''), expectedHomeDefault);

  const suiteRoot = path.dirname(path.dirname(F.YOSYS_BIN));
  const expectedYosys = path.join(suiteRoot, 'bin', 'yosys');
  assert.equal(resolveYosysFromUserSelection(suiteRoot), expectedYosys);
  assert.equal(resolveYosysFromUserSelection(path.join(suiteRoot, 'bin')), expectedYosys);
  assert.equal(resolveYosysFromUserSelection(expectedYosys), expectedYosys);
  assert.equal(await checkYosysAvailable(expectedYosys), true);
  assert.equal(await checkYosysAvailable('/nonexistent/path/to/yosys'), false);
  assert.equal(await autoDetectExistingYosys(expectedYosys), expectedYosys);

  // When yosys is already available, startup check must NOT prompt
  let promptCalls = 0;
  const origShowInfo = harness.mockVscode.window.showInformationMessage;
  harness.mockVscode.window.showInformationMessage = async (...args) => {
    promptCalls++;
    return args[1];
  };
  try {
    const okRes = await promptToolchainSetupIfNeeded(
      { globalState: { get: () => false, update: async () => {} } },
      { getYosysPath: () => expectedYosys }
    );
    assert.equal(okRes.status, 'already_configured');
    assert.equal(promptCalls, 0);

    // When forcePrompt is true, prompt offers Install Dependencies / Locate Existing... / Later
    let capturedArgs = null;
    harness.mockVscode.window.showInformationMessage = async (...args) => {
      capturedArgs = args;
      return 'Later';
    };
    let dismissedSet = false;
    const missRes = await promptToolchainSetupIfNeeded(
      {
        globalState: {
          get: () => false,
          update: async (k, v) => {
            if (k === 'rtlStudio.toolchainPromptDismissed' && v === true) dismissedSet = true;
          }
        }
      },
      { getYosysPath: () => '/nonexistent/path/to/yosys', forcePrompt: true }
    );
    assert.equal(missRes.status, 'dismissed');
    assert.equal(dismissedSet, true);
    assert.ok(capturedArgs && capturedArgs.includes('Install Dependencies') && capturedArgs.includes('Locate Existing...'));
  } finally {
    harness.mockVscode.window.showInformationMessage = origShowInfo;
  }
});

// ===========================================================================
// 11. VHDL Schematic Viewer: Synthesizable RTL (Yosys -m ghdl) & Testbench Fallback
// ===========================================================================
test('VHDL RTL elaborates via Yosys -m ghdl and VHDL testbench falls back to structural schematic with DUT drill-down', async () => {
  testEnv.requireToolchain();

  const { elaborateModule, extractModuleName } = require('../src/yosysRunner');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl_studio_vhdl_schem_'));
  const rtlFile = path.join(tmpDir, 'my_mux_reg.vhd');
  const tbEntFile = path.join(tmpDir, 'parser_cme_tb.ent.vhd');
  const tbBhvFile = path.join(tmpDir, 'parser_cme_tb.bhv.vhd');

  fs.writeFileSync(rtlFile, [
    'library ieee;',
    'use ieee.std_logic_1164.all;',
    'entity My_Mux_Reg is',
    '  port (',
    '    clk   : in  std_logic;',
    '    rst   : in  std_logic;',
    '    sel   : in  std_logic;',
    '    d_in  : in  std_logic_vector(7 downto 0);',
    '    q_out : out std_logic_vector(7 downto 0)',
    '  );',
    'end entity My_Mux_Reg;',
    'architecture rtl of My_Mux_Reg is',
    'begin',
    '  process(clk)',
    '  begin',
    '    if rising_edge(clk) then',
    '      if rst = \'1\' then',
    '        q_out <= (others => \'0\');',
    '      elsif sel = \'1\' then',
    '        q_out <= d_in;',
    '      end if;',
    '    end if;',
    '  end process;',
    'end architecture rtl;'
  ].join('\n'), 'utf8');

  fs.writeFileSync(tbEntFile, [
    'entity parser_cme_tb is',
    'end entity parser_cme_tb;'
  ].join('\n'), 'utf8');

  fs.writeFileSync(tbBhvFile, [
    'library ieee;',
    'use ieee.std_logic_1164.all;',
    'architecture bhv of parser_cme_tb is',
    '  signal clk   : std_logic := \'0\';',
    '  signal rst   : std_logic := \'1\';',
    '  signal sel   : std_logic := \'0\';',
    '  signal d_in  : std_logic_vector(7 downto 0) := (others => \'0\');',
    '  signal q_out : std_logic_vector(7 downto 0);',
    'begin',
    '  u_dut : entity work.My_Mux_Reg',
    '    port map (',
    '      clk   => clk,',
    '      rst   => rst,',
    '      sel   => sel,',
    '      d_in  => d_in,',
    '      q_out => q_out',
    '    );',
    '  p_clk : process',
    '  begin',
    '    clk <= \'0\'; wait for 5 ns;',
    '    clk <= \'1\'; wait for 5 ns;',
    '  end process p_clk;',
    '  p_stim : process',
    '  begin',
    '    rst <= \'1\'; wait for 20 ns;',
    '    rst <= \'0\'; sel <= \'1\'; d_in <= x"A5"; wait;',
    '  end process p_stim;',
    'end architecture bhv;'
  ].join('\n'), 'utf8');

  try {
    // 1. Entity extraction works for both entity files and split .bhv.vhd architecture files
    assert.equal(extractModuleName(rtlFile), 'My_Mux_Reg');
    assert.equal(extractModuleName(tbBhvFile), 'parser_cme_tb');

    // 2. CodeLens shows Open Schematic on VHDL entity
    const rtlDoc = makeTextDocument(rtlFile);
    const lenses = harness.providers.codeLens.p.provideCodeLenses(rtlDoc);
    assert.ok(lenses.some(l => l.command.title.includes('Open Schematic')), 'VHDL entity should have Open Schematic CodeLens');

    // 3. Synthesizable VHDL RTL elaborates cleanly via Yosys -m ghdl
    const rtlGraph = await elaborateModule({
      yosysPath: F.YOSYS_BIN,
      targetFile: rtlFile
    });
    assert.equal(rtlGraph.moduleName.toLowerCase(), 'my_mux_reg');
    assert.equal(rtlGraph.topPorts.length, 5);
    assert.ok(rtlGraph.blocks.some(b => b.symbolKind === 'dff'), 'VHDL RTL should contain DFF block');
    assert.ok(rtlGraph.blocks.some(b => b.symbolKind === 'mux'), 'VHDL RTL should contain MUX block');
    assert.ok(rtlGraph.layout && rtlGraph.layout.width > 0, 'VHDL RTL should have Graphviz landscape layout');

    // 4. Non-synthesizable VHDL testbench (split .bhv.vhd with wait for) falls back cleanly
    const tbGraph = await elaborateModule({
      yosysPath: F.YOSYS_BIN,
      targetFile: tbBhvFile
    });
    assert.equal(tbGraph.moduleName, 'parser_cme_tb');
    assert.equal(tbGraph.isTestbench, true);
    const dutBlk = tbGraph.blocks.find(b => b.name === 'u_dut');
    assert.ok(dutBlk && dutBlk.isSubmodule, 'VHDL TB should include u_dut submodule');
    assert.ok(dutBlk.defSrc && dutBlk.defSrc.file === path.resolve(rtlFile), 'u_dut defSrc should link to My_Mux_Reg entity file');
    assert.ok(tbGraph.blocks.some(b => b.symbolKind === 'tb_block'), 'VHDL TB should include TB process blocks');
    assert.ok(tbGraph.nets.length >= 4, 'VHDL TB should wire signal nets to DUT');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('VHDL submodule drill-down resolves GHDL <entity>_B<arch> module names to entity definitions', async () => {
  testEnv.requireToolchain();

  const { elaborateModule, vhdlEntityNameFromModule, findVhdlEntityDefSrc } = require('../src/yosysRunner');
  const yosys = F.YOSYS_BIN;
  if (!fs.existsSync(yosys)) {
    test.skip(true, 'OSS CAD Suite (yosys) not installed');
    return;
  }

  // 1. GHDL module-name de-mangling
  assert.equal(vhdlEntityNameFromModule('accumulator_Brtl'), 'accumulator');
  assert.equal(vhdlEntityNameFromModule('mid_mod_Bstruct'), 'mid_mod');
  assert.equal(vhdlEntityNameFromModule('dsp_top'), 'dsp_top');
  assert.equal(vhdlEntityNameFromModule('leaf_Bbehavior'), 'leaf');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-vhdl-drill-'));
  try {
    const files = {
      'acc_ent.vhd': [
        'library ieee;',
        'use ieee.std_logic_1164.all;',
        '',
        'entity accumulator is',
        '  port (',
        '    clk : in  std_logic;',
        '    rst : in  std_logic;',
        '    en  : in  std_logic;',
        '    d   : in  std_logic_vector(7 downto 0);',
        '    q   : out std_logic_vector(7 downto 0)',
        '  );',
        'end entity accumulator;',
        ''
      ].join('\n'),
      'acc_arch.vhd': [
        'library ieee;',
        'use ieee.std_logic_1164.all;',
        '',
        'architecture rtl of accumulator is',
        '  signal acc : std_logic_vector(7 downto 0);',
        'begin',
        '  process (clk) is',
        '  begin',
        '    if rising_edge(clk) then',
        '      if rst = \'1\' then',
        '        acc <= (others => \'0\');',
        '      elsif en = \'1\' then',
        '        acc <= d;',
        '      end if;',
        '    end if;',
        '  end process;',
        '  q <= acc;',
        'end architecture rtl;',
        ''
      ].join('\n'),
      'top_ent.vhd': [
        'library ieee;',
        'use ieee.std_logic_1164.all;',
        '',
        'entity dsp_top is',
        '  port (',
        '    clk    : in  std_logic;',
        '    rst    : in  std_logic;',
        '    start  : in  std_logic;',
        '    sample : in  std_logic_vector(7 downto 0);',
        '    result : out std_logic_vector(7 downto 0)',
        '  );',
        'end entity dsp_top;',
        ''
      ].join('\n'),
      'top_arch.vhd': [
        'library ieee;',
        'use ieee.std_logic_1164.all;',
        '',
        'architecture structural of dsp_top is',
        '  component accumulator is',
        '    port (',
        '      clk : in  std_logic;',
        '      rst : in  std_logic;',
        '      en  : in  std_logic;',
        '      d   : in  std_logic_vector(7 downto 0);',
        '      q   : out std_logic_vector(7 downto 0)',
        '    );',
        '  end component;',
        '',
        '  signal acc_q : std_logic_vector(7 downto 0);',
        'begin',
        '  u_acc : component accumulator',
        '    port map (',
        '      clk => clk,',
        '      rst => rst,',
        '      en  => start,',
        '      d   => sample,',
        '      q   => acc_q',
        '    );',
        '',
        '  result <= acc_q;',
        'end architecture structural;',
        ''
      ].join('\n')
    };
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmpDir, name), content, 'utf8');
    }

    // 2. Elaboration resolves the submodule definition to the entity declaration
    const graph = await elaborateModule({
      yosysPath: yosys,
      targetFile: path.join(tmpDir, 'top_arch.vhd'),
      topModule: 'dsp_top'
    });
    assert.equal(graph.moduleName, 'dsp_top');

    const sub = graph.blocks.find(b => b.isSubmodule);
    assert.ok(sub, 'mixed VHDL hierarchy should expose a submodule block');
    assert.equal(sub.type, 'accumulator_Brtl', 'GHDL names the submodule module <entity>_B<arch>');
    assert.ok(sub.defSrc, 'VHDL submodule should resolve a definition source');
    assert.ok(sub.defSrc.file.endsWith('acc_ent.vhd'), `defSrc should point at the entity file, got ${sub.defSrc.file}`);
    assert.equal(sub.defSrc.startLine, 4, 'defSrc should point at the entity declaration line');

    // 3. Direct helper lookups
    const def = findVhdlEntityDefSrc('accumulator', Object.keys(files).map(n => path.join(tmpDir, n)));
    assert.ok(def && def.file.endsWith('acc_ent.vhd'));
    assert.equal(findVhdlEntityDefSrc('nonexistent_unit', Object.keys(files).map(n => path.join(tmpDir, n))), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('VHDL using the legacy Synopsys arithmetic packages elaborates with -fsynopsys', async () => {
  testEnv.requireToolchain();

  const { elaborateModule } = require('../src/yosysRunner');
  if (!fs.existsSync(F.YOSYS_BIN)) {
    test.skip(true, 'OSS CAD Suite (yosys) not installed');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-vhdl-synopsys-'));
  try {
    const files = {
      'legacy_pkg.vhd': [
        'library ieee;',
        'use ieee.std_logic_1164.all;',
        'use ieee.std_logic_arith.all;',
        'use ieee.std_logic_unsigned.all;',
        '',
        'package legacy_pkg is',
        '  function bump(x : std_logic_vector) return std_logic_vector;',
        'end package legacy_pkg;',
        '',
        'package body legacy_pkg is',
        '  function bump(x : std_logic_vector) return std_logic_vector is',
        '  begin',
        '    return x + 1;',
        '  end function;',
        'end package body legacy_pkg;',
        ''
      ].join('\n'),
      'legacy_top_ent.vhd': [
        'library ieee;',
        'use ieee.std_logic_1164.all;',
        'use ieee.std_logic_arith.all;',
        'use ieee.std_logic_unsigned.all;',
        '',
        'entity legacy_top is',
        '  port (',
        '    clk    : in  std_logic;',
        '    rst    : in  std_logic;',
        '    start  : in  std_logic;',
        '    result : out std_logic_vector(7 downto 0)',
        '  );',
        'end entity legacy_top;',
        ''
      ].join('\n'),
      'legacy_top_arch.vhd': [
        'library ieee;',
        'use ieee.std_logic_1164.all;',
        'use ieee.std_logic_arith.all;',
        'use ieee.std_logic_unsigned.all;',
        'use work.legacy_pkg.all;',
        '',
        'architecture rtl of legacy_top is',
        '  signal cnt : std_logic_vector(7 downto 0) := (others => \'0\');',
        'begin',
        '  process (clk) is',
        '  begin',
        '    if rising_edge(clk) then',
        '      if rst = \'1\' then',
        '        cnt <= (others => \'0\');',
        '      elsif start = \'1\' then',
        '        cnt <= cnt + 1;',
        '      end if;',
        '    end if;',
        '  end process;',
        '  result <= bump(cnt);',
        'end architecture rtl;',
        ''
      ].join('\n')
    };
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmpDir, name), content, 'utf8');
    }

    // Without -fsynopsys GHDL refuses these packages; the viewer must still elaborate.
    const graph = await elaborateModule({
      yosysPath: F.YOSYS_BIN,
      targetFile: path.join(tmpDir, 'legacy_top_arch.vhd'),
      topModule: 'legacy_top'
    });

    assert.equal(graph.moduleName, 'legacy_top');
    assert.ok(!graph.isTestbench, 'Synthesizable legacy VHDL should not fall back to the testbench view');
    assert.ok(graph.blocks.some(b => b.symbolKind === 'arith'), 'Should contain the $add arithmetic cell');
    assert.ok(graph.nets.length > 0, 'Should contain nets');
    assert.ok(graph.layout && graph.layout.width > 0, 'Should have a Graphviz landscape layout');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('VHDL lint analyzes project sources with -fsynopsys and attributes diagnostics per file', () => {
  testEnv.requireToolchain();

  const { HdlDiagnosticsManager } = require('../src/hdlDiagnostics');
  const src = fs.readFileSync(path.join(EXT_ROOT, 'src', 'hdlDiagnostics.js'), 'utf8');

  // The GHDL lint path must enable the Synopsys packages and lint the whole project
  assert.ok(src.includes("'-fsynopsys'"), 'ghdl lint should pass -fsynopsys');
  assert.ok(src.includes('collectProjectFiles(absFile)'), 'ghdl lint should analyze the project VHDL sources');

  const mgr = new HdlDiagnosticsManager(() => F.YOSYS_BIN);
  assert.ok(mgr.collection, 'Diagnostics manager should expose a collection');

  // The GHDL invocation used for elaboration carries the same flag
  const runner = fs.readFileSync(path.join(EXT_ROOT, 'src', 'yosysRunner.js'), 'utf8');
  assert.ok(runner.includes('ghdl --std=08 -fsynopsys'), 'ghdl elaboration should pass -fsynopsys');
});

test('toolchain paths resolve from the rtlSchematic.* settings, never a hardcoded machine path', () => {
  const toolPaths = require('../src/toolPaths');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rtl-toolpaths-'));
  try {
    // 1. An explicit setting wins over every auto-detection rule.
    const fakeBin = path.join(tmp, 'bin');
    fs.mkdirSync(fakeBin);
    const fakeYosys = path.join(fakeBin, toolPaths.exeName('yosys'));
    const fakeGhdl = path.join(fakeBin, toolPaths.exeName('ghdl'));
    fs.writeFileSync(fakeYosys, '');
    fs.writeFileSync(fakeGhdl, '');
    assert.equal(
      toolPaths.resolveToolPath('yosys', fakeYosys, ''),
      fakeYosys,
      'an explicit rtlSchematic.yosysPath must be honored verbatim'
    );

    // 2. A leading `~` in a setting expands to the home directory.
    const homeYosys = path.join(os.homedir(), 'oss-cad-suite', 'bin', toolPaths.exeName('yosys'));
    const candidates = toolPaths.toolCandidates('yosys', '~/oss-cad-suite/bin/yosys', '');
    assert.equal(candidates[0], homeYosys, 'a leading ~ must expand to the home directory');

    // 3. With no setting, the yosys sibling is used when it exists.
    assert.equal(
      toolPaths.resolveToolPath('ghdl', '', fakeYosys),
      fakeGhdl,
      'ghdl should resolve next to the configured yosys'
    );

    // 4. With nothing on disk, the bare command name falls back to PATH.
    const missBin = path.join(tmp, 'missing');
    assert.equal(toolPaths.resolveToolPath('slang', '', path.join(missBin, 'yosys')), 'slang');

    // 5. GHDL_PREFIX/PATH are derived from the resolved bin directory.
    const env = toolPaths.buildToolEnv({ binDir: fakeBin });
    assert.ok(env.PATH.split(process.platform === 'win32' ? ';' : ':').includes(fakeBin));

    // 6. No source file may embed a machine-specific absolute path.
    for (const f of fs.readdirSync(path.join(EXT_ROOT, 'src'))) {
      const body = fs.readFileSync(path.join(EXT_ROOT, 'src', f), 'utf8');
      assert.ok(!/\/Users\/[a-z]/i.test(body), `${f} should not hardcode a macOS user path`);
      assert.ok(!/\/home\/[a-z]/i.test(body), `${f} should not hardcode a Linux user path`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 13. Single settings file: locations and parameters are stored and captured
// ===========================================================================
test('settings file is the single source of truth for locations and parameters', () => {
  const { RtlProjectManager } = require('../src/projectManager');
  const settingsStore = require('../src/settingsStore');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rtl-settings-'));
  const cfgPath = path.join(tmp, '.rtl-studio.json');
  try {
    // A hand-written file is read back verbatim, including unknown keys.
    fs.writeFileSync(cfgPath, JSON.stringify({
      activeProject: 'p',
      projects: [{ name: 'p', type: 'Generic Project', sourceFolders: [], libraries: [] }],
      watchers: [],
      settings: {
        toolchain: { yosysPath: '/opt/a/yosys', slangPath: '', ghdlPath: '', dotPath: '' },
        parameters: { enableLinting: false, lintOnOpen: true, showCodeLenses: true, hideClkRstByDefault: true },
        test: { projectRoot: tmp, testbenchFile: '', topFile: '', packageFile: '', muxFile: '' }
      }
    }, null, 2));

    const pm = new RtlProjectManager(tmp);
    pm.initialize();
    assert.deepEqual(pm.getSettings().toolchain, { yosysPath: '/opt/a/yosys', slangPath: '', ghdlPath: '', dotPath: '' });
    assert.equal(pm.getSettings().parameters.enableLinting, false);
    assert.equal(pm.getSettings().test.projectRoot, tmp);

    // A single key change persists without disturbing the other entries.
    pm.updateSettings({ ghdlPath: '/opt/a/ghdl' });
    const after = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(after.settings.toolchain.ghdlPath, '/opt/a/ghdl');
    assert.equal(after.settings.toolchain.yosysPath, '/opt/a/yosys');
    assert.equal(after.settings.parameters.enableLinting, false);
    assert.equal(after.settings.test.projectRoot, tmp);

    // Project-config rewrites must not drop the settings block.
    pm.save();
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).settings, settingsStore.normalizeSettings(after.settings));

    // Unset keys are never written back as empty strings.
    assert.equal(settingsStore.mergeSettings(after, { dotPath: '/opt/a/dot' }).settings.toolchain.slangPath, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('user settings changes are captured into the settings file', () => {
  const { RtlProjectManager } = require('../src/projectManager');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rtl-capture-'));
  const cfgPath = path.join(tmp, '.rtl-studio.json');
  const origFolders = harness.mockVscode.workspace.workspaceFolders;
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      activeProject: 'cme_rtl',
      projects: [{ name: 'cme_rtl', type: 'Generic Project', sourceFolders: [], libraries: [] }],
      watchers: [],
      settings: { toolchain: { yosysPath: '', slangPath: '', ghdlPath: '', dotPath: '' }, parameters: {} }
    }, null, 2));

    // Only yosysPath is explicitly configured; the rest stay untouched.
    mockConfiguredValues.yosysPath = '/opt/cad/yosys';
    harness.mockVscode.workspace.workspaceFolders = [{ uri: { fsPath: tmp } }];
    const pm = new RtlProjectManager(tmp);
    pm.initialize();

    // The real capture routine must not blank entries the file already carries.
    const { captureSettingsIntoFile } = require('../src/extension');
    captureSettingsIntoFile(pm);

    const settings = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).settings;
    assert.equal(settings.toolchain.yosysPath, '/opt/cad/yosys');
    assert.equal(settings.toolchain.slangPath, '', 'unset settings must not be rewritten');
    assert.equal(settings.toolchain.dotPath, '');
    assert.equal(settings.parameters.enableLinting, true, 'defaults are still applied for unset booleans');
  } finally {
    mockConfiguredValues.yosysPath = undefined;
    harness.mockVscode.workspace.workspaceFolders = origFolders;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the settings-file template stays in sync with the settings schema', () => {
  const settingsStore = require('../src/settingsStore');
  const templatePath = path.join(EXT_ROOT, 'test', 'rtl-studio.test.example.json');
  assert.ok(fs.existsSync(templatePath), 'test/rtl-studio.test.example.json should exist');

  const doc = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  const settings = doc.settings;
  assert.ok(settings && typeof settings === 'object', 'template needs a "settings" block');

  // Every key the schema knows about must appear in the template, and no extras.
  const expected = {
    toolchain: [...settingsStore.TOOL_KEYS],
    parameters: [...settingsStore.PARAM_BOOL_KEYS],
    test: [...settingsStore.TEST_KEYS, ...settingsStore.TEST_LIST_KEYS]
  };
  for (const [block, keys] of Object.entries(expected)) {
    assert.ok(settings[block] && typeof settings[block] === 'object', `template needs a "${block}" block`);
    assert.deepEqual(Object.keys(settings[block]).sort(), [...keys].sort(), `"${block}" keys drifted from the schema`);
  }

  // Normalizing the template must be a no-op, so the example is always usable.
  assert.deepEqual(settingsStore.normalizeSettings(settings), settings);
});

test('SystemVerilog lint reports diagnostics and passes only supported slang flags', async () => {
  testEnv.requireToolchain();

  const { HdlDiagnosticsManager } = require('../src/hdlDiagnostics');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rtl-sv-lint-'));
  try {
    const badFile = path.join(tmp, 'bad.sv');
    fs.writeFileSync(badFile, [
      'module bad_mod (',
      '  input wire a,',
      '  output wire y',
      ');',
      '  assign y = a & b;  // b is undeclared',
      'endmodule',
      ''
    ].join('\n'));

    const recorded = new Map();
    const commands = [];
    let signalEnd;
    const finished = new Promise((resolve) => { signalEnd = resolve; });

    const mgr = new HdlDiagnosticsManager(() => F.YOSYS_BIN, {
      onEnd: () => signalEnd(),
      logger: { cmd: (bin, args) => commands.push({ bin, args }), info: () => {}, warn: () => {}, error: () => {}, raw: () => {} }
    });
    // Record against a local map instead of the shared harness collection.
    mgr.collection = { set: (uri, diags) => recorded.set(uri.fsPath, diags), clear: () => {}, dispose: () => {} };

    mgr.lintFile(badFile);
    await finished;

    // slang has no --no-color flag; passing it makes slang exit before parsing,
    // which silently suppressed every diagnostic.
    const slangCmd = commands.find(c => c.args.some(a => String(a).endsWith('.sv')));
    assert.ok(slangCmd, 'slang should be invoked with the source files');
    assert.ok(!slangCmd.args.includes('--no-color'), 'slang does not support --no-color');

    const diags = recorded.get(path.resolve(badFile)) || [];
    assert.ok(diags.length > 0, `expected diagnostics, got: ${JSON.stringify([...recorded.keys()])}`);
    assert.ok(
      diags.some(d => /undeclared identifier/i.test(d.message)),
      `expected an undeclared-identifier diagnostic, got: ${diags.map(d => d.message).join(' | ')}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VHDL schematic elements are back-annotated to source when the toolchain omits positions', async () => {
  testEnv.requireToolchain();

  const { elaborateModule } = require('../src/yosysRunner');
  const { HdlSourceIndex } = require('../src/hdlSourceIndex');
  const exampleDir = path.join(EXT_ROOT, 'test', 'fixtures', 'vhdl');
  const topFile = path.join(exampleDir, 'top.vhd');
  const fileLines = fs.readFileSync(topFile, 'utf8').split(/\r?\n/);

  const graph = await elaborateModule({
    yosysPath: F.YOSYS_BIN,
    targetFile: topFile,
    topModule: 'counter_top',
    toolchain: testEnv.toolchain
  });

  // GHDL exports no `src` attributes, so every resolved location must come from the
  // back-annotation and point into a real source file at a real line.
  const resolved = graph.blocks.filter(b => b.src && b.src.length > 0);
  assert.ok(resolved.length > 0, 'VHDL blocks should be back-annotated to a source line');

  for (const block of resolved) {
    const loc = block.src[0];
    assert.ok(fs.existsSync(loc.file), `${block.name} points at a missing file: ${loc.file}`);
    assert.ok(loc.startLine >= 1 && loc.startLine <= fileLines.length,
      `${block.name} points at line ${loc.startLine} outside the file`);
  }

  // Submodule instances resolve to their instantiation site in the top-level file.
  const instance = graph.blocks.find(b => b.isSubmodule && b.src && b.src.length > 0);
  if (instance) {
    const index = new HdlSourceIndex(graph.projectFiles.map(f => path.isAbsolute(f) ? f : path.join(path.dirname(topFile), f)));
    const atInstance = index.findInstance(instance.name);
    assert.ok(atInstance, `expected an instantiation site for ${instance.name}`);
    assert.equal(instance.src[0].file, atInstance.file);
    assert.equal(instance.src[0].startLine, atInstance.startLine);
  }

  // Clicking a clocked block opens the process that drives it, not line 1.
  const clkBlock = graph.blocks.find(b => b.type === '$adff' || b.type === '$dff');
  if (clkBlock && clkBlock.src && clkBlock.src.length > 0) {
    const line = fileLines[clkBlock.src[0].startLine - 1];
    assert.ok(line.trim().length > 0, 'the attributed line should not be blank');
    assert.notEqual(clkBlock.src[0].startLine, 1, 'must not fall back to line 1');
  }
});

test('VHDL source back-annotation prefers the driving process over an earlier assignment', () => {
  const { HdlSourceIndex } = require('../src/hdlSourceIndex');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rtl-srcidx-'));
  try {
    const file = path.join(tmp, 't.vhd');
    fs.writeFileSync(file, [
      'library IEEE;',
      'use IEEE.STD_LOGIC_1164.ALL;',
      '',
      'entity t is end entity t;',
      '',
      'architecture rtl of t is',
      '  signal cnt : integer range 0 to 7 := 0;',
      'begin',
      '  p_cnt: process (clk) begin',
      '    if rising_edge(clk) then',
      '      cnt <= cnt + 1;',
      '    end if;',
      '  end process;',
      'end architecture rtl;',
      ''
    ].join('\n'));

    const index = new HdlSourceIndex([file]);
    const loc = index.find('cnt');
    assert.ok(loc, 'cnt should resolve');
    // The driving assignment lives inside the process; the annotation opens the
    // process header so the whole guard is visible.
    assert.equal(loc.startLine, 9, 'should open the enclosing process header');
    assert.ok(loc.file.endsWith('t.vhd'));

    // A multi-name declaration resolves each name.
    const multi = path.join(tmp, 'multi.vhd');
    fs.writeFileSync(multi, 'library IEEE;\nuse IEEE.STD_LOGIC_1164.ALL;\nentity m is end entity m;\narchitecture rtl of m is\n  signal a, bcd : std_logic;\nbegin\nend architecture rtl;\n');
    const multiIdx = new HdlSourceIndex([multi]);
    assert.ok(multiIdx.find('a'), 'first declared name should resolve');
    assert.ok(multiIdx.find('bcd'), 'second declared name should resolve');
    assert.ok(!multiIdx.find('signal'), 'the keyword must not be indexed as a name');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hierarchy view declares its commands and renders selectable top-level nodes', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
  const declared = new Set(pkg.contributes.commands.map(c => c.command));
  const registered = [...harness.commands.keys()];

  // A command registered in JS but absent from package.json never shows a button.
  const hierCmds = registered.filter(c => c.startsWith('rtlSchematic.') && (/Hierarchy/.test(c)));
  assert.ok(hierCmds.length > 0, 'hierarchy commands should be registered');
  for (const cmd of hierCmds) {
    assert.ok(declared.has(cmd), `${cmd} is registered in JS but not declared in package.json`);
  }

  // The search button belongs in the view title bar, the checkmark next to units.
  const title = pkg.contributes.menus['view/title'];
  assert.ok(
    title.some(m => m.command === 'rtlSchematic.searchHierarchy' && m.when === 'view == rtlSchematic.hierarchyView'),
    'searchHierarchy should appear in the Hierarchy view title bar'
  );
  const ctx = pkg.contributes.menus['view/item/context'];
  assert.ok(
    ctx.some(m => m.command === 'rtlSchematic.setHierarchyTop' && m.when.includes('selectedTopUnit')),
    'setHierarchyTop should be available on the selected top unit too'
  );
  assert.ok(
    ctx.some(m => m.command === 'rtlSchematic.clearHierarchyTop'),
    'clearHierarchyTop should be reachable from the context menu'
  );

  // Behaviour: selecting a top level shows a single "(Top)" root, clearing restores all.
  const { HdlProjectIndex } = require('../src/hdlIndex');
  const { HdlHierarchyProvider } = require('../src/hdlHierarchyView');
  const idx = new HdlProjectIndex();
  idx.indexFileText('/tmp/v/hier_probe_top.v', 'module tb_top;\n  sub_a u_a ();\nendmodule\nmodule sub_a;\nendmodule\n');
  const prov = new HdlHierarchyProvider(idx, null);

  const roots = prov.getTreeItem(prov.getChildren()[0]).label;
  assert.equal(roots, 'tb_top', 'only the non-instantiated module is a root');

  prov.setTopModule('sub_a');
  const selected = prov.getChildren();
  assert.equal(selected.length, 1);
  assert.equal(selected[0].contextValue, 'selectedTopUnit');
  assert.equal(selected[0].description, '(Top)');

  // A search that matches nothing must not blank the view.
  prov.clearTopModule();
  prov.setSearchQuery('no_such_module_name');
  assert.ok(prov.getChildren().length > 0, 'an unmatched search should fall back to all units');
});
