'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  detectPypelinecKind,
  isPipelinecFile,
  isPypelineFile,
  isPypelinecFile,
  parsePipelinecFile,
  parsePypelineFile,
  resolvePipelinecExecutable,
  buildPipelinecEnv,
  buildPipelinecCompileArgs,
  buildPipelinecSimCommand,
  findGeneratedHdlTop,
  findPipelinecWaveforms
} = require('../src/pipelinecSupport');
const { HdlProjectIndex, isHdlFile } = require('../src/hdlIndex');
const { RtlProjectManager } = require('../src/projectManager');
const { TOOL_ARG_SPECS } = require('../src/toolArgs');

const SAMPLE_PIPELINEC = `
#pragma PART "xc7a35ticsg324-1L"
#include "uintN_t.h"
#include "wire.h"

typedef struct blink_out_t {
  uint1_t led;
} blink_out_t;

// Helper incrementer
uint25_t inc_counter(uint25_t val) {
  return val + 1;
}

#pragma MAIN_MHZ blinky 25.0
blink_out_t blinky(uint1_t en) {
  static uint25_t counter = 0;
  blink_out_t o;
  if (en) {
    counter = inc_counter(counter);
  }
  o.led = counter >> 24;
  return o;
}
`;

const SAMPLE_PYPELINE = `
from pypeline import MAIN, Reg, Wire, Output, uint1_t, uint32_t, make_clock, make_reset

clk = make_clock(25.0)
rst: Wire[uint1_t] = make_reset()

@interface
class LedBus:
    led: Output[uint1_t]

def step_count(val: uint32_t) -> uint32_t:
    return val + 1

@MAIN(25.0)
def blink_top(en: uint1_t) -> uint1_t:
    counter: Reg[uint32_t] = 0
    if en:
        counter = step_count(counter)
    return counter[24]
`;

test('detectPypelinecKind: dedicated extensions and content-aware shared extensions', () => {
  assert.equal(detectPypelinecKind('foo.pc', ''), 'pipelinec');
  assert.equal(detectPypelinecKind('foo.pch', ''), 'pipelinec');
  assert.equal(detectPypelinecKind('foo.pipelinec', ''), 'pipelinec');
  assert.equal(detectPypelinecKind('bar.pyp', ''), 'pypeline');
  assert.equal(detectPypelinecKind('bar.pypeline', ''), 'pypeline');

  assert.equal(detectPypelinecKind('blinky.c', SAMPLE_PIPELINEC), 'pipelinec');
  assert.equal(isPipelinecFile('blinky.c', SAMPLE_PIPELINEC), true);
  assert.equal(isPypelineFile('blinky.c', SAMPLE_PIPELINEC), false);

  assert.equal(detectPypelinecKind('blinky.py', SAMPLE_PYPELINE), 'pypeline');
  assert.equal(isPypelineFile('blinky.py', SAMPLE_PYPELINE), true);
  assert.equal(isPipelinecFile('blinky.py', SAMPLE_PYPELINE), false);

  // Regular C and Python files must NOT be misclassified
  const ordinaryC = '#include <stdio.h>\nint main(void) { printf("hello\\n"); return 0; }\n';
  const ordinaryPy = 'import os\ndef main():\n    print(os.getcwd())\n';
  assert.equal(detectPypelinecKind('hello.c', ordinaryC), null);
  assert.equal(detectPypelinecKind('hello.py', ordinaryPy), null);
  assert.equal(isPypelinecFile('hello.c', ordinaryC), false);
  assert.equal(isPypelinecFile('hello.py', ordinaryPy), false);
  assert.equal(isHdlFile('hello.c', ordinaryC), false);
  assert.equal(isHdlFile('hello.py', ordinaryPy), false);
  assert.equal(isHdlFile('blinky.c', SAMPLE_PIPELINEC), true);
  assert.equal(isHdlFile('blinky.py', SAMPLE_PYPELINE), true);
});

test('parsePipelinecFile extracts #pragma MAIN_MHZ, functions, typedefs, registers, and call hierarchy', () => {
  const res = parsePipelinecFile('/tmp/blinky.c', SAMPLE_PIPELINEC);
  const byName = new Map(res.symbols.map(s => [s.name, s]));

  assert.equal(byName.get('blinky').kind, 'module');
  assert.equal(byName.get('blinky').isMain, true);
  assert.equal(byName.get('blinky').clockMhz, 25.0);
  assert.equal(byName.get('blinky').isPipelinec, true);
  assert.equal(byName.get('inc_counter').kind, 'function');
  assert.equal(byName.get('blink_out_t').kind, 'typedef');
  assert.equal(byName.get('counter').kind, 'signal');
  assert.equal(byName.get('counter').isReg, true);
  assert.equal(byName.get('xc7a35ticsg324-1L').kind, 'constant');

  const callEdge = res.instantiations.find(i => i.parent === 'blinky' && i.childType === 'inc_counter');
  assert.ok(callEdge, 'expected blinky -> inc_counter call hierarchy edge');
});

