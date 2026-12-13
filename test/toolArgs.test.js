'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT_ROOT = path.resolve(__dirname, '..');
const toolArgs = require('../src/toolArgs');
const settingsStore = require('../src/settingsStore');
const { RtlProjectManager } = require('../src/projectManager');

test('splitArgs handles whitespace, quotes, and escapes accurately', () => {
  assert.deepEqual(toolArgs.splitArgs(''), []);
  assert.deepEqual(toolArgs.splitArgs('   \t\n  '), []);
  assert.deepEqual(toolArgs.splitArgs(null), []);
  assert.deepEqual(
    toolArgs.splitArgs('-frelaxed -Wno-hide -gWIDTH=16'),
    ['-frelaxed', '-Wno-hide', '-gWIDTH=16']
  );
  assert.deepEqual(
    toolArgs.splitArgs('--define "FOO=bar baz" \'-I/path with spaces\' --trace-fst'),
    ['--define', 'FOO=bar baz', '-I/path with spaces', '--trace-fst']
  );
  assert.deepEqual(
    toolArgs.splitArgs('-DMSG=\\"hi\\" -Ifoo\\ bar'),
    ['-DMSG="hi"', '-Ifoo bar']
  );
  assert.deepEqual(
    toolArgs.splitArgs(['-a -b', '-c']),
    ['-a', '-b', '-c']
  );
});

test('getCompileArgs and getSimArgs keep compilation and simulation arguments strictly separate', () => {
  const cfg = toolArgs.normalizeToolArgs({
    ghdlCompileArgs: ' -frelaxed -gWIDTH=16 ',
    ghdlSimArgs: '--stop-time=10us --wave=out.ghw',
    verilatorCompileArgs: '--trace-fst -Wno-WIDTHEXPAND',
    verilatorSimArgs: '+verilator+seed+42 +trace',
    slangCompileArgs: '-DDEBUG=1 -Irtl/inc',
    slangSimArgs: '--ignore-unknown-modules',
    yosysCompileArgs: '-q -v 2',
    yosysSimArgs: '-n 100 -clock clk'
  });

  assert.deepEqual(toolArgs.getCompileArgs('ghdl', cfg), ['-frelaxed', '-gWIDTH=16']);
  assert.deepEqual(toolArgs.getSimArgs('ghdl', cfg), ['--stop-time=10us', '--wave=out.ghw']);

  assert.deepEqual(toolArgs.getCompileArgs('verilator', cfg), ['--trace-fst', '-Wno-WIDTHEXPAND']);
  assert.deepEqual(toolArgs.getSimArgs('verilator', cfg), ['+verilator+seed+42', '+trace']);

  assert.deepEqual(toolArgs.getCompileArgs('slang', cfg), ['-DDEBUG=1', '-Irtl/inc']);
  assert.deepEqual(toolArgs.getSimArgs('slang', cfg), ['--ignore-unknown-modules']);

  assert.deepEqual(toolArgs.getCompileArgs('yosys', cfg), ['-q', '-v', '2']);
  assert.deepEqual(toolArgs.getSimArgs('yosys', cfg), ['-n', '100', '-clock', 'clk']);
});

test('buildVerilatorCompileArgs and buildGhdlSimArgs construct expected command lines', () => {
  const vArgs = toolArgs.buildVerilatorCompileArgs({
    topModule: 'tb_top',
    files: ['/tmp/dut.sv', '/tmp/tb_top.sv'],
    extraCompileArgs: ['--trace-fst', '-Wno-WIDTHEXPAND'],
    outDir: '/tmp/obj_dir'
  });
  assert.deepEqual(vArgs, [
    '--binary',
    '--Mdir', '/tmp/obj_dir',
    '--top-module', 'tb_top',
    '--trace-fst',
    '-Wno-WIDTHEXPAND',
    '/tmp/dut.sv',
    '/tmp/tb_top.sv'
  ]);

  // If user already supplies --lint-only, do not force --binary
  const vLintArgs = toolArgs.buildVerilatorCompileArgs({
    topModule: 'dut',
    files: ['/tmp/dut.sv'],
    extraCompileArgs: ['--lint-only', '-Wall']
  });
  assert.ok(!vLintArgs.includes('--binary'));
  assert.ok(vLintArgs.includes('--lint-only'));

  const gSim = toolArgs.buildGhdlSimArgs({
    stdFlag: '--std=08',
    workArg: ['--work=work'],
    topModule: 'cpu_tb',
    extraSimArgs: ['--stop-time=5us', '--wave=cpu.ghw']
  });
  assert.deepEqual(gSim, [
    '-r', '--std=08', '--work=work', '-fsynopsys', 'cpu_tb', '--stop-time=5us', '--wave=cpu.ghw'
  ]);
});

test('package.json declares compile and simulation extra argument settings as Global Settings under rtlStudio.*', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.displayName, 'RTLStudio');
  assert.equal(pkg.contributes.configuration.title, 'RTLStudio');
  assert.equal(pkg.contributes.viewsContainers.activitybar[0].title, 'RTLStudio');

  const props = pkg.contributes.configuration.properties;
  const legacyKeys = Object.keys(props).filter(k => k.startsWith('rtlSchematic.'));
  assert.deepEqual(legacyKeys, [], `No rtlSchematic.* settings should remain in package.json: ${legacyKeys.join(', ')}`);

  for (const key of toolArgs.TOOL_ARG_KEYS) {
    const fullKey = `rtlStudio.${key}`;
    assert.ok(props[fullKey], `Missing package.json configuration property: ${fullKey}`);
    assert.equal(props[fullKey].type, 'string');
    assert.equal(props[fullKey].default, '');
    assert.equal(props[fullKey].scope, 'application', `${fullKey} must be scoped to Global Settings (application)`);
    assert.ok(typeof props[fullKey].description === 'string' && props[fullKey].description.length > 10);
  }
});

