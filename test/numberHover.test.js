'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseNumericLiteral,
  extractNumberLiteralAtPosition,
  evaluateConstExpr,
  resolveStaticSymbolValue,
  formatNumberConversions,
  formatNumberHoverMarkdown
} = require('../src/numberHover');
const { HdlProjectIndex } = require('../src/hdlIndex');
const { elaborateModule } = require('../src/yosysRunner');
const toolPaths = require('../src/toolPaths');

test('parseNumericLiteral handles Verilog/SV, VHDL, C/PipelineC, and Python/Pypeline literals', () => {
  const svHex = parseNumericLiteral("16'h029A");
  assert.equal(svHex.value, 666n);
  assert.equal(svHex.width, 16);
  assert.equal(svHex.isSigned, false);

  const svSigned = parseNumericLiteral("8'sb1111_1110");
  assert.equal(svSigned.value, -2n);
  assert.equal(svSigned.width, 8);
  assert.equal(svSigned.isSigned, true);

  const vhdlHex = parseNumericLiteral('x"DEAD_BEEF"');
  assert.equal(vhdlHex.value, 0xDEADBEEFn);
  assert.equal(vhdlHex.width, 32);

  const vhdlBased = parseNumericLiteral('16#29A#');
  assert.equal(vhdlBased.value, 666n);

  const vhdlBinStr = parseNumericLiteral('"1010_0101"');
  assert.equal(vhdlBinStr.value, 0xA5n);
  assert.equal(vhdlBinStr.width, 8);

  const cHex = parseNumericLiteral('0x1A2B');
  assert.equal(cHex.value, 0x1A2Bn);

  const pyOct = parseNumericLiteral('0o755');
  assert.equal(pyOct.value, 493n);

  const decNeg = parseNumericLiteral('-42');
  assert.equal(decNeg.value, -42n);
  assert.equal(decNeg.isSigned, true);
});

test('extractNumberLiteralAtPosition finds literals and skips digits inside identifiers or floats', () => {
  const line = "    parameter int INTERVAL = 16'd666; // rtl_1 float 25.0";
  const hit = extractNumberLiteralAtPosition(line, line.indexOf("16'd666") + 3);
  assert.ok(hit);
  assert.equal(hit.parsed.value, 666n);
  assert.equal(hit.raw, "16'd666");

  // Digits inside identifier `rtl_1` must NOT trigger number hover
  assert.equal(extractNumberLiteralAtPosition(line, line.indexOf('rtl_1') + 4), null);

  // Floating-point literal `25.0` must NOT trigger integer hover
  assert.equal(extractNumberLiteralAtPosition(line, line.indexOf('25.0') + 1), null);
});

test('formatNumberConversions and formatNumberHoverMarkdown produce HEX, DECIMAL, UNSIGNED, OCTAL, BINARY', () => {
  const conv = formatNumberConversions(parseNumericLiteral("16'd666"));
  assert.equal(conv.hex, '0x029A');
  assert.equal(conv.decimal, '666');
  assert.equal(conv.unsigned, '666');
  assert.equal(conv.octal, '0o1232');
  assert.equal(conv.binary, '0b0000_0010_1001_1010');

  const signedConv = formatNumberConversions(parseNumericLiteral("8'sb1111_1110"));
  assert.equal(signedConv.decimal, '-2');
  assert.equal(signedConv.unsigned, '254');
  assert.equal(signedConv.hex, '0xFE');
  assert.equal(signedConv.octal, '0o376');
  assert.equal(signedConv.binary, '0b1111_1110');

  const md = formatNumberHoverMarkdown(parseNumericLiteral("16'd666"));
  assert.ok(md.includes('| **Hex** | `0x029A` |'));
  assert.ok(md.includes('| **Decimal** | `666` |'));
  assert.ok(md.includes('| **Unsigned** | `666` |'));
  assert.ok(md.includes('| **Octal** | `0o1232` |'));
  assert.ok(md.includes('| **Binary** | `0b0000_0010_1001_1010` |'));
});

