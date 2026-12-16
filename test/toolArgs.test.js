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
    '-Wno-TIMESCALEMOD',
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

  const gSimDefault = toolArgs.buildGhdlSimArgs({
    stdFlag: '--std=08',
    workArg: ['--work=work'],
    topModule: 'cpu_tb'
  });
  assert.deepEqual(gSimDefault, [
    '-r', '--std=08', '--work=work', '-fsynopsys', 'cpu_tb', '--fst=cpu_tb.fst'
  ]);

  const gSimNoWave = toolArgs.buildGhdlSimArgs({
    stdFlag: '--std=08',
    workArg: ['--work=work'],
    topModule: 'cpu_tb',
    generateWaveform: false
  });
  assert.deepEqual(gSimNoWave, [
    '-r', '--std=08', '--work=work', '-fsynopsys', 'cpu_tb'
  ]);

  const gSimWithStop = toolArgs.buildGhdlSimArgs({
    stdFlag: '--std=08',
    workArg: ['--work=work'],
    topModule: 'cpu_tb',
    extraSimArgs: ['--stop-time=10us']
  });
  assert.deepEqual(gSimWithStop, [
    '-r', '--std=08', '--work=work', '-fsynopsys', 'cpu_tb', '--fst=cpu_tb.fst', '--stop-time=10us'
  ]);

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

test('buildVerilatorWaveHookCode and hasDumpfileCall handle SV waveform injection cleanly', () => {
  const hook = toolArgs.buildVerilatorWaveHookCode({
    topModule: 'counter_down_tb',
    waveFileName: 'counter_down_tb.fst'
  });
  assert.ok(hook.includes('module __rtl_studio_wave_hook;'));
  assert.ok(hook.includes('$dumpfile("counter_down_tb.fst");'));
  assert.ok(hook.includes('$dumpvars(0, counter_down_tb);'));
  assert.ok(hook.includes('bind counter_down_tb __rtl_studio_wave_hook __rtl_wave_inst();'));

  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rtl-dumpcheck-'));
  try {
    const noDump = path.join(tmp, 'tb1.sv');
    const commentedDump = path.join(tmp, 'tb2.sv');
    const withDump = path.join(tmp, 'tb3.sv');
    fs.writeFileSync(noDump, 'module tb1; initial $display("hi"); endmodule\n', 'utf8');
    fs.writeFileSync(commentedDump, 'module tb2;\n// $dumpfile("x.vcd");\nendmodule\n', 'utf8');
    fs.writeFileSync(withDump, 'module tb3; initial begin $dumpfile("a.vcd"); $dumpvars(0, tb3); end endmodule\n', 'utf8');

    assert.equal(toolArgs.hasDumpfileCall([noDump]), false);
    assert.equal(toolArgs.hasDumpfileCall([commentedDump]), false);
    assert.equal(toolArgs.hasDumpfileCall([noDump, withDump]), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

test('sidebar webview removes Project Sources, Language Standards, and Extension Settings in favor of Global Settings', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
  const props = pkg.contributes.configuration.properties;
  for (const key of ['yosysPath', 'slangPath', 'ghdlPath', 'dotPath', 'enableLinting', 'lintOnOpen', 'showCodeLenses', 'hideClkRstByDefault']) {
    assert.equal(props[`rtlStudio.${key}`].scope, 'application', `rtlStudio.${key} must be scoped to Global Settings (application)`);
  }

  const src = fs.readFileSync(path.join(EXT_ROOT, 'src', 'sidebarViews.js'), 'utf8');
  const configWebviewIdx = src.indexOf('class ConfigurationWebviewProvider');
  assert.ok(configWebviewIdx > 0, 'ConfigurationWebviewProvider must exist in sidebarViews.js');
  const webviewSrc = src.slice(configWebviewIdx);
  assert.ok(!webviewSrc.includes('Extra Tool Arguments (Compilation &amp; Simulation)'), 'Extra Tool Arguments should not be rendered in the sidebar');
  assert.ok(!webviewSrc.includes('tool-arg-card'), 'Sidebar should not render per-tool argument cards');
  assert.ok(!webviewSrc.includes('Project Sources &amp; Libraries'), 'Project Sources & Libraries should not be duplicated in the configuration sidebar');
  assert.ok(!webviewSrc.includes('Project Language Standards'), 'Project Language Standards should not be duplicated in the configuration sidebar');
  assert.ok(!webviewSrc.includes('id="enableLinting"'), 'Extension Settings checkboxes should not be rendered in the sidebar');
  assert.ok(!webviewSrc.includes('id="yosysPath"'), 'Extension Settings tool path inputs should not be rendered in the sidebar');
  assert.ok(webviewSrc.includes("'@ext:2siliconai.rtl-studio'"), 'Open Global Settings button should filter directly to RTLStudio extension settings');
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

test('clearing or unsetting a Global extra tool argument immediately takes effect and clears .rtl-studio.json', () => {
  const Module = require('module');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rtl-clear-args-'));
  const globalStore = {
    ghdlCompileArgs: '-frelaxed',
    ghdlSimArgs: '--frelaxed'
  };

  const mockVscode = {
    ViewColumn: { One: 1, Beside: -2 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    TreeItem: class { constructor(l, s) { this.label = l; this.collapsibleState = s; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} },
    workspace: {
      getConfiguration: () => ({
        get: (k, d) => (globalStore[k] !== undefined ? globalStore[k] : d),
        inspect: (k) => ({ key: k, defaultValue: '', globalValue: globalStore[k] })
      })
    }
  };

  const origLoad = Module._load;
  const extPath = require.resolve('../src/extension');
  delete require.cache[extPath];
  Module._load = function (req) {
    if (req === 'vscode') return mockVscode;
    return origLoad.apply(this, arguments);
  };

  try {
    const ext = require('../src/extension');
    const pm = new RtlProjectManager(tmp);
    pm.initialize();

    // 1. User sets both compile and simulation args in Global Settings
    ext.captureSettingsIntoFile(pm);
    assert.deepEqual(toolArgs.getCompileArgs('ghdl', ext.getToolArgs(pm)), ['-frelaxed']);
    assert.deepEqual(toolArgs.getSimArgs('ghdl', ext.getToolArgs(pm)), ['--frelaxed']);
    assert.equal(pm.getSettings().toolArgs.ghdlSimArgs, '--frelaxed');

    // 2. User unsets / resets ghdlSimArgs in Global Settings (globalValue becomes undefined)
    delete globalStore.ghdlSimArgs;
    ext.captureSettingsIntoFile(pm);
    assert.deepEqual(toolArgs.getCompileArgs('ghdl', ext.getToolArgs(pm)), ['-frelaxed']);
    assert.deepEqual(toolArgs.getSimArgs('ghdl', ext.getToolArgs(pm)), [], 'unset ghdlSimArgs must not resurrect stale value');
    assert.equal(pm.getSettings().toolArgs.ghdlSimArgs, '', '.rtl-studio.json must be cleared when Global Setting is unset');

    // 3. Even if .rtl-studio.json still had a stale value from an older version, getToolArgs ignores it
    pm.updateSettings({ ghdlSimArgs: '--stale-flag' });
    assert.deepEqual(toolArgs.getSimArgs('ghdl', ext.getToolArgs(pm)), [], 'stale .rtl-studio.json toolArgs must not override unset Global Setting');
  } finally {
    Module._load = origLoad;
    delete require.cache[extPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
