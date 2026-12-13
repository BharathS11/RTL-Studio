'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { RtlProjectManager, CONFIG_FILENAME } = require('../src/projectManager');
const { HdlProjectIndex } = require('../src/hdlIndex');
const langStd = require('../src/languageStandards');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// 1. Multi-project isolation, persistence in .rtl-studio.json, and switching
// ---------------------------------------------------------------------------
test('Multiple projects keep independent sourceFolders, libraries, standards, and topModule across switches and reloads', () => {
  const ws = makeTmpDir('rtl-multiproj-');
  const dirA = path.join(ws, 'proj_a', 'rtl');
  const subA = path.join(dirA, 'sub');
  const dirB = path.join(ws, 'proj_b', 'hdl');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const fileA1 = path.join(dirA, 'top_a.v');
  const fileA2 = path.join(subA, 'leaf_a.v');
  const fileB1 = path.join(dirB, 'top_b.vhd');
  fs.writeFileSync(fileA1, 'module top_a; leaf_a u0(); endmodule\n');
  fs.writeFileSync(fileA2, 'module leaf_a; endmodule\n');
  fs.writeFileSync(fileB1, 'entity top_b is end entity top_b;\n');

  try {
    const pm = new RtlProjectManager(ws);

    // Create Project A and configure it
    pm.addProject('alpha');
    pm.addSourceFolders([dirA]);
    pm.addFilesToLibrary('rtl_a', [fileA1, fileA2]);
    pm.setLanguageStandards({ verilog: '1364-2001' });
    pm.setLibraryLanguageStandard('rtl_a', 'verilog', '1364-1995');
    pm.setFileLanguageOverride('rtl_a', fileA2, '1364-2005');
    pm.setTopModule('top_a', fileA1);

    // Create Project B (brings B into focus with clean settings)
    pm.addProject('beta');
    assert.equal(pm.getActiveProject().name, 'beta');
    assert.deepEqual(pm.getActiveProject().sourceFolders, []);
    assert.deepEqual(pm.getActiveProject().libraries, []);

    pm.addSourceFolders([dirB]);
    pm.addFilesToLibrary('vhdl_lib', [fileB1]);
    pm.setLanguageStandards({ vhdl: '93' });
    pm.setTopModule('top_b', fileB1);

    // Switch back to alpha -> alpha's settings come back into focus
    pm.setActiveProject('alpha');
    assert.equal(pm.getActiveProject().name, 'alpha');
    assert.equal(pm.getTopModule(), 'top_a');
    assert.deepEqual(pm.getActiveProject().sourceFolders, ['proj_a/rtl']);
    assert.equal(pm.isFileInProjectSourceFolders(fileA2), true, 'subfolder included automatically');
    assert.equal(pm.isFileInProjectSourceFolders(fileB1), false, 'other project folder excluded');
    assert.equal(pm.getEffectiveLanguageStandardsForFile(fileA1).verilog, '1364-1995', 'library override applies');
    assert.equal(pm.getEffectiveLanguageStandardsForFile(fileA2).verilog, '1364-2005', 'file override beats library');

    // Reload from .rtl-studio.json database file -> everything persisted
    const cfgPath = path.join(ws, CONFIG_FILENAME);
    assert.ok(fs.existsSync(cfgPath), '.rtl-studio.json database file written');
    const pm2 = new RtlProjectManager(ws);
    pm2.initialize();
    assert.equal(pm2.getActiveProject().name, 'alpha');
    assert.equal(pm2.getEffectiveLanguageStandardsForFile(fileA1).verilog, '1364-1995');
    assert.equal(pm2.getEffectiveLanguageStandardsForFile(fileA2).verilog, '1364-2005');

    pm2.setActiveProject('beta');
    assert.equal(pm2.getTopModule(), 'top_b');
    assert.equal(pm2.getLanguageStandards().vhdl, '93');
    assert.equal(pm2.isFileInProjectSourceFolders(fileB1), true);
    assert.equal(pm2.isFileInProjectSourceFolders(fileA1), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. File-type pre-filtering for language standards
// ---------------------------------------------------------------------------
test('languageStandards pre-filters options strictly by file type (.v, .sv, .vhd)', () => {
  assert.equal(langStd.detectFileLanguage('aes_core.v'), 'verilog');
  assert.equal(langStd.detectFileLanguage('defs.vh'), 'verilog');
  assert.equal(langStd.detectFileLanguage('orderbook.sv'), 'systemVerilog');
  assert.equal(langStd.detectFileLanguage('pkg.svh'), 'systemVerilog');
  assert.equal(langStd.detectFileLanguage('arbiter.vhd'), 'vhdl');
  assert.equal(langStd.detectFileLanguage('arbiter.vhdl'), 'vhdl');

  const vOpts = langStd.getStandardsForLanguage('verilog').list;
  assert.ok(vOpts.every(o => o.value.startsWith('1364-')), '*.v options are Verilog-only');

  const svOpts = langStd.getStandardsForLanguage('systemVerilog').list;
  assert.ok(svOpts.every(o => o.value.startsWith('1800-') || o.value === 'latest'), '*.sv options are SV-only');

  const vhdlOpts = langStd.getStandardsForLanguage('vhdl').list;
  assert.ok(vhdlOpts.some(o => o.value === '08') && vhdlOpts.some(o => o.value === '93'), '*.vhd options are VHDL-only');

  assert.deepEqual(langStd.detectLibraryLanguages(['a.v', 'b.v']), ['verilog']);
  assert.deepEqual(langStd.detectLibraryLanguages(['a.vhd', 'b.vhdl']), ['vhdl']);
  assert.deepEqual(langStd.detectLibraryLanguages(['a.v', 'b.sv']), ['verilog', 'systemVerilog']);
});

// ---------------------------------------------------------------------------
// 3. Multi-folder source scanning with automatic recursive subfolders
// ---------------------------------------------------------------------------
test('addSourceFolders accepts multiple folders and recursively includes nested subfolders', () => {
  const ws = makeTmpDir('rtl-multifolders-');
  const f1 = path.join(ws, 'core', 'deep', 'nested');
  const f2 = path.join(ws, 'ip');
  const outside = path.join(ws, 'scratch');
  fs.mkdirSync(f1, { recursive: true });
  fs.mkdirSync(f2, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const deepFile = path.join(f1, 'deep_mod.sv');
  const ipFile = path.join(f2, 'ip_mod.v');
  const scratchFile = path.join(outside, 'ignore_me.v');
  fs.writeFileSync(deepFile, 'module deep_mod; endmodule\n');
  fs.writeFileSync(ipFile, 'module ip_mod; endmodule\n');
  fs.writeFileSync(scratchFile, 'module ignore_me; endmodule\n');

  try {
    const pm = new RtlProjectManager(ws);
    pm.addProject('multi');
    pm.addSourceFolders([path.join(ws, 'core'), f2]);

    const files = pm.getProjectSourceFiles();
    assert.ok(files.includes(path.resolve(deepFile)), 'nested subfolder file included');
    assert.ok(files.includes(path.resolve(ipFile)), 'second source folder file included');
    assert.ok(!files.includes(path.resolve(scratchFile)), 'unrelated folder excluded');

    // Verify HdlProjectIndex + project scoping predicate
    const idx = new HdlProjectIndex();
    idx.scanDirectory(ws);
    const allUnits = idx.getAllSymbols().filter(s => s.kind === 'module');
    assert.equal(allUnits.length, 3);
    const scopedUnits = allUnits.filter(s => pm.isFileInProjectSourceFolders(s.file));
    assert.deepEqual(scopedUnits.map(u => u.name).sort(), ['deep_mod', 'ip_mod']);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. package.json menu & command wiring for Projects checkmark and Library/File gear icons
// ---------------------------------------------------------------------------
test('package.json wires checkmark on Projects and gear icons on Libraries and Files', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
  const cmds = new Map(pkg.contributes.commands.map(c => [c.command, c]));

  assert.equal(cmds.get('rtlStudio.selectProject')?.icon, '$(check)');
  assert.equal(cmds.get('rtlStudio.configureLibraryLanguage')?.icon, '$(gear)');
  assert.equal(cmds.get('rtlStudio.configureFileLanguage')?.icon, '$(gear)');

  const itemMenus = pkg.contributes.menus['view/item/context'];
  const projCheck = itemMenus.find(m => m.command === 'rtlStudio.selectProject');
  assert.ok(projCheck && projCheck.when.includes('rtlStudio.projectsView') && projCheck.when.includes('inactiveProject'));

  const libGear = itemMenus.find(m => m.command === 'rtlStudio.configureLibraryLanguage');
  assert.ok(libGear && libGear.when.includes('rtlStudio.filesView') && libGear.when.includes('hdlLibrary'));

  const fileGear = itemMenus.find(m => m.command === 'rtlStudio.configureFileLanguage');
  assert.ok(fileGear && fileGear.when.includes('rtlStudio.filesView') && fileGear.when.includes('svFile') && fileGear.when.includes('vhdlFile'));
});

// ---------------------------------------------------------------------------
// 5. Classic VHDL component instantiations & case-insensitive hierarchy
// ---------------------------------------------------------------------------
test('parseVhdlFile resolves classic component instantiations (port map / generic map) and short end; syntax', () => {
  const ws = makeTmpDir('rtl-vhdl-comp-');
  const tbPath = path.join(ws, 'cpu_tb.vhd');
  const cpuPath = path.join(ws, 'cpu.vhd');
  const aluPath = path.join(ws, 'alu.vhd');
  const addPath = path.join(ws, 'add_sub.vhd');

  fs.writeFileSync(tbPath, [
    'entity cpu_tb is',
    'end;',
    'architecture Sim of cpu_tb is',
    '  component CPU is port (CLK : in bit); end component;',
    'begin',
    '  u0 : CPU',
    '    port map (CLK => clk);',
    'end Sim;'
  ].join('\n'));

  fs.writeFileSync(cpuPath, [
    'entity CPU is',
    '  port (CLK : in bit);',
    'end;',
    'architecture RTL of cpu is',
    'begin',
    '  u_alu : ALU',
    '    port map (A => a);',
    'end rtl;'
  ].join('\n'));

  fs.writeFileSync(aluPath, [
    'entity ALU is',
    '  port (A : in bit);',
    'end;',
    'architecture RTL of ALU is',
    'begin',
    '  u_add_sub : ADD_SUB',
    '    generic map (WIDTH => 8)',
    '    port map (A => A);',
    'end rtl;'
  ].join('\n'));

  fs.writeFileSync(addPath, 'entity ADD_SUB is port (A : in bit); end;\n');

  try {
    const idx = new HdlProjectIndex();
    idx.scanDirectory(ws);
    const insts = idx.getAllInstantiations();
    assert.ok(insts.some(i => i.parent === 'cpu_tb' && i.instName === 'u0' && i.childType === 'CPU'), 'cpu_tb -> u0 : CPU');
    assert.ok(insts.some(i => i.parent.toLowerCase() === 'cpu' && i.instName === 'u_alu' && i.childType === 'ALU'), 'CPU -> u_alu : ALU');
    assert.ok(insts.some(i => i.parent === 'ALU' && i.instName === 'u_add_sub' && i.childType === 'ADD_SUB'), 'ALU -> u_add_sub : ADD_SUB');

    // Verify library-only project scoping includes explicitly added library files
    const pm = new RtlProjectManager(ws);
    pm.addProject('risc5');
    pm.addFilesToLibrary('rtl', [tbPath, cpuPath, aluPath, addPath]);
    assert.equal(pm.isFileInProjectLibraries(cpuPath), true);
    assert.equal(pm.isFileInProjectLibraries(path.join(ws, 'other.vhd')), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Simulation working directory resolves to <project_folder>/sim/work
// ---------------------------------------------------------------------------
test('getSimulationDir resolves to <project_folder>/sim/work from Project Settings and findWaveformFiles scans it', () => {
  const ws = makeTmpDir('rtl-simdir-ws-');
  const extProj = makeTmpDir('rtl-simdir-proj-');
  const multiProj = makeTmpDir('rtl-simdir-multi-');
  const rtlDir = path.join(multiProj, 'rtl');
  const tbDir = path.join(multiProj, 'tb');
  fs.mkdirSync(rtlDir, { recursive: true });
  fs.mkdirSync(tbDir, { recursive: true });

  try {
    const pm = new RtlProjectManager(ws);

    // 1. Single external source folder -> <extProj>/sim/work (NOT workspace root!)
    pm.addProject('risc5x');
    pm.addSourceFolders([extProj]);
    assert.equal(pm.getProjectRootDir(), path.resolve(extProj));
    assert.equal(pm.getSimulationDir(), path.join(path.resolve(extProj), 'sim', 'work'));

    // Waveforms generated inside <extProj>/sim/work are discovered by findWaveformFiles()
    const simDir = pm.getSimulationDir();
    fs.mkdirSync(simDir, { recursive: true });
    const waveFile = path.join(simDir, 'cpu_tb.fst');
    fs.writeFileSync(waveFile, 'wave');
    const waves = pm.findWaveformFiles();
    assert.ok(waves.some(w => w.absPath === path.resolve(waveFile)), 'waveform in <project>/sim/work should be discovered');

    // 2. Multiple subfolders (rtl + tb) -> common project ancestor + /sim/work
    pm.addProject('multi_sub');
    pm.addSourceFolders([rtlDir, tbDir]);
    assert.equal(pm.getProjectRootDir(), path.resolve(multiProj));
    assert.equal(pm.getSimulationDir(), path.join(path.resolve(multiProj), 'sim', 'work'));

    // 3. Library-only project (no sourceFolders) -> common folder of library files + /sim/work
    const libOnlyFile = path.join(extProj, 'cpu_tb.vhd');
    fs.writeFileSync(libOnlyFile, 'entity cpu_tb is end;\n');
    pm.addProject('lib_only');
    pm.addFilesToLibrary('work', [libOnlyFile]);
    assert.equal(pm.getProjectRootDir(), path.resolve(extProj));
    assert.equal(pm.getSimulationDir(), path.join(path.resolve(extProj), 'sim', 'work'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(extProj, { recursive: true, force: true });
    fs.rmSync(multiProj, { recursive: true, force: true });
  }
});
