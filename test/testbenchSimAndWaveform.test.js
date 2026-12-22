'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const EXT_ROOT = path.resolve(__dirname, '..');
const toolArgs = require('../src/toolArgs');

test('package.json and media icons wire Play (console) and Play-with-Waveform inline buttons on Testbenches', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
  const cmds = Object.fromEntries(pkg.contributes.commands.map(c => [c.command, c]));

  assert.ok(cmds['rtlStudio.runTestbench'], 'rtlStudio.runTestbench must be declared');
  assert.equal(cmds['rtlStudio.runTestbench'].title, 'Run Testbench (Console Output)');

  const waveCmd = cmds['rtlStudio.runTestbenchWithWaveform'];
  assert.ok(waveCmd, 'rtlStudio.runTestbenchWithWaveform must be declared');
  assert.equal(waveCmd.title, 'Run Simulation & Generate Waveform');
  assert.equal(waveCmd.icon.light, 'media/play-waveform-light.svg');
  assert.equal(waveCmd.icon.dark, 'media/play-waveform-dark.svg');
  assert.ok(fs.existsSync(path.join(EXT_ROOT, waveCmd.icon.light)), 'light play-waveform icon must exist');
  assert.ok(fs.existsSync(path.join(EXT_ROOT, waveCmd.icon.dark)), 'dark play-waveform icon must exist');

  const inlineMenus = pkg.contributes.menus['view/item/context']
    .filter(m => m.when === 'view == rtlStudio.testbenchesView && viewItem == hdlTestbench');
  const byCmd = Object.fromEntries(inlineMenus.map(m => [m.command, m.group]));
  assert.equal(byCmd['rtlStudio.runTestbench'], 'inline@1');
  assert.equal(byCmd['rtlStudio.runTestbenchWithWaveform'], 'inline@2');
  assert.equal(byCmd['rtlSchematic.openHierarchyItemSchematic'], 'inline@3');
});

test('extension.js separates console-only runTestbench from waveform-generating runTestbenchWithWaveform', () => {
  const extSrc = fs.readFileSync(path.join(EXT_ROOT, 'src', 'extension.js'), 'utf8');
  assert.ok(extSrc.includes("executeTestbench(node, { generateWaveform: false })"));
  assert.ok(extSrc.includes("executeTestbench(node, { generateWaveform: true })"));
  assert.ok(extSrc.includes("traceFlags: ['--trace-fst']"));
  assert.ok(extSrc.includes("traceFlags: ['--trace']"));
  assert.ok(extSrc.includes('schemaVersion: 13'), 'schematic cache key must include schemaVersion to invalidate stale empty graphs');
  assert.ok(extSrc.includes('if (isEmptySchematicGraph(cachedGraph)) cachedGraph = null;'), 'empty cached graphs must be ignored');
  assert.ok(extSrc.includes('await rebuildSchematicCache();'), 'Re-index HDL Workspace must clear and rebuild the schematic cache');
  assert.ok(extSrc.includes('cache.clear();'), 'rebuildSchematicCache must clear the persistent disk cache');
});

test('yosysRunner.js falls back to testbench schematic elaboration when Yosys returns an empty graph', () => {
  const yosysSrc = fs.readFileSync(path.join(EXT_ROOT, 'src', 'yosysRunner.js'), 'utf8');
  assert.ok(
    yosysSrc.includes('graph.topPorts.length === 0 && graph.blocks.length === 0 && graph.nets.length === 0'),
    'yosysRunner.js must detect empty graphs from portless testbenches and fall back to testbench elaboration'
  );
  assert.ok(yosysSrc.includes('elaborateTestbenchWithSlang('));
  assert.ok(yosysSrc.includes('elaborateVhdlTestbench('));
});

