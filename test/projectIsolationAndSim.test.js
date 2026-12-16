'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { RtlProjectManager, MAX_WAVEFORM_HISTORY, formatWaveTimestamp } = require('../src/projectManager');
const { HdlProjectIndex } = require('../src/hdlIndex');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-studio-proj-iso-'));
}

test('Testbenches and waveforms are strictly scoped to the active project (no stale cross-project leaks)', () => {
  const ws = makeTempWorkspace();
  try {
    // Create two sibling project trees in the same workspace: mdp3 and risc5
    const mdp3Rtl = path.join(ws, 'mdp3', 'rtl');
    const mdp3Tb = path.join(ws, 'mdp3', 'tb');
    const mdp3Sim = path.join(ws, 'mdp3', 'sim', 'work');
    const risc5Rtl = path.join(ws, 'risc5', 'rtl');
    const risc5Tb = path.join(ws, 'risc5', 'tb');
    const risc5Sim = path.join(ws, 'risc5', 'sim', 'work');
    for (const d of [mdp3Rtl, mdp3Tb, mdp3Sim, risc5Rtl, risc5Tb, risc5Sim]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const mdp3TbFile = path.join(mdp3Tb, 'tb_mdp3_top.sv');
    const risc5TbFile = path.join(risc5Tb, 'tb_risc5_cpu.vhd');
    fs.writeFileSync(mdp3TbFile, 'module tb_mdp3_top; endmodule\n');
    fs.writeFileSync(risc5TbFile, 'entity tb_risc5_cpu is end entity;\narchitecture sim of tb_risc5_cpu is begin end architecture;\n');

    const mdp3Wave = path.join(mdp3Sim, 'mdp3_sim.fst');
    const risc5Wave = path.join(risc5Sim, 'risc5_sim.fst');
    fs.writeFileSync(mdp3Wave, 'MDP3WAVE');
    fs.writeFileSync(risc5Wave, 'RISC5WAVE');

    const idx = new HdlProjectIndex();
    idx.indexFileFromDisk(mdp3TbFile);
    idx.indexFileFromDisk(risc5TbFile);

    const pm = new RtlProjectManager(ws);
    pm.addProject('mdp3');
    pm.addSourceFolders([mdp3Rtl, mdp3Tb]);
    pm.recordTestbenchResult({ name: 'tb_mdp3_top', file: mdp3TbFile, passed: true, durationMs: 120, errors: 0, warnings: 0, log: 'ok' });

    assert.deepEqual(pm.getTestbenchEntries(idx).map(t => t.name), ['tb_mdp3_top']);
    assert.deepEqual(pm.getWaveformHistory().map(w => w.name), ['mdp3_sim.fst']);
    assert.equal(pm.getTbResults().length, 1);

    // Add new project 'risc5': saves mdp3 menus to .rtl-studio.json and starts clean slate
    pm.addProject('risc5', 'Generic Project', idx);
    assert.deepEqual(pm.getTestbenchEntries(idx), [], 'New project starts with empty Testbenches menu');
    assert.deepEqual(pm.getWaveformHistory(), [], 'New project starts with empty Waveform history');
    assert.deepEqual(pm.getTbResults(), [], 'New project starts with empty Testbench results');

    // Add risc5 folders: automatically discovers ONLY risc5 testbenches and risc5 waveforms
    pm.addSourceFolders([risc5Rtl, risc5Tb]);
    assert.deepEqual(pm.getTestbenchEntries(idx).map(t => t.name), ['tb_risc5_cpu']);
    assert.deepEqual(pm.getWaveformHistory().map(w => w.name), ['risc5_sim.fst']);
    assert.equal(pm.getTbResults().length, 0);

    // Verify mdp3 menus were persisted in .rtl-studio.json and restore cleanly on switch-back
    const savedJson = JSON.parse(fs.readFileSync(pm.getConfigPath(), 'utf8'));
    const savedMdp3 = savedJson.projects.find(p => p.name === 'mdp3');
    assert.ok(savedMdp3);
    assert.deepEqual(savedMdp3.testbenches.map(t => t.name), ['tb_mdp3_top']);
    assert.deepEqual(savedMdp3.waveformHistory.map(w => w.name), ['mdp3_sim.fst']);
    assert.equal(savedMdp3.tbResults.length, 1);

    pm.setActiveProject('mdp3', idx);
    assert.deepEqual(pm.getTestbenchEntries(idx).map(t => t.name), ['tb_mdp3_top']);
    assert.deepEqual(pm.getWaveformHistory().map(w => w.name), ['mdp3_sim.fst']);
    assert.equal(pm.getTbResults().length, 1);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Waveform archiving renames previous waveform to wave_{datetime}.fst, caps menu at 3, and keeps old files on disk', () => {
  const ws = makeTempWorkspace();
  try {
    const rtlDir = path.join(ws, 'risc5', 'rtl');
    const tbDir = path.join(ws, 'risc5', 'tb');
    const simDir = path.join(ws, 'risc5', 'sim', 'work');
    fs.mkdirSync(rtlDir, { recursive: true });
    fs.mkdirSync(tbDir, { recursive: true });
    fs.mkdirSync(simDir, { recursive: true });

    const pm = new RtlProjectManager(ws);
    pm.addProject('risc5');
    pm.addSourceFolders([rtlDir, tbDir]);

    const baseDates = [
      new Date(2026, 11, 16, 8, 10, 1),
      new Date(2026, 11, 16, 8, 10, 2),
      new Date(2026, 11, 16, 8, 10, 3),
      new Date(2026, 11, 16, 8, 10, 4)
    ];

    // Simulate 4 consecutive runs that each write tb_cpu.fst
    for (let i = 0; i < 4; i++) {
      if (i > 0) {
        const archived = pm.archivePreviousWaveform(simDir, baseDates[i]);
        assert.ok(archived, `Run ${i}: previous waveform should be archived`);
        assert.equal(archived.name, `wave_${formatWaveTimestamp(baseDates[i])}.fst`);
      }
      const startMs = Date.now();
      const wavePath = path.join(simDir, 'tb_cpu.fst');
      fs.writeFileSync(wavePath, `RUN_${i}`);
      pm.recordSimulationWaveforms(simDir, startMs);
      pm.recordTestbenchResult({ name: `tb_cpu_run_${i}`, file: wavePath, passed: true, durationMs: 50, errors: 0, warnings: 0, log: `run ${i}` });
    }

    // Menu history has at most 3 waveforms, with the newest (tb_cpu.fst) at the top
    const history = pm.getWaveformHistory();
    assert.equal(history.length, MAX_WAVEFORM_HISTORY);
    assert.equal(history.length, 3);
    assert.equal(history[0].name, 'tb_cpu.fst');
    assert.equal(history[1].name, 'wave_20261216_081004.fst');
    assert.equal(history[2].name, 'wave_20261216_081003.fst');

    // Oldest archived file (wave_20261216_081002.fst) is STILL kept on disk
    const onDisk = fs.readdirSync(simDir).filter(f => f.endsWith('.fst')).sort();
    assert.equal(onDisk.length, 4);
    assert.ok(onDisk.includes('wave_20261216_081002.fst'));

    // Newest testbench result is at the top of the list
    assert.equal(pm.getTbResults()[0].name, 'tb_cpu_run_3');

    // Clean simulation results task wipes sim/work and clears active project output menus
    const { simDir: cleanedDir, removedCount } = pm.cleanSimulationDir();
    assert.equal(path.resolve(cleanedDir), path.resolve(simDir));
    assert.equal(removedCount, 4);
    assert.deepEqual(fs.readdirSync(simDir), []);
    assert.deepEqual(pm.getWaveformHistory(), []);
    assert.deepEqual(pm.getTbResults(), []);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Tasks view, package.json, and extension.js wire rtlStudio.cleanSimResults', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(
    pkg.contributes.commands.some(c => c.command === 'rtlStudio.cleanSimResults'),
    'package.json should declare rtlStudio.cleanSimResults'
  );
  const sidebarSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'sidebarViews.js'), 'utf8');
  assert.match(sidebarSrc, /rtlStudio\.cleanSimResults/);
  assert.match(sidebarSrc, /getWaveformHistory/);

  const extSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'extension.js'), 'utf8');
  assert.match(extSrc, /rtlStudio\.cleanSimResults/);
  assert.match(extSrc, /archivePreviousWaveform/);
  assert.match(extSrc, /recordSimulationWaveforms/);
});
