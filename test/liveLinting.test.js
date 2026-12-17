'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// Lightweight VS Code API mock for testing HdlDiagnosticsManager outside VS Code
const mockConfig = {
  enableLinting: true,
  lintOnOpen: true,
  slangPath: '',
  ghdlPath: ''
};

const vscodeMock = {
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  Range: class Range {
    constructor(sl, sc, el, ec) {
      this.start = { line: sl, character: sc };
      this.end = { line: el, character: ec };
    }
  },
  Diagnostic: class Diagnostic {
    constructor(range, message, severity) {
      this.range = range;
      this.message = message;
      this.severity = severity;
    }
  },
  Uri: {
    file: (fsPath) => ({ fsPath, scheme: 'file', toString: () => `file://${fsPath}` })
  },
  languages: {
    createDiagnosticCollection: () => {
      const entries = new Map();
      return {
        _entries: entries,
        set(uri, diags) { entries.set(uri.fsPath, diags); },
        get(uri) { return entries.get(typeof uri === 'string' ? uri : uri.fsPath); },
        clear() { entries.clear(); },
        dispose() { entries.clear(); }
      };
    }
  },
  workspace: {
    getConfiguration: () => ({
      get: (key, def) => (key in mockConfig ? mockConfig[key] : def)
    })
  }
};

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return origLoad.apply(this, arguments);
};

const { HdlDiagnosticsManager, sameFilePath, matchesTempFile } = require('../src/hdlDiagnostics');

function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: 'utf8', mode: 0o755 });
}

function waitForEnd(manager, triggerFn) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for lint completion')), 8000);
    const prevOnEnd = manager.onEnd;
    manager.onEnd = () => {
      clearTimeout(timer);
      manager.onEnd = prevOnEnd;
      resolve();
    };
    triggerFn();
  });
}

test('matchesTempFile remaps macOS /var vs /private/var symlink paths', () => {
  const dirty = {
    tempFile: '/var/folders/xx/abc/T/rtl_studio_live_1234567890ab.sv',
    absTemp: '/var/folders/xx/abc/T/rtl_studio_live_1234567890ab.sv',
    realTemp: '/private/var/folders/xx/abc/t/rtl_studio_live_1234567890ab.sv',
    tempBase: 'rtl_studio_live_1234567890ab.sv'
  };
  assert.equal(
    matchesTempFile('/private/var/folders/xx/abc/T/rtl_studio_live_1234567890ab.sv', dirty),
    true
  );
  assert.equal(matchesTempFile('/Users/dev/rtl/other.sv', dirty), false);
});

test('live SV linting reports and clears diagnostics on unsaved buffers with canonicalized temp paths', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-studio-live-sv-'));
  const svFile = path.join(tmpDir, 'top.sv');
  const argsLog = path.join(tmpDir, 'slang-args.json');
  const fakeSlang = path.join(tmpDir, 'fake-slang.js');

  // Saved on-disk file is completely clean
  fs.writeFileSync(svFile, 'module top(input logic clk);\nendmodule\n', 'utf8');

  // Fake slang outputs canonicalized fs.realpathSync() path (e.g. /private/var/... on macOS)
  writeExecutable(fakeSlang, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args), 'utf8');
const svFiles = args.filter(a => a.endsWith('.sv'));
let hasErr = false;
for (const f of svFiles) {
  const txt = fs.readFileSync(f, 'utf8');
  if (txt.includes('SYNTAX_ERR')) {
    const real = fs.realpathSync(f);
    process.stderr.write(real + ':2:5: error: unexpected token SYNTAX_ERR\\n');
    hasErr = true;
  }
}
process.exit(hasErr ? 1 : 0);
`);

  mockConfig.slangPath = fakeSlang;
  const manager = new HdlDiagnosticsManager(() => '');

  try {
    // 1. Introduce a syntax error in the unsaved buffer (disk file remains clean)
    await waitForEnd(manager, () => {
      manager.lintFile(svFile, {
        unsavedText: 'module top(input logic clk);\n  SYNTAX_ERR\nendmodule\n'
      });
    });

    const diagsAfterErr = manager.collection.get(path.resolve(svFile));
    assert.ok(Array.isArray(diagsAfterErr), 'Diagnostics should be attached to real source file URI');
    assert.equal(diagsAfterErr.length, 1);
    assert.match(diagsAfterErr[0].message, /unexpected token SYNTAX_ERR/);
    assert.equal(diagsAfterErr[0].range.start.line, 1);

    // Verify -I <targetDir> was passed for relative includes
    const recordedArgs = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
    const incIdx = recordedArgs.indexOf('-I');
    assert.ok(incIdx >= 0 && sameFilePath(recordedArgs[incIdx + 1], path.dirname(svFile)));

    // Verify temp file was cleaned up
    const tempArg = recordedArgs.find(a => path.basename(a).startsWith('rtl_studio_live_'));
    assert.ok(tempArg, 'Expected a temp shadow file to be passed to slang');
    assert.equal(fs.existsSync(tempArg), false, 'Temp shadow file should be deleted after lint');

    // 2. Fix the syntax error in the unsaved buffer (still unsaved!)
    await waitForEnd(manager, () => {
      manager.lintFile(svFile, {
        unsavedText: 'module top(input logic clk);\n  logic ok;\nendmodule\n'
      });
    });

    const diagsAfterFix = manager.collection.get(path.resolve(svFile));
    assert.deepEqual(diagsAfterFix, [], 'Fixing the error in unsaved buffer must clear diagnostics immediately');
  } finally {
    manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('live VHDL linting reports and clears diagnostics on unsaved buffers via scheduleLint change event', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-studio-live-vhdl-'));
  const vhdFile = path.join(tmpDir, 'alu.vhd');
  const fakeGhdl = path.join(tmpDir, 'fake-ghdl.js');

  fs.writeFileSync(vhdFile, 'entity alu is end entity;\n', 'utf8');
  writeExecutable(fakeGhdl, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const vhdFiles = args.filter(a => a.endsWith('.vhd'));
let hasErr = false;
for (const f of vhdFiles) {
  const txt = fs.readFileSync(f, 'utf8');
  if (txt.includes('BAD_VHDL')) {
    const real = fs.realpathSync(f);
    process.stderr.write(real + ':1:8:error: syntax error near BAD_VHDL\\n');
    hasErr = true;
  }
}
process.exit(hasErr ? 1 : 0);
`);

  mockConfig.ghdlPath = fakeGhdl;
  const manager = new HdlDiagnosticsManager(() => '');

  try {
    let bufferText = 'entity BAD_VHDL is end entity;\n';
    const fakeDoc = {
      uri: vscodeMock.Uri.file(vhdFile),
      isDirty: false, // Even if isDirty hasn't flipped yet, isChangeEvent=true must lint in-memory text
      getText: () => bufferText
    };

    await waitForEnd(manager, () => {
      manager.scheduleLint(fakeDoc, 20, { isChangeEvent: true });
    });

    const diags1 = manager.collection.get(path.resolve(vhdFile));
    assert.equal(diags1.length, 1);
    assert.match(diags1[0].message, /syntax error near BAD_VHDL/);

    bufferText = 'entity alu is end entity;\n';
    fakeDoc.isDirty = true;
    await waitForEnd(manager, () => {
      manager.scheduleLint(fakeDoc, 20, { isChangeEvent: true });
    });

    const diags2 = manager.collection.get(path.resolve(vhdFile));
    assert.deepEqual(diags2, []);
  } finally {
    manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
