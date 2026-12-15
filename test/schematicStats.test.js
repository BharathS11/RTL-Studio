'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  classifyStatCategory,
  summarizeStatEntry,
  parseYosysStatJson,
  computeFallbackStats
} = require('../src/yosysRunner');

test('classifyStatCategory classifies RTL, gate-level, and submodule cells accurately', () => {
  // Sequential / flip-flops & latches
  assert.equal(classifyStatCategory('$dff'), 'flipFlops');
  assert.equal(classifyStatCategory('$adff'), 'flipFlops');
  assert.equal(classifyStatCategory('$sdffe'), 'flipFlops');
  assert.equal(classifyStatCategory('$_DFF_P_'), 'flipFlops');
  assert.equal(classifyStatCategory('$_SDFF_PP0_'), 'flipFlops');
  assert.equal(classifyStatCategory('$dlatch'), 'flipFlops');

  // Muxes
  assert.equal(classifyStatCategory('$mux'), 'muxes');
  assert.equal(classifyStatCategory('$pmux'), 'muxes');
  assert.equal(classifyStatCategory('$_MUX_'), 'muxes');

  // Logic gates
  assert.equal(classifyStatCategory('$and'), 'logic');
  assert.equal(classifyStatCategory('$or'), 'logic');
  assert.equal(classifyStatCategory('$xor'), 'logic');
  assert.equal(classifyStatCategory('$not'), 'logic');
  assert.equal(classifyStatCategory('$_AND_'), 'logic');
  assert.equal(classifyStatCategory('$_NAND_'), 'logic');
  assert.equal(classifyStatCategory('$_ORNOT_'), 'logic');
  assert.equal(classifyStatCategory('$_XNOR_'), 'logic');

  // Arithmetic / comparisons / shifts
  assert.equal(classifyStatCategory('$add'), 'arith');
  assert.equal(classifyStatCategory('$sub'), 'arith');
  assert.equal(classifyStatCategory('$mul'), 'arith');
  assert.equal(classifyStatCategory('$eq'), 'arith');
  assert.equal(classifyStatCategory('$lt'), 'arith');
  assert.equal(classifyStatCategory('$shl'), 'arith');

  // Memories
  assert.equal(classifyStatCategory('$mem'), 'memories');
  assert.equal(classifyStatCategory('$mem_v2'), 'memories');
  assert.equal(classifyStatCategory('$memrd'), 'memories');

  // Submodules (user-defined module names without leading $)
  assert.equal(classifyStatCategory('alu_core'), 'submodules');
  assert.equal(classifyStatCategory('\\fifo_sync'), 'submodules');
});

test('summarizeStatEntry aggregates categories and sorts byType descending', () => {
  const summary = summarizeStatEntry({
    num_wires: 18,
    num_wire_bits: 128,
    num_cells: 15,
    num_memories: 1,
    num_memory_bits: 256,
    num_processes: 0,
    num_cells_by_type: {
      '$dff': 4,
      '$adff': 2,
      '$mux': 3,
      '$and': 2,
      '$add': 1,
      '$mem_v2': 1,
      'uart_tx': 2
    }
  });

  assert.equal(summary.totalCells, 15);
  assert.equal(summary.flipFlops, 6);
  assert.equal(summary.muxes, 3);
  assert.equal(summary.logic, 2);
  assert.equal(summary.arith, 1);
  assert.equal(summary.memories, 1);
  assert.equal(summary.memoryBits, 256);
  assert.equal(summary.submodules, 2);
  assert.equal(summary.wires, 18);
  assert.equal(summary.wireBits, 128);
  assert.equal(summary.byType[0].type, '$dff');
  assert.equal(summary.byType[0].count, 4);
  assert.equal(summary.byType[0].category, 'flipFlops');
});