test('resolveStaticSymbolValue evaluates SV parameters, localparams, VHDL generics/constants, and #define macros', () => {
  const idx = new HdlProjectIndex();
  idx.indexFileText('/tmp/params.sv', `
module test_params #(
  parameter int BASE = 666,
  parameter int LIMIT = BASE - 1
) ();
  localparam int MASK = (1 << 8) - 1;
  localparam int BITS = $clog2(BASE);
endmodule
`);
  idx.indexFileText('/tmp/generics.vhd', `
entity g_demo is
  generic (
    G_DEPTH : integer := 256;
    G_LAST  : integer := G_DEPTH - 1
  );
end entity g_demo;
architecture rtl of g_demo is
  constant C_MAGIC : std_logic_vector(15 downto 0) := x"029A";
begin
end architecture rtl;
`);
  idx.indexFileText('/tmp/pc_defs.pc', `
#define BLINK_LIMIT 16
#define DOUBLE_LIMIT (BLINK_LIMIT * 2)
`);

  const baseVal = resolveStaticSymbolValue(idx.findDefinitions('BASE')[0], idx);
  assert.equal(baseVal.value, 666n);

  const limitVal = resolveStaticSymbolValue(idx.findDefinitions('LIMIT')[0], idx);
  assert.equal(limitVal.value, 665n);

  const maskVal = resolveStaticSymbolValue(idx.findDefinitions('MASK')[0], idx);
  assert.equal(maskVal.value, 255n);

  const bitsVal = resolveStaticSymbolValue(idx.findDefinitions('BITS')[0], idx);
  assert.equal(bitsVal.value, 10n);

  const vhdlConst = resolveStaticSymbolValue(idx.findDefinitions('C_MAGIC', { isVhdl: true })[0], idx, { isVhdl: true });
  assert.equal(vhdlConst.value, 666n);
  assert.equal(vhdlConst.width, 16);

  const pcMacro = resolveStaticSymbolValue(idx.findDefinitions('DOUBLE_LIMIT')[0], idx);
  assert.equal(pcMacro.value, 32n);
});

test('evaluateConstExpr safely rejects invalid or non-constant expressions', () => {
  assert.equal(evaluateConstExpr('a + b'), null);
  assert.equal(evaluateConstExpr('1 / 0'), null);
  assert.equal(evaluateConstExpr('25.0'), null);
  assert.equal(evaluateConstExpr('(1 << 4) | 0x05').value, 21n);
});

test('yosysRunner retries with isolated target file when an unrelated sibling file has a syntax error', async (t) => {
  const yosysPath = toolPaths.resolveToolPath('yosys', '', '');
  if (!yosysPath || (!path.isAbsolute(yosysPath) && !toolPaths.findOnPath(yosysPath))) {
    t.skip('yosys not available on this machine');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtlstudio-sibling-err-'));
  try {
    // Broken sibling file (missing semicolon, just like rtl_0.sv)
    fs.writeFileSync(path.join(tmpDir, 'rtl_0.sv'), `
module broken_sib(input logic clk, output logic q);
  always_ff @(posedge clk) q <= ~q
endmodule
`, 'utf8');
    // Valid target file (like rtl_1.sv)
    const validFile = path.join(tmpDir, 'rtl_1.sv');
    fs.writeFileSync(validFile, `
module test_q_rtl_1 #(parameter INTERVAL = 666) (
  input logic clk, input logic reset, input logic event_i, output logic event_o
);
  logic [15:0] counter;
  always_ff @(posedge clk) begin
    if (reset) begin counter <= '0; event_o <= 1'b0; end
    else if (event_i) begin
      if (counter == INTERVAL) begin counter <= '0; event_o <= 1'b1; end
      else begin counter <= counter + 16'd1; event_o <= 1'b0; end
    end else event_o <= 1'b0;
  end
endmodule
`, 'utf8');

    const graph = await elaborateModule({
      yosysPath,
      targetFile: validFile,
      topModule: 'test_q_rtl_1'
    });
    assert.equal(graph.moduleName, 'test_q_rtl_1');
    assert.ok(graph.blocks.length > 0, 'expected non-empty schematic blocks');
    assert.ok(graph.nets.length > 0, 'expected non-empty schematic nets');
    assert.equal(graph.topPorts.length, 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
