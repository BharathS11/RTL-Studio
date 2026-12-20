'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  isDslxFile,
  maskDslxComments,
  parseDslxFile,
  resolveXlsToolchain,
  buildXlsInterpreterArgs,
  buildXlsIrConvertArgs,
  buildXlsOptArgs,
  buildXlsCodegenArgs,
  parseVerilogModulePorts,
  generateVerilatorHarnessForXlsVerilog,
  findXlsWaveforms
} = require('../src/xlsSupport');
const { HdlProjectIndex } = require('../src/hdlIndex');
const { parseNumericLiteral } = require('../src/numberHover');

test('isDslxFile identifies .x files case-insensitively', () => {
  assert.equal(isDslxFile('/tmp/alu.x'), true);
  assert.equal(isDslxFile('/tmp/ALU.X'), true);
  assert.equal(isDslxFile('/tmp/alu.sv'), false);
  assert.equal(isDslxFile('/tmp/alu.pc'), false);
});

test('maskDslxComments blanks line/block comments and strings while preserving newlines', () => {
  const src = [
    '// fn fake() {}',
    'pub fn real_add(a: u32, b: u32) -> u32 {',
    '  /* fn nested_fake() {}',
    '     proc fake_proc {} */',
    '  let s = "fn str_fake()";',
    '  a + b',
    '}'
  ].join('\n');
  const masked = maskDslxComments(src);
  assert.equal(masked.split('\n').length, src.split('\n').length);
  assert.ok(!masked.includes('fake'));
  assert.ok(masked.includes('pub fn real_add'));
});

test('parseDslxFile extracts const, type, struct, enum, fn, proc, #[test], and call/spawn hierarchy', () => {
  const src = `
// Width constant
pub const DATA_WIDTH: u32 = u32:32;
type Word = u32;
struct Packet { data: Word, valid: bool }
enum Opcode : u2 { ADD = 0, SUB = 1 }

fn helper(x: u32) -> u32 {
  x + u32:1
}

pub fn top_alu(a: u32, b: u32) -> u32 {
  helper(a) + b
}

#[test]
fn test_top_alu() {
  assert_eq(top_alu(u32:3, u32:4), u32:8);
}

proc Worker {
  in_ch: chan<u32> in;
  out_ch: chan<u32> out;
  init { u32:0 }
  config(in_ch: chan<u32> in, out_ch: chan<u32> out) { (in_ch, out_ch) }
  next(state: u32) {
    let (tok, v) = recv(join(), in_ch);
    send(tok, out_ch, helper(v));
    state + u32:1
  }
}

#[test_proc]
proc WorkerTest {
  terminator: chan<bool> out;
  init { () }
  config(terminator: chan<bool> out) {
    let (p, c) = chan<u32>("ch");
    spawn Worker(c, p);
    (terminator,)
  }
  next(state: ()) {
    send(join(), terminator, true);
  }
}
`;
  const parsed = parseDslxFile('/tmp/alu.x', src);
  const byName = new Map(parsed.symbols.map(s => [s.name, s]));

  assert.equal(byName.get('DATA_WIDTH').kind, 'constant');
  assert.equal(byName.get('Word').kind, 'typedef');
  assert.equal(byName.get('Packet').kind, 'typedef');
  assert.equal(byName.get('Opcode').kind, 'enum');

  const top = byName.get('top_alu');
  assert.equal(top.kind, 'module');
  assert.equal(top.isDslx, true);
  assert.equal(top.isDslxPub, true);
  assert.equal(top.isDslxTest, false);

  const testFn = byName.get('test_top_alu');
  assert.equal(testFn.isDslxTest, true);

  const worker = byName.get('Worker');
  assert.equal(worker.isDslxProc, true);
  assert.equal(worker.isDslxTest, false);

  const testProc = byName.get('WorkerTest');
  assert.equal(testProc.isDslxProc, true);
  assert.equal(testProc.isDslxTest, true);

  // Hierarchy edges: top_alu -> helper, Worker -> helper, WorkerTest -> Worker
  const edges = parsed.instantiations.map(e => `${e.parent}->${e.childType}`);
  assert.ok(edges.includes('top_alu->helper'));
  assert.ok(edges.includes('Worker->helper'));
  assert.ok(edges.includes('WorkerTest->Worker'));
});

test('HdlIndex indexes .x files and exposes DSLX units', () => {
  const idx = new HdlProjectIndex();
  idx.indexFileText('/tmp/counter.x', 'pub fn inc(x: u8) -> u8 { x + u8:1 }\n');
  const defs = idx.findDefinitions('inc');
  assert.equal(defs.length, 1);
  assert.equal(defs[0].name, 'inc');
  assert.equal(defs[0].isDslx, true);
});

