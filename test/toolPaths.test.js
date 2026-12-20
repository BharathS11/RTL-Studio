'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const toolPaths = require('../src/toolPaths');

const SEP = process.platform === 'win32' ? ';' : ':';

/**
 * Build a fake OSS CAD Suite layout on disk:
 *   <root>/bin/                       (tools)
 *   <root>/lib/                       (suite DLLs — must be on PATH)
 *   <root>/lib/qt6/plugins/           (Qt plugins)
 *   <root>/lib/gdk-pixbuf-2.0/2.10.0/loaders/ + loaders.cache
 *   <root>/lib/ghdl/                  (GHDL prefix)
 */
function makeFakeSuite() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-suite-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(root, 'lib', 'qt6', 'plugins'), { recursive: true });
  const gdkVer = path.join(root, 'lib', 'gdk-pixbuf-2.0', '2.10.0');
  fs.mkdirSync(path.join(gdkVer, 'loaders'), { recursive: true });
  fs.writeFileSync(path.join(gdkVer, 'loaders.cache'), '# fake cache\n');
  fs.mkdirSync(path.join(root, 'lib', 'ghdl'), { recursive: true });
  return root;
}

test('buildToolEnv activates the OSS CAD Suite like environment.ps1 does', () => {
  const root = makeFakeSuite();
  try {
    const binDir = path.join(root, 'bin');
    const baseEnv = { PATH: path.join(os.tmpdir(), 'somewhere') }; // no suite dirs
    const env = toolPaths.buildToolEnv({ binDir }, baseEnv);

    const parts = env.PATH.split(SEP);
    assert.equal(parts[0], binDir, 'suite bin dir must be first on PATH');
    assert.equal(parts[1], path.join(root, 'lib'), 'suite lib dir must be on PATH (DLLs)');
    assert.ok(parts.includes(path.join(os.tmpdir(), 'somewhere')), 'pre-existing PATH entries are preserved');

    assert.equal(env.QT_PLUGIN_PATH, path.join(root, 'lib', 'qt6', 'plugins'));
    assert.equal(env.QT_LOGGING_RULES, '*=false');
    assert.equal(env.GTK_EXE_PREFIX, root);
    assert.equal(env.GTK_DATA_PREFIX, root);
    assert.equal(env.GDK_PIXBUF_MODULEDIR, path.join(root, 'lib', 'gdk-pixbuf-2.0', '2.10.0', 'loaders'));
    assert.equal(env.GDK_PIXBUF_MODULE_FILE, path.join(root, 'lib', 'gdk-pixbuf-2.0', '2.10.0', 'loaders.cache'));
    assert.equal(env.GHDL_PREFIX, path.join(root, 'lib', 'ghdl'));

    // The caller's environment must not be mutated.
    assert.ok(!baseEnv.PATH.includes(binDir));
    assert.equal(baseEnv.QT_PLUGIN_PATH, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildToolEnv does not duplicate PATH entries already present', () => {
  const root = makeFakeSuite();
  try {
    const binDir = path.join(root, 'bin');
    const libDir = path.join(root, 'lib');
    const others = process.platform === 'win32' ? 'C:\\elsewhere' : '/elsewhere';
    const baseEnv = { PATH: [binDir, libDir, others].join(SEP) };
    const env = toolPaths.buildToolEnv({ binDir }, baseEnv);
    const parts = env.PATH.split(SEP);
    assert.equal(parts.filter(p => p === binDir).length, 1, 'bin must appear exactly once');
    assert.equal(parts.filter(p => p === libDir).length, 1, 'lib must appear exactly once');
    // Existing QT_PLUGIN_PATH is respected, not overwritten.
    const customQt = process.platform === 'win32' ? 'C:\\my\\qt' : '/opt/my-qt';
    const env2 = toolPaths.buildToolEnv({ binDir }, { ...baseEnv, QT_PLUGIN_PATH: customQt });
    assert.equal(env2.QT_PLUGIN_PATH, customQt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildToolEnv falls back to plain PATH prepend for non-suite directories', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-plain-'));
  try {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const env = toolPaths.buildToolEnv({ binDir }, { PATH: '' });
    const parts = env.PATH.split(SEP);
    assert.equal(parts[0], binDir);
    assert.equal(parts.length, 1, 'no suite lib/QT vars should be invented for a plain bin dir');
    assert.equal(env.QT_PLUGIN_PATH, undefined);
    assert.equal(env.GHDL_PREFIX, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ghdlYosysPluginPath is empty when the plugins dir does not exist', () => {
  const root = makeFakeSuite();
  try {
    const yosysExe = path.join(root, 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys');
    assert.equal(toolPaths.ghdlYosysPluginPath(yosysExe), '');
    assert.equal(toolPaths.ghdlYosysPluginPresent(yosysExe), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ghdlYosysPluginPath finds the plugin under <suiteRoot>/share/yosys/plugins', () => {
  const root = makeFakeSuite();
  try {
    const pluginsDir = path.join(root, 'share', 'yosys', 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const pluginName = process.platform === 'win32' ? 'ghdl.dll' : 'ghdl.so';
    const pluginFile = path.join(pluginsDir, pluginName);
    fs.writeFileSync(pluginFile, '# fake plugin\n');

    const yosysExe = path.join(root, 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys');
    assert.equal(toolPaths.ghdlYosysPluginPath(yosysExe), pluginFile);
    assert.equal(toolPaths.ghdlYosysPluginPresent(yosysExe), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ghdlYosysPluginPath returns empty string for an empty/unusable yosys path', () => {
  assert.equal(toolPaths.ghdlYosysPluginPath(''), '');
  assert.equal(toolPaths.ghdlYosysPluginPresent(''), false);
});

test('resolveRtlStudioInstallRoot normalizes chosen folder under rtlstudio without double-nesting', () => {
  const base = process.platform === 'win32' ? 'C:\\tools' : '/tmp/tools';
  assert.equal(toolPaths.resolveRtlStudioInstallRoot(base), path.join(base, 'rtlstudio'));
  assert.equal(toolPaths.resolveRtlStudioInstallRoot(path.join(base, 'rtlstudio')), path.join(base, 'rtlstudio'));
  assert.equal(toolPaths.resolveRtlStudioInstallRoot(path.join(base, 'RTLStudio')), path.join(base, 'RTLStudio'));
  assert.equal(toolPaths.resolveRtlStudioInstallRoot(''), path.join(os.homedir(), 'rtlstudio'));
});

test('checkDirectoryWritable reports writable dirs and rejects read-only dirs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-perm-'));
  try {
    const okExisting = toolPaths.checkDirectoryWritable(tmp);
    assert.equal(okExisting.writable, true);

    const nestedTarget = path.join(tmp, 'rtlstudio', 'verible');
    const okNested = toolPaths.checkDirectoryWritable(nestedTarget);
    assert.equal(okNested.writable, true);

    if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
      const roDir = path.join(tmp, 'readonly');
      fs.mkdirSync(roDir, { mode: 0o555 });
      fs.chmodSync(roDir, 0o555);
      try {
        const res = toolPaths.checkDirectoryWritable(path.join(roDir, 'rtlstudio'));
        assert.equal(res.writable, false);
        assert.ok(res.reason && res.reason.length > 0, 'should provide a permission reason');
      } finally {
        fs.chmodSync(roDir, 0o755);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('knownInstallDirs and toolCandidates discover tools under common rtlstudio root', () => {
  const dirs = toolPaths.knownInstallDirs();
  const homeRtl = path.join(os.homedir(), 'rtlstudio');
  assert.ok(dirs.includes(path.join(homeRtl, 'oss-cad-suite', 'bin')));
  assert.ok(dirs.includes(path.join(homeRtl, 'verible', 'bin')));
  assert.ok(dirs.includes(path.join(homeRtl, 'ghdl', 'bin')));
  assert.ok(dirs.includes(path.join(homeRtl, 'graphviz', 'bin')));

  const customBase = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-common-root-'));
  try {
    const yosysExe = path.join(customBase, 'rtlstudio', 'oss-cad-suite', 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys');
    const veribleExe = path.join(customBase, 'rtlstudio', 'verible', 'bin', process.platform === 'win32' ? 'verible-verilog-format.exe' : 'verible-verilog-format');
    fs.mkdirSync(path.dirname(yosysExe), { recursive: true });
    fs.mkdirSync(path.dirname(veribleExe), { recursive: true });
    fs.writeFileSync(yosysExe, '#!/bin/sh\n');
    fs.writeFileSync(veribleExe, '#!/bin/sh\n');

    const cands = toolPaths.toolCandidates('verible-verilog-format', '', yosysExe);
    assert.ok(cands.includes(veribleExe), `expected ${veribleExe} in candidates: ${cands.join(', ')}`);
  } finally {
    fs.rmSync(customBase, { recursive: true, force: true });
  }
});

test('install-deps scripts include Verible, common rtlstudio root, and write-permission warning', () => {
  const { spawnSync } = require('child_process');
  const shPath = path.join(__dirname, '..', 'scripts', 'install-deps.sh');
  const psPath = path.join(__dirname, '..', 'scripts', 'install-deps.ps1');
  const shText = fs.readFileSync(shPath, 'utf8');
  const psText = fs.readFileSync(psPath, 'utf8');

  assert.match(shText, /install-verible\.sh/, 'install-deps.sh must invoke install-verible.sh');
  assert.match(shText, /rtlstudio/, 'install-deps.sh must normalize under rtlstudio');
  assert.match(shText, /WARNING: No write permission to installation folder/, 'install-deps.sh must warn on unwritable dir');

  assert.match(psText, /install-verible\.ps1/, 'install-deps.ps1 must invoke install-verible.ps1');
  assert.match(psText, /rtlstudio/, 'install-deps.ps1 must normalize under rtlstudio');
  assert.match(psText, /WARNING: No write permission to installation folder/, 'install-deps.ps1 must warn on unwritable dir');

  if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-sh-ro-'));
    const roDir = path.join(tmp, 'locked');
    fs.mkdirSync(roDir, { mode: 0o555 });
    fs.chmodSync(roDir, 0o555);
    try {
      const r = spawnSync('bash', [shPath, roDir], { encoding: 'utf8' });
      assert.notEqual(r.status, 0, 'install-deps.sh should exit non-zero on read-only target');
      assert.match(r.stderr || '', /WARNING: No write permission to installation folder/);
    } finally {
      fs.chmodSync(roDir, 0o755);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});