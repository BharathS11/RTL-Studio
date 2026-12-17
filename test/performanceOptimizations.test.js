'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ArtifactCache, computeFilesHash, CACHE_SCHEMA_VERSION } = require('../src/artifactCache');
const { HdlProjectIndex } = require('../src/hdlIndex');

const REPO_ROOT = path.resolve(__dirname, '..');

test('ArtifactCache persists entries to disk across instances and enforces LRU limit', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-studio-cache-test-'));
  try {
    const cache1 = new ArtifactCache({ cacheDir: tmpDir, maxMemoryEntries: 4, maxDiskEntries: 8 });
    const payload = { moduleName: 'top_mod', blocks: [{ id: 'b1' }], nets: [] };
    cache1.set('key_alpha', payload);
    assert.deepEqual(cache1.get('key_alpha'), payload);

    // Fresh instance reads back from disk even with an empty memory map
    const cache2 = new ArtifactCache({ cacheDir: tmpDir, maxMemoryEntries: 4, maxDiskEntries: 8 });
    const loaded = cache2.get('key_alpha');
    assert.deepEqual(loaded, payload);
    assert.equal(cache2.stats().hits, 1);

    // Write more than maxDiskEntries (8) and confirm disk pruning keeps <= 8 json files
    for (let i = 0; i < 12; i++) {
      cache2.set(`key_item_${i}`, { i });
    }
    const jsonFiles = fs.readdirSync(tmpDir).filter(f => f.endsWith('.json'));
    assert.ok(jsonFiles.length <= 8, `Expected <= 8 disk cache files, got ${jsonFiles.length}`);

    // Schema mismatch is treated as a cache miss
    const badPath = path.join(tmpDir, 'key_bad.json');
    fs.writeFileSync(badPath, JSON.stringify({ schema: CACHE_SCHEMA_VERSION + 99, key: 'key_bad', value: { stale: true } }));
    assert.equal(cache2.get('key_bad'), null);

    cache2.clear();
    const afterClear = fs.readdirSync(tmpDir).filter(f => f.endsWith('.json'));
    assert.equal(afterClear.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeFilesHash changes when file content, standards, or tool args change', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-studio-hash-test-'));
  try {
    const f1 = path.join(tmpDir, 'a.sv');
    const f2 = path.join(tmpDir, 'b.sv');
    fs.writeFileSync(f1, 'module a; endmodule\n');
    fs.writeFileSync(f2, 'module b; endmodule\n');

    const h1 = computeFilesHash({
      kind: 'schematicGraph',
      topModule: 'a',
      files: [f1, f2],
      extra: { standards: { systemVerilog: '1800-2023' }, toolArgs: { slangCompileArgs: '' } }
    });
    // Order-independent for files and extra keys
    const h1Reordered = computeFilesHash({
      kind: 'schematicGraph',
      topModule: 'a',
      files: [f2, f1],
      extra: { toolArgs: { slangCompileArgs: '' }, standards: { systemVerilog: '1800-2023' } }
    });
    assert.equal(h1, h1Reordered);

    // Changing tool args changes the hash
    const hArgs = computeFilesHash({
      kind: 'schematicGraph',
      topModule: 'a',
      files: [f1, f2],
      extra: { standards: { systemVerilog: '1800-2023' }, toolArgs: { slangCompileArgs: '-DFOO=1' } }
    });
    assert.notEqual(h1, hArgs);

    // Changing file content changes the hash
    fs.writeFileSync(f1, 'module a; logic x; endmodule\n');
    const hEdited = computeFilesHash({
      kind: 'schematicGraph',
      topModule: 'a',
      files: [f1, f2],
      extra: { standards: { systemVerilog: '1800-2023' }, toolArgs: { slangCompileArgs: '' } }
    });
    assert.notEqual(h1, hEdited);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HdlProjectIndex skips re-parsing unchanged files via text and mtime/size checks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-studio-idx-test-'));
  try {
    const svFile = path.join(tmpDir, 'counter.sv');
    const v1 = [
      'module counter (',
      '  input logic clk,',
      '  output logic [7:0] q',
      ');',
      'endmodule',
      ''
    ].join('\n');
    fs.writeFileSync(svFile, v1);

    const idx = new HdlProjectIndex();
    assert.equal(idx.indexFileFromDisk(svFile), true);
    // Second disk scan with unchanged mtimeMs & size short-circuits
    assert.equal(idx.indexFileFromDisk(svFile), false);

    // Identical text in-memory short-circuits
    assert.equal(idx.indexFileText(svFile, v1), false);

    // Modified text triggers re-parse
    const v2 = [
      'module counter (',
      '  input logic clk,',
      '  input logic rst,',
      '  output logic [7:0] q',
      ');',
      '  logic [7:0] cnt_next;',
      'endmodule',
      ''
    ].join('\n');
    assert.equal(idx.indexFileText(svFile, v2), true);
    assert.ok(idx.getAllSymbols().some(s => s.name === 'cnt_next'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HdlDiagnosticsManager, extension.js, and webviews wire 0.9.0 performance optimizations', () => {
  const diagSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'hdlDiagnostics.js'), 'utf8');
  assert.match(diagSrc, /lastLintHash/, 'hdlDiagnostics.js should deduplicate lint runs by content hash');
  assert.match(diagSrc, /activeRuns/, 'hdlDiagnostics.js should track and cancel in-flight lint child processes');
  assert.match(diagSrc, /invalidateCache\s*\(/, 'hdlDiagnostics.js should expose invalidateCache()');

  const extSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'extension.js'), 'utf8');
  assert.match(extSrc, /getArtifactCache/, 'extension.js should initialize persistent ArtifactCache');
  assert.match(extSrc, /changeIndexTimers/, 'extension.js should debounce onDidChangeTextDocument indexing');
  assert.match(extSrc, /force:\s*true/, 'extension.js should force lint on explicit rtlStudio.lintProject');

  const webviewJs = fs.readFileSync(path.join(REPO_ROOT, 'media', 'webview.js'), 'utf8');
  assert.match(webviewJs, /scheduleTransform/, 'webview.js should coalesce transforms with rAF');
  assert.match(webviewJs, /updateLod/, 'webview.js should toggle zoom LOD');
  assert.match(webviewJs, /updateViewportCulling/, 'webview.js should cull off-screen elements on large schematics');
  assert.match(webviewJs, /clone\.classList\.remove\('lod-low',\s*'interacting'\)/, 'SVG export should strip LOD/interacting classes');

  const webviewCss = fs.readFileSync(path.join(REPO_ROOT, 'media', 'webview.css'), 'utf8');
  assert.match(webviewCss, /#schematicSvg\.lod-low/, 'webview.css should style .lod-low');
  assert.match(webviewCss, /\.culled\s*\{/, 'webview.css should hide .culled elements');

  const fsmJs = fs.readFileSync(path.join(REPO_ROOT, 'media', 'fsmWebview.js'), 'utf8');
  assert.match(fsmJs, /scheduleTransform/, 'fsmWebview.js should coalesce transforms with rAF');

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
});
