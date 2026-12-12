'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const toolPaths = require('../src/toolPaths');
const langStd = require('../src/languageStandards');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeBin(dir, name) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, '#!/bin/sh\necho fake\n', { mode: 0o755 });
  return p;
}

// ---------------------------------------------------------------------------
// 1. Directory-as-path resolution in src/toolPaths.js
// ---------------------------------------------------------------------------
test('toolPaths.resolveExecutableInPath resolves both file paths and shared directories', () => {
  const root = makeTmpDir('rtl-toolpaths-');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeYosys = writeFakeBin(binDir, 'yosys');
  const fakeSlang = writeFakeBin(binDir, 'slang');
  const fakeGhdl = writeFakeBin(binDir, 'ghdl');
  const fakeDot = writeFakeBin(binDir, 'dot');

  try {
    // Pointing at the bin directory directly
    assert.equal(toolPaths.resolveExecutableInPath('yosys', binDir), fakeYosys);
    assert.equal(toolPaths.resolveExecutableInPath('slang', binDir), fakeSlang);
    assert.equal(toolPaths.resolveExecutableInPath('ghdl', binDir), fakeGhdl);
    assert.equal(toolPaths.resolveExecutableInPath('dot', binDir), fakeDot);

    // Pointing at the suite root directory (resolves <dir>/bin/<exe>)
    assert.equal(toolPaths.resolveExecutableInPath('yosys', root), fakeYosys);
    assert.equal(toolPaths.resolveExecutableInPath('ghdl', root), fakeGhdl);

    // Pointing directly at the binary still returns that exact binary
    assert.equal(toolPaths.resolveExecutableInPath('slang', fakeSlang), fakeSlang);

    // resolveToolPath honors a directory configured in any of the 4 individual settings
    assert.equal(toolPaths.resolveToolPath('slang', binDir, fakeYosys), fakeSlang);
    assert.equal(toolPaths.resolveToolPath('ghdl', root, ''), fakeGhdl);
    assert.equal(toolPaths.resolveToolPath('dot', binDir, ''), fakeDot);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Language Standards normalization and CLI flag generation
// ---------------------------------------------------------------------------
test('languageStandards maps Verilog, SystemVerilog, and VHDL standards to tool CLI flags', () => {
  // Defaults
  const def = langStd.normalizeLanguageStandards(null);
  assert.deepEqual(def, {
    verilog: '1364-2005',
    systemVerilog: '1800-2017',
    vhdl: '08'
  });

  // Invalid values fall back to defaults
  const sanitized = langStd.normalizeLanguageStandards({
    verilog: 'bogus',
    systemVerilog: '9999',
    vhdl: 'invalid'
  });
  assert.deepEqual(sanitized, def);

  // VHDL flags for all supported GHDL standards
  for (const opt of langStd.VHDL_STANDARDS) {
    assert.equal(langStd.ghdlStdFlag({ vhdl: opt.value }), `--std=${opt.value}`);
  }
  assert.equal(langStd.ghdlStdFlag({ vhdl: '93' }), '--std=93');
  assert.equal(langStd.ghdlStdFlag({ vhdl: '08' }), '--std=08');
  assert.equal(langStd.ghdlStdFlag({ vhdl: '19' }), '--std=19');

  // Slang --std selection: SystemVerilog files use systemVerilog standard; pure Verilog uses verilog standard
  assert.equal(
    langStd.slangStdValue(['top.sv', 'sub.v'], { verilog: '1364-2005', systemVerilog: '1800-2023' }),
    '1800-2023'
  );
  assert.deepEqual(
    langStd.slangStdArgs(['top.sv'], { systemVerilog: 'latest' }),
    ['--std', 'latest']
  );
  // Pure Verilog maps to 1364-2005 for slang (which supports 1364-2005 as its Verilog-1364 mode)
  assert.equal(
    langStd.slangStdValue(['alu.v', 'defs.vh'], { verilog: '1364-2001', systemVerilog: '1800-2023' }),
    '1364-2005'
  );
  assert.deepEqual(
    langStd.slangStdArgs(['alu.v'], { verilog: '1364-1995' }),
    ['--std', '1364-2005']
  );

  // Summary badge formatting
  assert.equal(
    langStd.formatStandardsSummary({ verilog: '1364-2001', systemVerilog: '1800-2023', vhdl: '93' }),
    'VHDL-1993 · SV-2023 · V-2001'
  );
});

// ---------------------------------------------------------------------------
// 3. Static wiring checks across extension sources
// ---------------------------------------------------------------------------
test('sidebarViews, toolchainInstaller, hdlDiagnostics, yosysRunner, slangTbRunner wire new features', () => {
  const root = path.resolve(__dirname, '..');

  const installerSrc = fs.readFileSync(path.join(root, 'src', 'toolchainInstaller.js'), 'utf8');
  assert.ok(installerSrc.includes('saveDetectedToolchainPaths'), 'toolchainInstaller exports saveDetectedToolchainPaths');
  assert.ok(installerSrc.includes('ConfigurationTarget.Global'), 'toolchainInstaller writes to Global Settings');
  for (const key of ['yosysPath', 'slangPath', 'ghdlPath', 'dotPath']) {
    assert.ok(installerSrc.includes(key), `toolchainInstaller handles ${key}`);
  }

  const sidebarSrc = fs.readFileSync(path.join(root, 'src', 'sidebarViews.js'), 'utf8');
  assert.ok(sidebarSrc.includes('id="verilogStandard"'), 'sidebar has Verilog standard dropdown');
  assert.ok(sidebarSrc.includes('id="systemVerilogStandard"'), 'sidebar has SystemVerilog standard dropdown');
  assert.ok(sidebarSrc.includes('id="vhdlStandard"'), 'sidebar has VHDL standard dropdown');
  assert.ok(sidebarSrc.includes('updateLanguageStandard'), 'sidebar handles updateLanguageStandard message');
  assert.ok(sidebarSrc.includes('ConfigurationTarget.Global'), 'sidebar saves tool paths to Global Settings');
  assert.ok(sidebarSrc.includes('rtlStudio.configureLanguageStandards'), 'Files & Libraries exposes Language Standards item');

  const diagSrc = fs.readFileSync(path.join(root, 'src', 'hdlDiagnostics.js'), 'utf8');
  assert.ok(diagSrc.includes('slangStdArgs'), 'hdlDiagnostics passes slang --std args');
  assert.ok(diagSrc.includes('ghdlStdFlag'), 'hdlDiagnostics passes ghdl --std flag');

  const runnerSrc = fs.readFileSync(path.join(root, 'src', 'yosysRunner.js'), 'utf8');
  assert.ok(runnerSrc.includes('ghdlStdFlag'), 'yosysRunner passes ghdl --std flag');
  assert.ok(runnerSrc.includes('slangStdValue'), 'yosysRunner passes read_slang --std');
  assert.ok(runnerSrc.includes('hasSystemVerilogFiles'), 'yosysRunner toggles -sv for read_verilog');

  const tbSrc = fs.readFileSync(path.join(root, 'src', 'slangTbRunner.js'), 'utf8');
  assert.ok(tbSrc.includes('slangStdArgs'), 'slangTbRunner passes slang --std args');

  const pmSrc = fs.readFileSync(path.join(root, 'src', 'projectManager.js'), 'utf8');
  assert.ok(pmSrc.includes('getLanguageStandards'), 'projectManager has getLanguageStandards');
  assert.ok(pmSrc.includes('setLanguageStandards'), 'projectManager has setLanguageStandards');
});

// ---------------------------------------------------------------------------
// 4. Live CLI verification with installed ghdl & slang (if present on workstation)
// ---------------------------------------------------------------------------
test('live ghdl and slang accept generated --std flags on real HDL snippets', (t) => {
  const suiteBin = toolPaths.findOnPath('ghdl')
    ? path.dirname(toolPaths.findOnPath('ghdl'))
    : '';
  const configPath = process.env.RTL_STUDIO_CONFIG || '';
  let ghdlBin = '';
  let slangBin = '';
  if (configPath && fs.existsSync(configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const tc = (cfg.settings && cfg.settings.toolchain) || {};
      ghdlBin = toolPaths.resolveToolPath('ghdl', tc.ghdlPath, tc.yosysPath);
      slangBin = toolPaths.resolveToolPath('slang', tc.slangPath, tc.yosysPath);
    } catch (_) {}
  }
  if (!ghdlBin && suiteBin) ghdlBin = path.join(suiteBin, 'ghdl');
  if (!slangBin && suiteBin) slangBin = path.join(suiteBin, 'slang');

  if (!ghdlBin || !fs.existsSync(ghdlBin) || !slangBin || !fs.existsSync(slangBin)) {
    t.skip('ghdl/slang not configured via RTL_STUDIO_CONFIG or PATH');
    return;
  }

  const tmp = makeTmpDir('rtl-std-cli-');
  const vhdFile = path.join(tmp, 'inv.vhd');
  const svFile = path.join(tmp, 'inv.sv');
  const vFile = path.join(tmp, 'inv.v');

  fs.writeFileSync(vhdFile, [
    'library ieee;',
    'use ieee.std_logic_1164.all;',
    'entity inv is',
    '  port (a : in std_logic; y : out std_logic);',
    'end entity inv;',
    'architecture rtl of inv is',
    'begin',
    '  y <= not a;',
    'end architecture rtl;',
    ''
  ].join('\n'));

  fs.writeFileSync(svFile, 'module inv(input logic a, output logic y); assign y = ~a; endmodule\n');
  fs.writeFileSync(vFile, 'module inv_v(input a, output y); assign y = ~a; endmodule\n');

  try {
    const env = toolPaths.buildToolEnv({ binDir: path.dirname(ghdlBin) });
    // GHDL accepts --std=93, --std=08, --std=19
    for (const vhdlStd of ['93', '08', '19']) {
      execFileSync(ghdlBin, ['-s', langStd.ghdlStdFlag({ vhdl: vhdlStd }), '-fsynopsys', vhdFile], {
        cwd: tmp,
        env,
        stdio: 'pipe'
      });
    }
    // Slang accepts --std 1800-2017, --std 1800-2023, --std latest for SV and --std 1364-2005 for Verilog
    for (const svStd of ['1800-2017', '1800-2023', 'latest']) {
      execFileSync(slangBin, ['--lint-only', ...langStd.slangStdArgs([svFile], { systemVerilog: svStd }), svFile], {
        cwd: tmp,
        env,
        stdio: 'pipe'
      });
    }
    execFileSync(slangBin, ['--lint-only', ...langStd.slangStdArgs([vFile], { verilog: '1364-2005' }), vFile], {
      cwd: tmp,
      env,
      stdio: 'pipe'
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
