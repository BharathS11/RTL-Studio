'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  evalVhdlIntExpr,
  extractVhdlConstants,
  parseVhdlEntities,
  extractVerilogInstantiationRefs,
  generateVhdlBlackboxStubs
} = require('../src/vhdlStubGen');
const { buildTestbenchGraph } = require('../src/slangTbRunner');
const { findInstantiatedDut } = require('../src/yosysRunner');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rtl_studio_mixed_'));
}

test('evalVhdlIntExpr and extractVhdlConstants resolve dependent package constants', () => {
  const tmpDir = makeTempDir();
  try {
    const pkgPath = path.join(tmpDir, 'pkg_demo.vhd');
    fs.writeFileSync(pkgPath, `
      package pkg_demo is
        constant C_DBUS_WIDTH : integer := 64;
        constant C_HALF_WIDTH : integer := C_DBUS_WIDTH / 2;
        constant C_MASK_TOP   : integer := C_HALF_WIDTH - 1;
      end package;
    `, 'utf8');
    const consts = extractVhdlConstants([pkgPath]);
    assert.equal(consts.get('c_dbus_width'), 64);
    assert.equal(consts.get('c_half_width'), 32);
    assert.equal(consts.get('c_mask_top'), 31);
    assert.equal(evalVhdlIntExpr('C_DBUS_WIDTH - 1', consts), 63);
    assert.equal(evalVhdlIntExpr('(C_HALF_WIDTH + 8) * 2', consts), 80);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseVhdlEntities extracts generics, ports, directions, ranges, and entity line', () => {
  const vhdText = [
    'library ieee;',
    'use ieee.std_logic_1164.all;',
    '',
    'entity MyCore is',
    '  generic (',
    '    C_WIDTH : integer := 64;',
    '    P_SIM   : boolean := TRUE',
    '  );',
    '  port (',
    '    clk, rst_n : in std_logic;',
    '    data_in    : in std_logic_vector(C_DBUS_WIDTH - 1 downto 0);',
    '    data_out   : out std_logic_vector(C_WIDTH - 1 downto 0);',
    '    bi_bus     : inout std_logic_vector(7 downto 0);',
    '    status_o   : buffer std_logic',
    '  );',
    'end entity MyCore;'
  ].join('\n');

  const consts = new Map([['c_dbus_width', 64]]);
  const entities = parseVhdlEntities('/tmp/my_core.vhd', vhdText, consts);
  assert.equal(entities.length, 1);
  const ent = entities[0];
  assert.equal(ent.name, 'MyCore');
  assert.equal(ent.line, 4);
  assert.equal(ent.generics.length, 2);
  assert.deepEqual(ent.generics[0], { name: 'C_WIDTH', defaultVal: 64 });
  assert.deepEqual(ent.generics[1], { name: 'P_SIM', defaultVal: 1 });

  const byName = new Map(ent.ports.map(p => [p.name, p]));
  assert.deepEqual(byName.get('clk'), { name: 'clk', direction: 'input', range: '' });
  assert.deepEqual(byName.get('rst_n'), { name: 'rst_n', direction: 'input', range: '' });
  assert.deepEqual(byName.get('data_in'), { name: 'data_in', direction: 'input', range: '[63:0]' });
  assert.deepEqual(byName.get('data_out'), { name: 'data_out', direction: 'output', range: '[63:0]' });
  assert.deepEqual(byName.get('bi_bus'), { name: 'bi_bus', direction: 'inout', range: '[7:0]' });
  assert.deepEqual(byName.get('status_o'), { name: 'status_o', direction: 'output', range: '' });
});

test('extractVerilogInstantiationRefs captures module names, param overrides, and port casing', () => {
  const tmpDir = makeTempDir();
  try {
    const svPath = path.join(tmpDir, 'tb_top.sv');
    fs.writeFileSync(svPath, `
      module tb_top;
        // comment: FakeMod u_fake (.a(1'b0));
        always @(posedge clk) begin
          if (rst) a <= 0;
        end
        My_Core #(.C_WIDTH(32), .P_SIM(1)) uut (
          .CLK(clk),
          .Data_In(din),
          .data_out(dout)
        );
      endmodule
    `, 'utf8');
    const { definedModules, instantiations } = extractVerilogInstantiationRefs([svPath]);
    assert.ok(definedModules.has('tb_top'));
    assert.ok(instantiations.has('my_core'));
    const ref = instantiations.get('my_core');
    assert.ok(ref.exactNames.has('My_Core'));
    assert.equal(ref.portCasing.get('clk'), 'CLK');
    assert.equal(ref.portCasing.get('data_in'), 'Data_In');
    assert.equal(ref.portCasing.get('data_out'), 'data_out');
    assert.equal(ref.paramCasing.get('c_width'), 'C_WIDTH');
    assert.equal(ref.paramCasing.get('p_sim'), 'P_SIM');
    assert.equal(instantiations.has('if'), false);
    assert.equal(instantiations.has('fakemod'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generateVhdlBlackboxStubs creates case-matched blackbox stubs and cleans up', () => {
  const tmpDir = makeTempDir();
  try {
    const rtlDir = path.join(tmpDir, 'rtl');
    const simDir = path.join(tmpDir, 'sim');
    fs.mkdirSync(rtlDir);
    fs.mkdirSync(simDir);

    const pkgFile = path.join(rtlDir, 'pkg_bus.vhd');
    fs.writeFileSync(pkgFile, `
      package pkg_bus is
        constant C_DATA_W : integer := 32;
      end package;
    `, 'utf8');

    const vhdFile = path.join(rtlDir, 'dma_ctrl.vhd');
    fs.writeFileSync(vhdFile, [
      'entity dma_ctrl is',
      '  generic (C_DEPTH : integer := 16);',
      '  port (',
      '    clk : in std_logic;',
      '    fifo_data_count : in std_logic_vector(C_DATA_W - 1 downto 0);',
      '    done_o : out std_logic',
      '  );',
      'end entity;'
    ].join('\n'), 'utf8');

    const tbFile = path.join(simDir, 'tb_dma.v');
    fs.writeFileSync(tbFile, `
      module tb_dma;
        reg clk;
        reg [31:0] cnt;
        wire done;
        DMA_Ctrl #(.C_Depth(8)) uut (
          .clk(clk),
          .FIFO_Data_Count(cnt),
          .done_o(done)
        );
      endmodule
    `, 'utf8');

    const res = generateVhdlBlackboxStubs({ targetFile: tbFile, svFiles: [tbFile] });
    assert.ok(res.stubFile && fs.existsSync(res.stubFile), 'stub file should exist');
    assert.deepEqual(res.stubbedModules, ['DMA_Ctrl']);
    assert.match(res.stubCode, /\(\*\s*blackbox\s*\*\)/);
    assert.match(res.stubCode, /module DMA_Ctrl #\(/);
    assert.match(res.stubCode, /parameter C_Depth = 16/);
    assert.match(res.stubCode, /input wire \[31:0\] FIFO_Data_Count/);
    assert.match(res.stubCode, /output wire done_o/);

    const origin = res.stubOriginMap.get('DMA_Ctrl');
    assert.ok(origin);
    assert.equal(path.resolve(origin.file), path.resolve(vhdFile));
    assert.equal(origin.startLine, 1);

    const stubPath = res.stubFile;
    res.cleanup();
    assert.equal(fs.existsSync(stubPath), false, 'cleanup should remove temporary stub file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generateVhdlBlackboxStubs is a no-op for pure SV projects and skips Verilog-defined modules', () => {
  const tmpDir = makeTempDir();
  try {
    const svTop = path.join(tmpDir, 'tb.sv');
    const svSub = path.join(tmpDir, 'sub.sv');
    const vhdDup = path.join(tmpDir, 'sub.vhd');

    fs.writeFileSync(svTop, 'module tb; sub u0(.a(1\'b0)); endmodule\n', 'utf8');
    fs.writeFileSync(svSub, 'module sub(input logic a); endmodule\n', 'utf8');
    fs.writeFileSync(vhdDup, 'entity sub is port (a : in std_logic); end entity;\n', 'utf8');

    // Already defined in SV -> should not stub
    const resDup = generateVhdlBlackboxStubs({ targetFile: svTop, svFiles: [svTop, svSub] });
    assert.equal(resDup.stubFile, null);
    assert.deepEqual(resDup.stubbedModules, []);
    resDup.cleanup();

    // Pure SV directory -> no-op
    fs.unlinkSync(vhdDup);
    const resPure = generateVhdlBlackboxStubs({ targetFile: svTop, svFiles: [svTop, svSub] });
    assert.equal(resPure.stubFile, null);
    assert.deepEqual(resPure.stubbedModules, []);
    resPure.cleanup();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildTestbenchGraph remaps stubbed VHDL submodule defSrc to the real .vhd file', () => {
  const ast = {
    design: {
      members: [
        {
          kind: 'Instance',
          name: 'tb_mixed',
          source_file: 'sim/tb_mixed.v',
          source_line: 1,
          source_column: 1,
          body: {
            name: 'tb_mixed',
            members: [
              {
                kind: 'Instance',
                name: 'uut',
                source_file: 'sim/tb_mixed.v',
                source_line: 10,
                source_column: 3,
                body: {
                  name: 'tlpControl',
                  source_file: '/tmp/rtl_vhdl_stubs_123.v',
                  source_line: 4,
                  source_column: 1,
                  members: []
                },
                connections: []
              }
            ]
          }
        }
      ]
    }
  };
  const vhdOrigin = {
    file: '/project/rtl/tlpControl.vhd',
    startLine: 35,
    startCol: 1,
    endLine: 35,
    endCol: 20
  };
  const stubOriginMap = new Map([['tlpControl', vhdOrigin]]);
  const graph = buildTestbenchGraph(ast, 'tb_mixed', '/project', ['/project/sim/tb_mixed.v'], stubOriginMap);
  const uut = graph.blocks.find(b => b.name === 'uut');
  assert.ok(uut);
  assert.deepEqual(uut.defSrc, vhdOrigin);
});

test('PCIe SG DMA real mixed-language testbench stubs tlpControl, bram_Control, and FIFO_wrapper', (t) => {
  const pcieTb = '/Users/manojv/Documents/git_repos/ip-cores/system_controller_pcie_sg_dma_controller/sim/tf64_pcie_trn.v';
  if (!fs.existsSync(pcieTb)) {
    t.skip('PCIe SG DMA repo not present on disk');
    return;
  }
  const res = generateVhdlBlackboxStubs({ targetFile: pcieTb, svFiles: [pcieTb] });
  try {
    assert.ok(res.stubFile && fs.existsSync(res.stubFile));
    assert.ok(res.stubbedModules.includes('tlpControl'));
    assert.ok(res.stubbedModules.includes('bram_Control'));
    assert.ok(res.stubbedModules.includes('FIFO_wrapper'));
    assert.match(res.stubCode, /input wire \[63:0\] eb_FIFO_qout/);
    assert.match(res.stubCode, /input wire \[26:0\] eb_FIFO_Data_Count/);
    assert.match(res.stubCode, /parameter C_ASYNFIFO_WIDTH = 72/);
    assert.match(res.stubCode, /parameter P_SIMULATION = 1/);
    assert.equal(path.basename(res.stubOriginMap.get('tlpControl').file), 'tlpControl.vhd');

    const dut = findInstantiatedDut(pcieTb);
    assert.ok(dut, 'findInstantiatedDut should detect a VHDL DUT for mixed-language Verilog TB');
    assert.ok(dut.file.endsWith('.vhd'));
  } finally {
    res.cleanup();
  }
});

test('mixed-language stub generator is wired across diagnostics, schematic, and testbench flows', () => {
  const diagSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'hdlDiagnostics.js'), 'utf8');
  const yosysSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'yosysRunner.js'), 'utf8');
  const tbSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'slangTbRunner.js'), 'utf8');
  const extSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.js'), 'utf8');

  assert.match(diagSrc, /generateVhdlBlackboxStubs/);
  assert.match(diagSrc, /getProjectVhdlFiles/);
  assert.match(yosysSrc, /generateVhdlBlackboxStubs/);
  assert.match(yosysSrc, /stubOriginMap/);
  assert.match(tbSrc, /stubFile\s*=\s*null/);
  assert.match(tbSrc, /stubOriginMap\s*=\s*null/);
  assert.match(extSrc, /getActiveProjectVhdlFiles/);
  assert.match(extSrc, /generateVhdlBlackboxStubs/);
});