test('parsePypelineFile extracts @MAIN, @interface, Reg/Wire signals, and call hierarchy', () => {
  const res = parsePypelineFile('/tmp/blinky.py', SAMPLE_PYPELINE);
  const byName = new Map(res.symbols.map(s => [s.name, s]));

  assert.equal(byName.get('blink_top').kind, 'module');
  assert.equal(byName.get('blink_top').isMain, true);
  assert.equal(byName.get('blink_top').clockMhz, 25.0);
  assert.equal(byName.get('blink_top').isPypeline, true);
  assert.equal(byName.get('step_count').kind, 'function');
  assert.equal(byName.get('LedBus').kind, 'interface');
  assert.equal(byName.get('counter').kind, 'signal');
  assert.equal(byName.get('counter').isReg, true);
  assert.equal(byName.get('clk').kind, 'signal');
  assert.equal(byName.get('rst').kind, 'signal');

  const callEdge = res.instantiations.find(i => i.parent === 'blink_top' && i.childType === 'step_count');
  assert.ok(callEdge, 'expected blink_top -> step_count call hierarchy edge');
});

test('HdlProjectIndex indexes PipelineC & Pypeline files and resolves definitions/references', () => {
  const idx = new HdlProjectIndex();
  idx.indexFileText('/tmp/blinky.c', SAMPLE_PIPELINEC);
  idx.indexFileText('/tmp/blinky.py', SAMPLE_PYPELINE);

  const pcDefs = idx.findDefinitions('blinky');
  assert.equal(pcDefs.length, 1);
  assert.equal(pcDefs[0].isPipelinec, true);

  const pypDefs = idx.findDefinitions('blink_top');
  assert.equal(pypDefs.length, 1);
  assert.equal(pypDefs[0].isPypeline, true);

  const refs = idx.findReferences('inc_counter');
  assert.ok(refs.length >= 2, 'expected declaration + call site reference for inc_counter');
});

test('RtlProjectManager discovers PipelineC & Pypeline @MAIN/#pragma MAIN testbench entries', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtlstudio-pc-pm-'));
  try {
    const pcFile = path.join(tmpDir, 'blinky.pc');
    const pypFile = path.join(tmpDir, 'blinky.pyp');
    fs.writeFileSync(pcFile, SAMPLE_PIPELINEC, 'utf8');
    fs.writeFileSync(pypFile, SAMPLE_PYPELINE, 'utf8');

    const idx = new HdlProjectIndex();
    idx.indexFileFromDisk(pcFile);
    idx.indexFileFromDisk(pypFile);

    const pm = new RtlProjectManager(tmpDir);
    pm.addProject('pc_proj');
    pm.addSourceFolder(tmpDir);
    const tbs = pm.getTestbenchEntries(idx);
    const pcTb = tbs.find(t => t.name === 'blinky');
    const pypTb = tbs.find(t => t.name === 'blink_top');

    assert.ok(pcTb && pcTb.isPipelinec, 'expected PipelineC MAIN entry in testbenches');
    assert.ok(pypTb && pypTb.isPypeline, 'expected Pypeline MAIN entry in testbenches');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildPipelinecCompileArgs and buildPipelinecSimCommand support comb/autopipeline and all backends', () => {
  const combArgs = buildPipelinecCompileArgs({
    filePath: '/proj/blinky.c',
    outDir: '/proj/out',
    topModule: 'blinky',
    mode: 'comb',
    extraCompileArgs: '--edaplay'
  });
  assert.deepEqual(combArgs, ['/proj/blinky.c', '--out_dir', '/proj/out', '--top', 'blinky', '--comb', '--edaplay']);

  const autoArgs = buildPipelinecCompileArgs({
    filePath: '/proj/blinky.c',
    outDir: '/proj/out',
    mode: 'autopipeline'
  });
  assert.equal(autoArgs.includes('--comb'), false);

  const pypAuto = buildPipelinecSimCommand({
    filePath: '/proj/blinky.pyp',
    kind: 'pypeline',
    simBackend: 'auto',
    generateWaveform: true
  });
  assert.equal(pypAuto.runner, 'python');
  assert.equal(pypAuto.backend, 'native');
  assert.deepEqual(pypAuto.args, ['/proj/blinky.pyp']);

  const pcAuto = buildPipelinecSimCommand({
    filePath: '/proj/blinky.pc',
    kind: 'pipelinec',
    outDir: '/proj/out',
    mode: 'comb',
    simBackend: 'auto'
  });
  assert.equal(pcAuto.runner, 'pipelinec');
  assert.equal(pcAuto.backend, 'verilator');
  assert.ok(pcAuto.args.includes('--sim'));
  assert.ok(pcAuto.args.includes('--verilator'));
  assert.ok(pcAuto.args.includes('--comb'));

  const pypGhdl = buildPipelinecSimCommand({
    filePath: '/proj/blinky.pyp',
    kind: 'pypeline',
    outDir: '/proj/out',
    mode: 'autopipeline',
    simBackend: 'ghdl'
  });
  assert.equal(pypGhdl.runner, 'pipelinec');
  assert.equal(pypGhdl.backend, 'ghdl');
  assert.ok(pypGhdl.args.includes('--ghdl'));
  assert.equal(pypGhdl.args.includes('--comb'), false);
});

