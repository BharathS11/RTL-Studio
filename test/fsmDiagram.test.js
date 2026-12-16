'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  extractFsm,
  detectFsmVariables,
  computeFallbackFsmLayout
} = require('../src/fsmExtractor');

test('extractFsm parses SystemVerilog 2-process typedef enum FSM with conditions, comments, dead & unused states', () => {
  const sv = `
module tx_ctrl (
  input  logic clk,
  input  logic rst_n,
  input  logic start,
  input  logic busy,
  input  logic done,
  input  logic err
);
  typedef enum logic [2:0] {
    IDLE   = 3'd0,
    SEND   = 3'd1,
    WAIT   = 3'd2,
    FAULT  = 3'd3,
    UNUSED = 3'd4
  } state_t;

  state_t state, next_state;

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n)
      state <= IDLE;
    else
      state <= next_state;
  end

  always_comb begin
    next_state = state;
    case (state)
      IDLE: begin
        if (start && !busy)
          next_state = SEND; // kick off transfer
      end
      SEND: begin
        if (err)
          next_state = FAULT; // unrecoverable error
        else if (done)
          next_state = WAIT;
      end
      WAIT: begin
        next_state = IDLE;
      end
      FAULT: begin
        // dead-end state until reset
      end
    endcase
  end
endmodule
`;

  const fsm = extractFsm({ text: sv, filePath: 'tx_ctrl.sv', stateVar: 'state' });
  assert.equal(fsm.moduleName, 'tx_ctrl');
  assert.equal(fsm.stateVar, 'state');
  assert.equal(fsm.nextStateVar, 'next_state');
  assert.equal(fsm.resetState, 'IDLE');
  assert.equal(fsm.resetCondition, '!rst_n');

  const byName = new Map(fsm.states.map(s => [s.name, s]));
  assert.equal(byName.get('IDLE').isReset, true);
  assert.equal(byName.get('IDLE').encoding, "3'd0");
  assert.equal(byName.get('FAULT').isDead, true);
  assert.equal(byName.get('UNUSED').isUnused, true);

  const idleToSend = fsm.transitions.find(t => t.from === 'IDLE' && t.to === 'SEND');
  assert.ok(idleToSend);
  assert.equal(idleToSend.condition, 'start && !busy');
  assert.equal(idleToSend.comment, 'kick off transfer');

  const sendToWait = fsm.transitions.find(t => t.from === 'SEND' && t.to === 'WAIT');
  assert.ok(sendToWait);
  assert.equal(sendToWait.condition, '!err && done');

  // Clicking on `next_state` resolves the same primary FSM
  const fsmFromNext = extractFsm({ text: sv, filePath: 'tx_ctrl.sv', stateVar: 'next_state' });
  assert.equal(fsmFromNext.stateVar, 'state');
  assert.equal(fsmFromNext.nextStateVar, 'next_state');
  assert.equal(fsmFromNext.transitions.length, fsm.transitions.length);
});

test('extractFsm parses Verilog 1-process localparam FSM with ternary split and unresolved target', () => {
  const verilog = `
module arb (input clk, input rst, input req, input dyn_en, input [1:0] dyn_state);
  localparam [1:0] S_IDLE = 2'b00, S_GNT = 2'b01, S_HOLD = 2'b10;
  reg [1:0] cur_st;

  always @(posedge clk) begin
    if (rst) begin
      cur_st <= S_IDLE;
    end else begin
      case (cur_st)
        S_IDLE: cur_st <= req ? S_GNT : S_IDLE;
        S_GNT: begin
          if (dyn_en)
            cur_st <= dyn_state;
          else
            cur_st <= S_HOLD;
        end
        S_HOLD: cur_st <= S_IDLE;
      endcase
    end
  end
endmodule
`;

  const fsm = extractFsm({ text: verilog, filePath: 'arb.v', stateVar: 'cur_st' });
  assert.equal(fsm.resetState, 'S_IDLE');
  assert.ok(fsm.transitions.some(t => t.from === 'S_IDLE' && t.to === 'S_GNT' && t.condition === 'req'));
  assert.ok(fsm.transitions.some(t => t.from === 'S_IDLE' && t.to === 'S_IDLE' && t.isSelfLoop));
  const unresolved = fsm.transitions.find(t => t.from === 'S_GNT' && t.isUnresolved);
  assert.ok(unresolved, 'dynamic next state should be flagged as unresolved');
  assert.equal(unresolved.to, '?');
  assert.ok(fsm.states.some(s => s.id === '?' && s.isUnresolved));
});