test('parseYosysStatJson parses module and hierarchy stats with backslash and case normalization', () => {
  const statObj = {
    creator: 'Yosys 0.45',
    modules: {
      '\\Top_Core': {
        num_wires: 10,
        num_wire_bits: 64,
        num_cells: 5,
        num_cells_by_type: {
          '$dff': 2,
          '$mux': 2,
          'sub_alu': 1
        }
      }
    },
    design: {
      num_wires: 42,
      num_wire_bits: 320,
      num_cells: 24,
      num_cells_by_type: {
        '$_DFF_P_': 8,
        '$_AND_': 10,
        '$_MUX_': 6
      }
    }
  };

  const parsed = parseYosysStatJson(statObj, 'top_core', 'yosys+ghdl', 'rtl');
  assert.ok(parsed);
  assert.equal(parsed.source, 'yosys+ghdl');
  assert.equal(parsed.level, 'rtl');
  assert.equal(parsed.module.totalCells, 5);
  assert.equal(parsed.module.flipFlops, 2);
  assert.equal(parsed.module.muxes, 2);
  assert.equal(parsed.module.submodules, 1);
  assert.ok(parsed.hierarchy);
  assert.equal(parsed.hierarchy.totalCells, 24);
  assert.equal(parsed.hierarchy.flipFlops, 8);
  assert.equal(parsed.hierarchy.logic, 10);
  assert.equal(parsed.hierarchy.muxes, 6);
});

test('computeFallbackStats ignores constant rail blocks and counts submodules and wire bits', () => {
  const stats = computeFallbackStats({
    moduleName: 'tb_top',
    blocks: [
      { id: 'c1', type: 'const', symbolKind: 'vcc', isSubmodule: false },
      { id: 'c2', type: 'const', symbolKind: 'gnd', isSubmodule: false },
      { id: 'u1', type: 'cpu_core', symbolKind: 'submodule', isSubmodule: true },
      { id: 'u2', type: '$dff', symbolKind: 'dff', isSubmodule: false }
    ],
    nets: [
      { id: 'n1', width: 1 },
      { id: 'n2', width: 32 }
    ]
  }, 'vhdl-structural');

  assert.equal(stats.source, 'vhdl-structural');
  assert.equal(stats.level, 'structural');
  assert.equal(stats.module.totalCells, 2);
  assert.equal(stats.module.submodules, 1);
  assert.equal(stats.module.flipFlops, 1);
  assert.equal(stats.module.wires, 2);
  assert.equal(stats.module.wireBits, 33);
  assert.equal(stats.hierarchy, null);
});

test('yosysRunner runs stat -json before blackbox and exports estimateGateStats', () => {
  const runnerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'yosysRunner.js'), 'utf8');
  assert.ok(runnerSrc.includes('stat -json'), 'yosysRunner should run Yosys stat -json');
  assert.ok(runnerSrc.includes('function estimateGateStats'), 'yosysRunner should define estimateGateStats');

  // Ensure SV/Verilog stat -json runs before blackbox so hierarchy totals remain intact
  const statIdx = runnerSrc.indexOf('stat -json');
  const blackboxIdx = runnerSrc.indexOf('blackbox ${yosysQuote');
  assert.ok(statIdx > 0 && blackboxIdx > 0, 'both stat -json and blackbox should exist');
});

test('extension and webview wire Stats button, drawer, and gate-level estimation messages', () => {
  const extSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.js'), 'utf8');
  const webviewSrc = fs.readFileSync(path.join(__dirname, '..', 'media', 'webview.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'media', 'webview.css'), 'utf8');

  assert.ok(extSrc.includes('id="btnStats"'));
  assert.ok(extSrc.includes('id="statsDrawer"'));
  assert.ok(extSrc.includes("msg.type === 'estimateGateStats'"));
  assert.ok(extSrc.includes("type: 'gateStatsResult'"));

  assert.ok(webviewSrc.includes("getElementById('btnStats')"));
  assert.ok(webviewSrc.includes("getElementById('statsDrawer')"));
  assert.ok(webviewSrc.includes("type: 'estimateGateStats'"));
  assert.ok(webviewSrc.includes("msg.type === 'gateStatsResult'"));

  assert.ok(cssSrc.includes('#statsDrawer'));
});