test('slangTbRunner builds schematic for portless SV testbenches when slang is installed', async () => {
  const counterDir = '/Users/manojv/Documents/git_repos/ip-cores/counter_test';
  const toolPaths = require('../src/toolPaths');
  const slangBin = toolPaths.findOnPath('slang');
  if (!fs.existsSync(counterDir) || !slangBin) return;
  const { elaborateTestbenchWithSlang } = require('../src/slangTbRunner');

  for (const [tbFile, dutFile, tbMod, dutInst] of [
    ['counter_down_tb.sv', 'counter_down.sv', 'counter_down_tb', 'u_dut'],
    ['counter_up_tb.sv', 'counter_up.sv', 'counter_up_tb', 'u_dut']
  ]) {
    const graph = await elaborateTestbenchWithSlang({
      slangPath: slangBin,
      targetFile: path.join(counterDir, tbFile),
      topModule: tbMod,
      projectRoot: counterDir,
      files: [path.join(counterDir, dutFile), path.join(counterDir, tbFile)]
    });
    assert.equal(graph.moduleName, tbMod);
    assert.ok(graph.blocks.some(b => b.displayName === dutInst || b.name === dutInst), `${tbMod} schematic must show DUT instance ${dutInst}`);
    assert.ok(graph.nets.length > 0, `${tbMod} schematic must include testbench nets`);
  }
});

test('Verilator runs counter_down_tb and counter_up_tb console-only vs waveform-enabled', () => {
  const verilatorBin = '/opt/homebrew/bin/verilator';
  const counterDir = '/Users/manojv/Documents/git_repos/ip-cores/counter_test';
  if (!fs.existsSync(verilatorBin) || !fs.existsSync(counterDir)) return;

  for (const [dutName, tbName] of [
    ['counter_down.sv', 'counter_down_tb.sv'],
    ['counter_up.sv', 'counter_up_tb.sv']
  ]) {
    const modName = tbName.replace(/\.sv$/, '');
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `rtl-sim-${modName}-`));
    try {
      const files = [path.join(counterDir, dutName), path.join(counterDir, tbName)];
      const objNoWave = path.join(tmp, 'obj_nowave');
      const noWaveArgs = toolArgs.buildVerilatorCompileArgs({
        topModule: modName,
        files,
        outDir: objNoWave
      });
      execFileSync(verilatorBin, noWaveArgs, { cwd: tmp, stdio: 'pipe' });
      const outNoWave = execFileSync(path.join(objNoWave, `V${modName}`), [], { cwd: tmp, encoding: 'utf8' });
      assert.ok(outNoWave.includes('ALL TESTS PASSED'), `${modName} console run should pass`);
      const waveFilesAfterConsole = fs.readdirSync(tmp).filter(f => /\.(fst|vcd|ghw)$/i.test(f));
      assert.deepEqual(waveFilesAfterConsole, [], 'Console-only run must not generate waveform files');

      // Now simulate with waveform hook and --trace-fst -> --trace fallback
      const objWave = path.join(tmp, 'obj_wave');
      let waveFile = '';
      for (const [traceFlag, ext] of [['--trace-fst', 'fst'], ['--trace', 'vcd']]) {
        const hookFile = path.join(tmp, `hook_${ext}.sv`);
        fs.writeFileSync(hookFile, toolArgs.buildVerilatorWaveHookCode({
          topModule: modName,
          waveFileName: `${modName}.${ext}`
        }), 'utf8');
        const waveArgs = toolArgs.buildVerilatorCompileArgs({
          topModule: modName,
          files: [...files, hookFile],
          extraCompileArgs: [traceFlag],
          outDir: objWave
        });
        try {
          execFileSync(verilatorBin, waveArgs, { cwd: tmp, stdio: 'pipe' });
          waveFile = path.join(tmp, `${modName}.${ext}`);
          break;
        } catch (_) {
          // Try next trace format fallback
        }
      }
      assert.ok(waveFile, `${modName} should compile with at least one Verilator trace format`);
      const outWave = execFileSync(path.join(objWave, `V${modName}`), [], { cwd: tmp, encoding: 'utf8' });
      assert.ok(outWave.includes('ALL TESTS PASSED'), `${modName} waveform run should pass`);
      assert.ok(fs.existsSync(waveFile) && fs.statSync(waveFile).size > 0, `Waveform file ${waveFile} should be non-empty`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