test('extractFsm parses VHDL 2-process enumerated FSM with multi-choice when and comments', () => {
  const vhdl = `
entity spi_fsm is
  port (clk, rst, go, done : in std_logic);
end entity;

architecture rtl of spi_fsm is
  type t_state is (ST_IDLE, ST_SHIFT, ST_WAIT, ST_DONE);
  signal state, next_state : t_state;
begin
  process(clk, rst)
  begin
    if rst = '1' then
      state <= ST_IDLE;
    elsif rising_edge(clk) then
      state <= next_state;
    end if;
  end process;

  process(state, go, done)
  begin
    next_state <= state;
    case state is
      when ST_IDLE =>
        if go = '1' then
          next_state <= ST_SHIFT; -- start shifting
        end if;
      when ST_SHIFT | ST_WAIT =>
        if done = '1' then
          next_state <= ST_DONE;
        else
          next_state <= ST_WAIT;
        end if;
      when ST_DONE =>
        next_state <= ST_IDLE;
      when others =>
        next_state <= ST_IDLE;
    end case;
  end process;
end architecture;
`;

  const fsm = extractFsm({ text: vhdl, filePath: 'spi_fsm.vhd', stateVar: 'state' });
  assert.equal(fsm.language, 'vhdl');
  assert.equal(fsm.moduleName, 'spi_fsm');
  assert.equal(fsm.resetState, 'ST_IDLE');
  assert.equal(fsm.nextStateVar, 'next_state');

  const idleToShift = fsm.transitions.find(t => t.from === 'ST_IDLE' && t.to === 'ST_SHIFT');
  assert.ok(idleToShift);
  assert.equal(idleToShift.condition, "go = '1'");
  assert.equal(idleToShift.comment, 'start shifting');

  assert.ok(fsm.transitions.some(t => t.from === 'ST_SHIFT' && t.to === 'ST_DONE'));
  assert.ok(fsm.transitions.some(t => t.from === 'ST_WAIT' && t.to === 'ST_DONE'));
  assert.ok(fsm.transitions.some(t => t.from === 'ST_DONE' && t.to === 'ST_IDLE'));

  const detected = detectFsmVariables(vhdl, 'spi_fsm.vhd');
  assert.equal(detected.length, 1);
  assert.equal(detected[0].stateVar, 'state');

  const layout = computeFallbackFsmLayout(fsm, 'LR');
  assert.ok(layout.width > 0 && layout.height > 0);
  assert.ok(layout.positions.ST_IDLE);
});

test('package.json, extension.js, and FSM webview assets are wired together', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const extSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.js'), 'utf8');
  const webviewJs = fs.readFileSync(path.join(__dirname, '..', 'media', 'fsmWebview.js'), 'utf8');
  const webviewCss = fs.readFileSync(path.join(__dirname, '..', 'media', 'fsmWebview.css'), 'utf8');

  assert.ok(pkg.contributes.commands.some(c => c.command === 'rtlStudio.showFsmDiagram'));
  assert.ok(pkg.contributes.menus['editor/context'].some(m => m.command === 'rtlStudio.showFsmDiagram'));
  assert.ok(extSrc.includes("registerCommand('rtlStudio.showFsmDiagram'"));
  assert.ok(extSrc.includes('getFsmWebviewHtml'));
  assert.ok(extSrc.includes('btnFsmHoverLabels'));
  assert.ok(extSrc.includes('fsmTableFilter'));
  assert.ok(extSrc.includes('fsmTableResizer'));
  assert.ok(webviewJs.includes("msg.type === 'renderFsm'"));
  assert.ok(webviewJs.includes('resolveLabelCollisions'));
  assert.ok(webviewJs.includes('autoSizeTableDrawer'));
  assert.ok(webviewJs.includes('hover-only-labels'));
  assert.ok(webviewJs.includes('has-selection'));
  assert.ok(webviewJs.includes('fsm-table-state-chip'));
  assert.ok(webviewJs.includes('clearHover'));
  assert.ok(webviewCss.includes('.fsm-state.dead-state'));
  assert.ok(webviewCss.includes('#fsmTable td.fsm-table-cond'));
  assert.ok(webviewCss.includes('#fsmSvg.hover-only-labels .fsm-edge-label'));
  assert.ok(webviewCss.includes('#fsmSvg.has-selection .fsm-edge-label.dimmed'));
  assert.ok(!webviewCss.includes('#fsmSvg.has-selection .fsm-edge-label.hovered'));
});
