'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LspClient } = require('../src/lspClient');
const {
  parseVeribleLintOutput,
  buildVeribleFormatArgs,
  buildVeribleLintArgs,
  parseVeribleAutofixPatch
} = require('../src/veribleTools');
const {
  buildSlangServerConfig,
  buildVhdlLsToml,
  ensureLspConfigs
} = require('../src/hdlLspManager');

test('LspClient encodes UTF-8 byte lengths accurately and normalizes sync kinds', () => {
  const payload = { jsonrpc: '2.0', id: 1, method: 'textDocument/hover', params: { note: 'μs → ns' } };
  const buf = LspClient.encodeMessage(payload);
  const str = buf.toString('utf8');
  const expectedLen = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  assert.ok(str.startsWith(`Content-Length: ${expectedLen}\r\n\r\n`));
  assert.notEqual(expectedLen, JSON.stringify(payload).length);

  assert.equal(LspClient.normalizeSyncKind({ textDocumentSync: { change: 'Incremental' } }), 2);
  assert.equal(LspClient.normalizeSyncKind({ textDocumentSync: 2 }), 2);
  assert.equal(LspClient.normalizeSyncKind({ textDocumentSync: 1 }), 1);
  assert.equal(LspClient.normalizeSyncKind({ textDocumentSync: 'Full' }), 1);
  assert.equal(LspClient.normalizeSyncKind({ textDocumentSync: 0 }), 0);
});

test('LspClient parses split multi-byte Content-Length frames', () => {
  let received = null;
  const client = new LspClient({ onDiagnostics: (uri, diags) => { received = { uri, diags }; } });
  const msg = {
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri: 'file:///rtl/top.sv', diagnostics: [{ message: 'width mismatch μs' }] }
  };
  const encoded = LspClient.encodeMessage(msg);
  // Split right in the middle of the UTF-8 payload
  client._onStdoutData(encoded.subarray(0, 18));
  assert.equal(received, null);
  client._onStdoutData(encoded.subarray(18));
  assert.ok(received);
  assert.equal(received.uri, 'file:///rtl/top.sv');
  assert.equal(received.diags[0].message, 'width mismatch μs');
});

test('Verible lint regex parses POSIX, Windows, style refs, and syntax errors', () => {
  const sample = [
    'rtl/top.sv:12:5: Line length exceeds max: 100; is: 118 [Style: line-length] [line-length]',
    'C:\\proj\\rtl\\alu.sv:3:1: syntax error at token "endmodul"',
    'tb/tb.sv:44:9: Explicitly define parameter [explicit-parameter-storage-type]'
  ].join('\n');
  const diags = parseVeribleLintOutput(sample, '/ws');
  assert.equal(diags.length, 3);
  assert.equal(diags[0].line, 11);
  assert.equal(diags[0].col, 4);
  assert.equal(diags[0].rule, 'line-length');
  assert.equal(diags[0].styleRef, 'line-length');
  assert.equal(diags[0].severity, 'warning');
  assert.equal(diags[1].severity, 'error');
  assert.equal(diags[1].rule, '');
  assert.equal(diags[2].rule, 'explicit-parameter-storage-type');
});

test('Verible format/lint args and autofix patch parser', () => {
  const fmtArgs = buildVeribleFormatArgs({ stdinName: '/ws/top.sv', startLine: 10, endLine: 25, indentationSpaces: 2 });
  assert.deepEqual(fmtArgs, [
    '--failsafe_success=false',
    '--stdin_name=/ws/top.sv',
    '--lines=10-25',
    '--indentation_spaces=2',
    '-'
  ]);
  const lintArgs = buildVeribleLintArgs({ files: ['top.sv'], autofix: 'patch' });
  assert.ok(lintArgs.includes('--lint_fatal=false'));
  assert.ok(lintArgs.includes('--parse_fatal=false'));
  assert.ok(lintArgs.includes('--autofix=patch'));

  const patch = [
    '--- a/rtl/top.sv',
    '+++ b/rtl/top.sv',
    '@@ -5,1 +5,1 @@',
    '-wire a ;',
    '+wire a;'
  ].join('\n');
  const hunks = parseVeribleAutofixPatch(patch);
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0].file, 'rtl/top.sv');
  assert.deepEqual(hunks[0].removed, ['wire a ;']);
  assert.deepEqual(hunks[0].added, ['wire a;']);
});