test('RTLStudio branding replaces RTL Schematic Viewer in menus and documentation', () => {
  for (const rel of ['package.json', 'README.md', 'USER_GUIDE.md']) {
    const content = fs.readFileSync(path.join(EXT_ROOT, rel), 'utf8');
    assert.ok(!/schematic viewer/i.test(content), `${rel} should not reference "Schematic Viewer"`);
  }
  const sidebarSrc = fs.readFileSync(path.join(EXT_ROOT, 'src', 'sidebarViews.js'), 'utf8');
  assert.ok(sidebarSrc.includes('...TOOL_ARG_KEYS'), 'GLOBAL_TOOL_KEYS in sidebarViews.js must include all TOOL_ARG_KEYS');
  assert.ok(sidebarSrc.includes("'rtlStudio'"), 'sidebarViews.js should target rtlStudio settings section');
});

test('settingsStore and RtlProjectManager persist toolArgs cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rtl-toolargs-'));
  try {
    const pm = new RtlProjectManager(tmp);
    pm.initialize();
    pm.updateSettings({
      ghdlCompileArgs: '-frelaxed -gN=8',
      ghdlSimArgs: '--stop-time=1us',
      verilatorCompileArgs: '--trace-fst',
      verilatorSimArgs: '+seed=7'
    });

    const reloaded = new RtlProjectManager(tmp);
    reloaded.initialize();
    const s = reloaded.getSettings();
    assert.equal(s.toolArgs.ghdlCompileArgs, '-frelaxed -gN=8');
    assert.equal(s.toolArgs.ghdlSimArgs, '--stop-time=1us');
    assert.equal(s.toolArgs.verilatorCompileArgs, '--trace-fst');
    assert.equal(s.toolArgs.verilatorSimArgs, '+seed=7');
    assert.equal(s.toolArgs.slangCompileArgs, '');
    assert.equal(s.toolArgs.yosysSimArgs, '');

    const flat = settingsStore.toConfigKeys(s);
    assert.equal(flat['rtlStudio.ghdlCompileArgs'], '-frelaxed -gN=8');
    assert.equal(flat['rtlStudio.ghdlSimArgs'], '--stop-time=1us');
    assert.equal(flat['rtlStudio.verilatorCompileArgs'], '--trace-fst');
    assert.equal(flat['rtlStudio.verilatorSimArgs'], '+seed=7');

    const roundtrip = settingsStore.fromConfigKeys(flat);
    assert.deepEqual(roundtrip.toolArgs, s.toolArgs);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sidebar ConfigurationWebviewProvider renders and wires all compile & simulation argument inputs', () => {
  const src = fs.readFileSync(path.join(EXT_ROOT, 'src', 'sidebarViews.js'), 'utf8');
  assert.ok(src.includes('Extra Tool Arguments (Compilation &amp; Simulation)'), 'Should render Extra Tool Arguments section');
  assert.ok(src.includes('TOOL_ARG_SPECS'), 'Should iterate TOOL_ARG_SPECS for per-tool cards');
  assert.ok(src.includes('TOOL_ARG_KEYS'), 'Should sync and wire all TOOL_ARG_KEYS');
  assert.ok(src.includes('Compilation Arguments'), 'Should label compilation argument inputs');
  assert.ok(src.includes('Simulation Arguments'), 'Should label simulation argument inputs');
});

test('CLI runners wire compile args and simulation args separately', () => {
  const diagSrc = fs.readFileSync(path.join(EXT_ROOT, 'src', 'hdlDiagnostics.js'), 'utf8');
  assert.ok(diagSrc.includes("getCompileArgs('slang'"), 'hdlDiagnostics should append slangCompileArgs');
  assert.ok(diagSrc.includes("getCompileArgs('ghdl'"), 'hdlDiagnostics should append ghdlCompileArgs');

  const yosysSrc = fs.readFileSync(path.join(EXT_ROOT, 'src', 'yosysRunner.js'), 'utf8');
  assert.ok(yosysSrc.includes("getCompileArgs('yosys'"), 'yosysRunner should append yosysCompileArgs');
  assert.ok(yosysSrc.includes("getCompileArgs('ghdl'"), 'yosysRunner should append ghdlCompileArgs');
  assert.ok(yosysSrc.includes("getCompileArgs('slang'"), 'yosysRunner should append slangCompileArgs');

  const slangTbSrc = fs.readFileSync(path.join(EXT_ROOT, 'src', 'slangTbRunner.js'), 'utf8');
  assert.ok(slangTbSrc.includes("getCompileArgs('slang'"), 'slangTbRunner should append slangCompileArgs');

  const extSrc = fs.readFileSync(path.join(EXT_ROOT, 'src', 'extension.js'), 'utf8');
  assert.ok(extSrc.includes("getCompileArgs('ghdl'"), 'extension runTestbench should pass ghdlCompileArgs');
  assert.ok(extSrc.includes("getSimArgs('ghdl'"), 'extension runTestbench should pass ghdlSimArgs');
  assert.ok(extSrc.includes("getCompileArgs('verilator'"), 'extension runTestbench should pass verilatorCompileArgs');
  assert.ok(extSrc.includes("getSimArgs('verilator'"), 'extension runTestbench should pass verilatorSimArgs');
  assert.ok(extSrc.includes("getCompileArgs('slang'"), 'extension runTestbench should pass slangCompileArgs');
});