test('buildXls*Args constructs valid CLI flags for interpreter, ir_converter, opt, and codegen', () => {
  const interpArgs = buildXlsInterpreterArgs({
    filePath: '/tmp/alu.x',
    compare: 'jit',
    testFilter: 'test_top_alu',
    dslxStdlibPath: '/opt/xls/stdlib',
    extraArgs: '--v=1'
  });
  assert.deepEqual(interpArgs, [
    '--compare=jit',
    '--test_filter=test_top_alu',
    '--dslx_stdlib_path=/opt/xls/stdlib',
    '--v=1',
    '/tmp/alu.x'
  ]);

  const irArgs = buildXlsIrConvertArgs({
    filePath: '/tmp/alu.x',
    topModule: 'top_alu',
    extraArgs: '--warnings_as_errors=false'
  });
  assert.deepEqual(irArgs, [
    '--top=top_alu',
    '--warnings_as_errors=false',
    '/tmp/alu.x'
  ]);

  const optArgs = buildXlsOptArgs({
    irFile: '/tmp/top_alu.ir',
    optLevel: 3,
    enableResourceSharing: true
  });
  assert.deepEqual(optArgs, [
    '--opt_level=3',
    '--enable_resource_sharing=true',
    '/tmp/top_alu.ir'
  ]);

  const cgPipeArgs = buildXlsCodegenArgs({
    optIrFile: '/tmp/top_alu.opt.ir',
    generator: 'pipeline',
    delayModel: 'asap7',
    pipelineStages: 3,
    clockPeriodPs: 0,
    useSystemVerilog: true,
    resetSignal: 'rst_n',
    resetActiveLow: true,
    flopInputs: true,
    flopOutputs: false
  });
  assert.ok(cgPipeArgs.includes('--generator=pipeline'));
  assert.ok(cgPipeArgs.includes('--delay_model=asap7'));
  assert.ok(cgPipeArgs.includes('--pipeline_stages=3'));
  assert.ok(cgPipeArgs.includes('--use_system_verilog=true'));
  assert.ok(cgPipeArgs.includes('--reset=rst_n'));
  assert.ok(cgPipeArgs.includes('--reset_active_low=true'));
  assert.ok(cgPipeArgs.includes('--flop_inputs=true'));
  assert.ok(cgPipeArgs.includes('--flop_outputs=false'));

  const cgCombArgs = buildXlsCodegenArgs({
    optIrFile: '/tmp/top_alu.opt.ir',
    generator: 'combinational',
    useSystemVerilog: false
  });
  assert.deepEqual(cgCombArgs, [
    '--generator=combinational',
    '--use_system_verilog=false',
    '/tmp/top_alu.opt.ir'
  ]);
});

test('parseVerilogModulePorts and generateVerilatorHarnessForXlsVerilog build a runnable SV harness', () => {
  const sv = `
module top_alu(
  input wire clk,
  input wire rst,
  input wire [31:0] a,
  input wire [31:0] b,
  output wire [31:0] out
);
  assign out = a + b;
endmodule
`;
  const parsed = parseVerilogModulePorts(sv, 'top_alu');
  assert.equal(parsed.moduleName, 'top_alu');
  assert.equal(parsed.ports.length, 5);

  const harness = generateVerilatorHarnessForXlsVerilog(sv, 'top_alu', {
    cycles: 32,
    traceFile: '/tmp/top_alu.fst',
    resetActiveLow: false
  });
  assert.equal(harness.tbName, 'tb_top_alu');
  assert.ok(harness.code.includes('$dumpfile("/tmp/top_alu.fst")'));
  assert.ok(harness.code.includes('for (int cyc = 0; cyc < 32; cyc++)'));
  assert.ok(harness.code.includes('top_alu u_dut'));
});