test('buildPipelinecEnv sets OSS_CAD_SUITE and PYTHONPATH', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtlstudio-pc-env-'));
  try {
    const repo = path.join(tmpDir, 'PipelineC');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'include'), { recursive: true });
    const suite = path.join(tmpDir, 'oss-cad-suite');
    fs.mkdirSync(path.join(suite, 'bin'), { recursive: true });
    const yosysBin = path.join(suite, 'bin', 'yosys');
    fs.writeFileSync(yosysBin, '', 'utf8');

    const env = buildPipelinecEnv({ PATH: '/usr/bin' }, { repoRoot: repo, yosysPath: yosysBin, pythonPath: '/usr/local/bin/python3' });
    assert.equal(env.OSS_CAD_SUITE, suite);
    assert.ok(env.PATH.startsWith('/usr/local/bin:'));
    assert.ok(env.PYTHONPATH.includes(path.join(repo, 'src')));
    assert.ok(env.PYTHONPATH.includes(path.join(repo, 'include')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('findGeneratedHdlTop and findPipelinecWaveforms locate outputs cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtlstudio-pc-out-'));
  try {
    const topDir = path.join(tmpDir, 'top');
    fs.mkdirSync(topDir, { recursive: true });
    const topVhd = path.join(topDir, 'top.vhd');
    fs.writeFileSync(topVhd, 'entity top is end top;', 'utf8');

    const foundTop = findGeneratedHdlTop(tmpDir, 'top');
    assert.ok(foundTop);
    assert.equal(foundTop.file, topVhd);
    assert.equal(foundTop.topModule, 'top');

    const vcdPath = path.join(tmpDir, 'dump.vcd');
    const fstPath = path.join(tmpDir, 'dump.fst');
    fs.writeFileSync(vcdPath, '$end', 'utf8');
    fs.writeFileSync(fstPath, 'FST', 'utf8');
    // Match mtimes to verify .fst preference on tie
    const now = new Date();
    fs.utimesSync(vcdPath, now, now);
    fs.utimesSync(fstPath, now, now);

    const waves = findPipelinecWaveforms([tmpDir], Date.now() - 5000);
    assert.equal(waves.length, 2);
    assert.equal(waves[0].ext, '.fst');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolvePipelinecExecutable resolves repo root containing src/pypelinec', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtlstudio-pc-bin-'));
  try {
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const pypBin = path.join(srcDir, 'pypelinec');
    fs.writeFileSync(pypBin, '#!/usr/bin/env python3\n', 'utf8');

    const res = resolvePipelinecExecutable(tmpDir);
    assert.equal(res.found, true);
    assert.equal(res.bin, pypBin);
    assert.equal(res.repoRoot, tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolvePythonBinary with minMinor: 10 avoids Python 3.9 and selects 3.10+', () => {
  const { resolvePythonBinary } = require('../src/verificationRunners');
  const pyBin = resolvePythonBinary('', '', { minMinor: 10 });
  assert.ok(pyBin && pyBin !== '/usr/bin/python3', `expected Python 3.10+, got ${pyBin}`);
});

test('package.json manifest and grammar files are valid for v0.12.4 PipelineC & Pypeline', () => {
  const root = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.12.4');

  const langIds = new Set(pkg.contributes.languages.map(l => l.id));
  assert.ok(langIds.has('pipelinec'));
  assert.ok(langIds.has('pypeline'));

  const scopes = new Map(pkg.contributes.grammars.map(g => [g.scopeName, g]));
  assert.ok(scopes.has('source.pipelinec'));
  assert.ok(scopes.has('pipelinec.injection'));
  assert.deepEqual(scopes.get('pipelinec.injection').injectTo, ['source.c', 'source.cpp']);
  assert.ok(scopes.has('source.pypeline'));
  assert.ok(scopes.has('pypeline.injection'));
  assert.deepEqual(scopes.get('pypeline.injection').injectTo, ['source.python']);

  for (const g of pkg.contributes.grammars) {
    const abs = path.join(root, g.path);
    assert.ok(fs.existsSync(abs), `grammar missing: ${g.path}`);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(abs, 'utf8')));
  }

  for (const l of pkg.contributes.languages) {
    const abs = path.join(root, l.configuration);
    assert.ok(fs.existsSync(abs), `language-configuration missing: ${l.configuration}`);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(abs, 'utf8')));
  }

  assert.ok(TOOL_ARG_SPECS.some(s => s.tool === 'pipelinec'));
  assert.ok(pkg.contributes.configuration.properties['rtlStudio.pipelinecPath']);
  assert.ok(pkg.contributes.configuration.properties['rtlStudio.pipelinecMode']);
  assert.ok(pkg.contributes.configuration.properties['rtlStudio.pipelinecSimBackend']);
  assert.ok(pkg.contributes.configuration.properties['rtlStudio.pipelinecAutoOpenWaveform']);
});