test('HdlLspManager builds and writes .slang/server.json and vhdl_ls.toml without clobbering', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-lsp-'));
  try {
    const cfg = buildSlangServerConfig({
      projectRoot: tmp,
      files: [path.join(tmp, 'rtl', 'top.sv')],
      includeDirs: ['rtl/inc'],
      topModule: 'top'
    });
    assert.equal(cfg.serverJson.build, '.slang/build.f');
    assert.ok(cfg.buildFilelist.includes('--top top'));
    assert.ok(cfg.buildFilelist.includes('rtl/top.sv'));

    const toml = buildVhdlLsToml({
      standard: '19',
      libraries: [{ name: 'work', files: ['rtl/core.vhd'] }],
      lint: { unused: 'warning', unnecessary_work_library: false }
    });
    assert.ok(toml.includes('standard = "2019"'));
    assert.ok(toml.includes('work.files = ["rtl/core.vhd"]'));
    assert.ok(toml.includes('unnecessary_work_library = false'));

    const written = ensureLspConfigs({
      projectRoot: tmp,
      svFiles: [path.join(tmp, 'rtl', 'top.sv')],
      vhdlLibraries: [{ name: 'work', files: ['rtl/core.vhd'] }],
      vhdlStandard: '08',
      topModule: 'top'
    });
    assert.equal(written.length, 2);
    // Calling again should not overwrite
    const second = ensureLspConfigs({
      projectRoot: tmp,
      svFiles: [path.join(tmp, 'rtl', 'top.sv')],
      vhdlLibraries: [{ name: 'work', files: ['rtl/core.vhd'] }]
    });
    assert.equal(second.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('HdlLspManager maps languages and forwards open/change/save/close notifications', () => {
  const { HdlLspManager } = require('../src/hdlLspManager');
  assert.equal(HdlLspManager.getKeyForLanguage('dslx', '/tmp/a.x'), 'dslx');
  assert.equal(HdlLspManager.getKeyForLanguage('plaintext', '/tmp/a.x'), 'dslx');
  assert.equal(HdlLspManager.getKeyForLanguage('vhdl', '/tmp/a.vhd'), 'vhdl');
  assert.equal(HdlLspManager.getKeyForLanguage('systemverilog', '/tmp/a.sv'), 'sv');
  assert.equal(HdlLspManager.getKeyForLanguage('javascript', '/tmp/a.js'), null);

  const mgr = new HdlLspManager();
  const sent = [];
  const fakeClient = {
    isReady: () => true,
    syncKind: 2,
    isDocumentOpen: (u) => sent.some(s => s.op === 'open' && s.uri === u),
    didOpen: (uri, lang, ver, text) => { sent.push({ op: 'open', uri, lang, ver, text }); return true; },
    didChange: (uri, ver, text, inc) => { sent.push({ op: 'change', uri, ver, text, inc }); return true; },
    didSave: (uri, text) => { sent.push({ op: 'save', uri, text }); return true; },
    didClose: (uri) => { sent.push({ op: 'close', uri }); return true; }
  };
  mgr.clients.set('dslx', fakeClient);

  const doc = {
    uri: { scheme: 'file', fsPath: '/tmp/foo.x', toString: () => 'file:///tmp/foo.x' },
    languageId: 'dslx',
    version: 1,
    getText: () => 'pub fn f(x: u8) -> u8 { x }\n'
  };
  assert.equal(mgr.notifyOpen(doc), true);
  assert.equal(mgr.notifyChange({
    document: { ...doc, version: 2 },
    contentChanges: [{ range: { start: { line: 0, character: 24 }, end: { line: 0, character: 25 } }, text: 'x + u8:1' }]
  }), true);
  assert.equal(mgr.notifySave(doc), true);
  assert.equal(mgr.notifyClose(doc), true);
  assert.deepEqual(sent.map(s => s.op), ['open', 'change', 'save', 'close']);
  assert.equal(sent[1].inc.length, 1);
  assert.equal(sent[1].inc[0].text, 'x + u8:1');
});

test('Live dslx_ls round-trip (when installed): diagnostics, definition, symbols, rename, inlayHint', async (t) => {
  const { resolveXlsToolchain } = require('../src/xlsSupport');
  const tc = resolveXlsToolchain(fs.existsSync('/Users/manojv/xls') ? '/Users/manojv/xls' : '');
  if (!tc.dslxLs) {
    t.skip('dslx_ls not installed on this machine');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-dslx-lsp-live-'));
  const dslxFile = path.join(tmpDir, 'adder.x');
  const validCode = 'pub fn add_u8(a: u8, b: u8) -> u8 {\n  let sum = a + b;\n  sum\n}\n#[test]\nfn t() { assert_eq(add_u8(u8:1, u8:2), u8:3); }\n';
  fs.writeFileSync(dslxFile, validCode, 'utf8');
  const uri = 'file://' + dslxFile;
  const diags = [];
  const args = [];
  if (tc.stdlibDir) args.push(`--stdlib_path=${tc.stdlibDir}`);
  args.push(`--dslx_path=${tmpDir}`);
  const client = new LspClient({
    name: 'dslx_ls',
    command: tc.dslxLs,
    args,
    cwd: tmpDir,
    onDiagnostics: (_u, list) => diags.push(list)
  });
  try {
    const caps = await client.start('file://' + tmpDir);
    assert.ok(caps && caps.definitionProvider, 'dslx_ls should advertise definitionProvider');
    client.didOpen(uri, 'dslx', 1, validCode);
    await new Promise(r => setTimeout(r, 300));
    const syms = await client.documentSymbol(uri);
    assert.ok(Array.isArray(syms) && syms.some(s => s.name === 'add_u8'));
    const def = await client.definition(uri, 5, 20);
    assert.ok(Array.isArray(def) && def.length >= 1 && def[0].range.start.line === 0);
    const hints = await client.inlayHint(uri, { start: { line: 0, character: 0 }, end: { line: 6, character: 0 } });
    assert.ok(Array.isArray(hints) && hints.length >= 1);

    diags.length = 0;
    client.didChange(uri, 2, validCode.replace('let sum = a + b;', 'let sum: u16 = a + b;'));
    await new Promise(r => setTimeout(r, 400));
    assert.ok(diags.some(list => list.length > 0), 'type mismatch should publish a live diagnostic');

    diags.length = 0;
    client.didChange(uri, 3, validCode);
    await new Promise(r => setTimeout(r, 400));
    assert.ok(diags.some(list => list.length === 0), 'fixing the error should clear diagnostics');
  } finally {
    await client.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