test('resolveXlsToolchain discovers binaries in a configured directory', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xls-tc-'));
  try {
    const ext = process.platform === 'win32' ? '.exe' : '';
    for (const bin of ['interpreter_main', 'ir_converter_main', 'opt_main', 'codegen_main', 'dslx_fmt', 'dslx_ls']) {
      fs.writeFileSync(path.join(tmpDir, bin + ext), '#!/bin/sh\n');
    }
    const tc = resolveXlsToolchain(tmpDir);
    assert.equal(tc.foundCore, true);
    assert.equal(tc.foundAny, true);
    assert.ok(tc.irConverter.endsWith('ir_converter_main' + ext));
    assert.ok(tc.dslxFmt.endsWith('dslx_fmt' + ext));
    assert.ok(tc.dslxLs.endsWith('dslx_ls' + ext));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('findXlsWaveforms finds recent .fst and .vcd files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xls-wave-'));
  try {
    const t0 = Date.now();
    const f = path.join(tmpDir, 'top_alu.fst');
    fs.writeFileSync(f, 'FST');
    const waves = findXlsWaveforms([tmpDir], t0 - 5000);
    assert.equal(waves.length, 1);
    assert.equal(waves[0].name, 'top_alu.fst');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('numberHover parses DSLX typed numeric literals', () => {
  const hex = parseNumericLiteral('u32:0xFF');
  assert.ok(hex);
  assert.equal(hex.value, 255n);
  assert.equal(hex.width, 32);

  const neg = parseNumericLiteral('s8:-2');
  assert.ok(neg);
  assert.equal(neg.value, -2n);
  assert.equal(neg.isSigned, true);

  const bin = parseNumericLiteral('uN[12]:0b1010_0101');
  assert.ok(bin);
  assert.equal(bin.value, 0b10100101n);
  assert.equal(bin.width, 12);
});

test('package.json and DSLX grammar/config files are valid for v0.12.4', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.12.4');
  assert.ok(pkg.contributes.languages.some(l => l.id === 'dslx' && l.extensions.includes('.x')));
  assert.ok(pkg.contributes.grammars.some(g => g.language === 'dslx'));
  assert.ok(pkg.contributes.commands.some(c => c.command === 'rtlStudio.xlsFullFlow'));
  assert.ok(pkg.contributes.configuration.properties['rtlStudio.xlsPath']);
  assert.ok(pkg.contributes.configuration.properties['rtlStudio.xlsGenerator']);
  assert.ok(pkg.contributes.configuration.properties['rtlStudio.xlsDelayModel']);
  assert.ok(pkg.contributes.configuration.properties['rtlStudio.xlsPipelineStages']);

  const grammar = JSON.parse(fs.readFileSync(path.join(root, 'syntaxes/dslx.tmLanguage.json'), 'utf8'));
  assert.equal(grammar.scopeName, 'source.dslx');
  const langCfg = JSON.parse(fs.readFileSync(path.join(root, 'language-configuration-dslx.json'), 'utf8'));
  assert.ok(langCfg.comments && langCfg.comments.lineComment === '//');
});

test('generateVerilatorHarnessForXlsVerilog strips XLS double-underscore prefixes from tbName', () => {
  const sv = 'module __adder__add_u8(input wire clk, input wire rst, input wire [7:0] a, output wire [7:0] out); endmodule\n';
  const harness = generateVerilatorHarnessForXlsVerilog(sv, 'add_u8', { cycles: 10, traceFile: 'add_u8.vcd' });
  assert.equal(harness.moduleName, '__adder__add_u8');
  assert.equal(harness.tbName, 'tb_adder_add_u8');
  assert.ok(!harness.tbName.includes('__'), 'tbName must not contain __ to prevent Verilator binary name mangling');
});

test('extension.js passes { logger } options object to runStandaloneToolInstaller for xls', () => {
  const extSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.js'), 'utf8');
  assert.ok(extSrc.includes("runStandaloneToolInstaller(context, 'xls', {"));
  assert.ok(!extSrc.includes("runStandaloneToolInstaller(context, 'xls', logger)"));
});

test('extension.js has no invalid projectManager/splitArgs calls and wires XLS VCD fallback + LSP sync', () => {
  const extSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.js'), 'utf8');
  assert.ok(!extSrc.includes('projectManager.recordTbResult'), 'must use recordTestbenchResult, not recordTbResult');
  assert.ok(!extSrc.includes('projectManager.recordWaveform('), 'must use recordSimulationWaveforms, not recordWaveform');
  assert.ok(!extSrc.includes('splitArgs(toolArgs.'), 'must use getCompileArgs/getSimArgs instead of unimported splitArgs');
  assert.ok(!extSrc.includes("getCompileArgs(toolArgs, 'pipelinec')"), 'getCompileArgs expects (tool, toolArgs)');
  assert.ok(!extSrc.includes("getSimArgs(toolArgs, 'pipelinec')"), 'getSimArgs expects (tool, toolArgs)');
  assert.ok(extSrc.includes('activeLspManager.notifyOpen(doc)'), 'must forward didOpen to activeLspManager');
  assert.ok(extSrc.includes('activeLspManager.notifyChange(e)'), 'must forward didChange to activeLspManager');
  assert.ok(extSrc.includes('activeLspManager.notifySave(doc)'), 'must forward didSave to activeLspManager');
  assert.ok(extSrc.includes('activeLspManager.notifyClose(doc)'), 'must forward didClose to activeLspManager');
  assert.ok(extSrc.includes('parseVerilogModulePorts('), 'XLS schematic flow must resolve actual __pkg__fn Verilog top module');
});

test('scripts/install-xls.sh uses exact google/xls Bazel target paths', () => {
  const sh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'install-xls.sh'), 'utf8');
  assert.ok(sh.includes('//xls/dslx:interpreter_main'));
  assert.ok(sh.includes('//xls/dslx:dslx_fmt'));
  assert.ok(sh.includes('//xls/dslx/ir_convert:ir_converter_main'));
  assert.ok(sh.includes('//xls/tools:opt_main'));
  assert.ok(sh.includes('//xls/tools:codegen_main'));
  assert.ok(sh.includes('//xls/dslx/lsp:dslx_ls'));
  assert.ok(!sh.includes('//xls/dslx/interpreter:interpreter_main'));
  assert.ok(!sh.includes('//xls/dslx/fmt:dslx_fmt'));
});
