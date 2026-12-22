'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveDesignClosure, describeType, inferModules, parseText, formatStub } = require('../src/blackboxStubs');
const { buildArchitectureGraph, buildArchitectureViews, bundleLabel } = require('../src/architectureGraph');
const { filesWithErrors, elaborateModule } = require('../src/yosysRunner');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl_bb_test_'));
  const abs = {};
  for (const [rel, text] of Object.entries(files)) {
    abs[rel] = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs[rel]), { recursive: true });
    fs.writeFileSync(abs[rel], text);
  }
  return { abs, all: Object.values(abs), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const SOC = {
  'rtl/top/soc.sv': `module soc import cfg_pkg::*; (input logic clk_in, rst_n, input logic [DW-1:0] din, output logic [DW-1:0] dout, output logic irq);
  logic clk; logic [DW-1:0] mid [2];
  clk_wiz_0 u_clk (.clk_in1(clk_in), .clk_out1(clk));
  for (genvar i = 0; i < 2; i++) begin : lane
    missing_filter #(.ID(i), .MODE("FAST")) u_f (.clk(clk), .d(din), .q(mid[i]));
  end
  adder u_add (.a(mid[0]), .b(mid[1]), .y(dout));
  broken u_brk (.a(clk_in), .y(irq));
  IBUFDS u_spare (.I(rst_n), .IB(rst_n), .O());
endmodule`,
  'rtl/common/cfg_pkg.sv': 'package cfg_pkg; localparam DW = 12; endpackage',
  'rtl/dsp/adder.sv': 'module adder import cfg_pkg::*; (input logic [DW-1:0] a, b, output logic [DW-1:0] y); assign y = a + b; endmodule',
  'rtl/dsp/broken.sv': 'module broken(input logic a, output logic y); assign y = a +; endmodule',
  'rtl/dsp/unused.sv': 'module unused(input logic a); endmodule'
};

test('closure finds modules and packages in other project folders and reports the missing ones', () => {
  const p = project(SOC);
  try {
    const top = p.abs['rtl/top/soc.sv'];
    const c = resolveDesignClosure({ targetFile: top, topModule: 'soc', files: [top], searchFiles: p.all });
    const names = c.extraFiles.map(f => path.basename(f));
    assert.deepStrictEqual(names.slice().sort(), ['adder.sv', 'broken.sv', 'cfg_pkg.sv']);
    assert.strictEqual(names[0], 'cfg_pkg.sv', 'packages compile first');
    assert.deepStrictEqual([...c.unresolved].sort(), ['IBUFDS', 'clk_wiz_0', 'missing_filter']);
  } finally {
    p.cleanup();
  }
});

test('empty port-only modules such as Vivado IP stubs are recognized', () => {
  const { units } = parseText(`module ip_0(clk, q) /* synthesis syn_black_box */;
    input clk; output [7:0]q;
  endmodule
  module real_one(input a, output b); assign b = a; endmodule`);
  assert.strictEqual(units.get('ip_0').isStub, true);
  assert.strictEqual(units.get('real_one').isStub, false);
});

test('describeType sizes vectors, structs, aliases and unpacked arrays', () => {
  const types = new Map([['10', 'logic[1:0]'], ['11', 'struct packed{logic[2:0] q;10 p::e e;}m.s$1']]);
  assert.strictEqual(describeType('logic[3:0][7:0]', types).width, 32);
  assert.strictEqual(describeType('11 m.t', types).width, 5);
  assert.deepStrictEqual(describeType('logic$[0:3]', types), { width: 1, unpacked: ['[0:3]'] });
  assert.strictEqual(describeType('real', types).width, 0);
});

test('a net shared by unknown modules gets exactly one driver', () => {
  const net = addr => ({ kind: 'NamedValue', type: 'logic', symbol: `${addr} n` });
  const info = {
    typesByAddr: new Map(),
    drivers: new Map([['1', [{ addr: '1', path: [] }]]]),
    inoutNets: new Set(),
    ifaces: new Map(),
    found: [
      { type: 'pll', ports: [{ name: 'ref', expr: net(1) }, { name: 'clk_out1', expr: net(2) }] },
      { type: 'fifo', ports: [{ name: 'clk', expr: net(2) }, { name: 'lonely', expr: net(3) }] }
    ]
  };
  const mods = inferModules(info);
  assert.strictEqual(mods.get('pll').ports.get('ref').dir, 'input');
  assert.strictEqual(mods.get('pll').ports.get('clk_out1').dir, 'output');
  assert.strictEqual(mods.get('fifo').ports.get('clk').dir, 'input');
  assert.strictEqual(mods.get('fifo').ports.get('lonely').dir, 'output');
  assert.match(formatStub('pll', mods.get('pll'), new Map()), /\(\* blackbox, keep \*\)\nmodule pll/);
});

test('filesWithErrors reads Windows and POSIX compiler messages', () => {
  const out = filesWithErrors('rtl/a.sv:3: ERROR: bad\nrtl/b.sv:4:2: warning: meh\nnot an error line', os.tmpdir());
  assert.deepStrictEqual([...out], [path.resolve(os.tmpdir(), 'rtl/a.sv')]);
});

test('architecture view stacks lanes, clusters gates and bundles signals', () => {
  const pin = (nodeId, portName) => ({ nodeId, portName });
  const sub = (name, type) => ({ id: `cell:${name}`, name, displayName: name, type, isSubmodule: true, symbolKind: 'submodule', src: [], inputs: [], outputs: [] });
  const gate = (name, kind) => ({ id: `cell:${name}`, name, displayName: name, type: '$x', isSubmodule: false, symbolKind: kind, src: [], inputs: [], outputs: [] });
  const net = (id, name, width, driver, ...sinks) => ({ id, name, width, isClkRst: false, src: [], driver, sinks });
  const graph = {
    moduleName: 'm',
    topPorts: ['tdata', 'tvalid', 'tready'].map(s => ({ id: `port:s_axis_${s}`, name: `s_axis_${s}`, direction: s === 'tready' ? 'output' : 'input', width: s === 'tdata' ? 32 : 1, src: [] })),
    blocks: [sub('lane[0].u', 'rx'), sub('lane[1].u', 'rx'), gate('g1', 'and'), gate('g2', 'dff')],
    nets: [
      net('n0', 's_axis_tdata', 32, pin('port:s_axis_tdata', 's_axis_tdata'), pin('cell:lane[0].u', 'd'), pin('cell:lane[1].u', 'd')),
      net('n1', 's_axis_tvalid', 1, pin('port:s_axis_tvalid', 's_axis_tvalid'), pin('cell:lane[0].u', 'v')),
      net('n2', 's_axis_tready', 1, pin('cell:lane[0].u', 'r'), pin('port:s_axis_tready', 's_axis_tready')),
      net('n3', 'x', 4, pin('cell:lane[1].u', 'q'), pin('cell:g1', 'A')),
      net('n4', 'y', 1, pin('cell:g1', 'Y'), pin('cell:g2', 'D'))
    ]
  };
  const a = buildArchitectureGraph(graph);
  assert.strictEqual(a.topPorts.length, 1);
  assert.deepStrictEqual(a.blocks.map(b => b.instanceCount || 0), [2, 0]);
  assert.strictEqual(a.blocks[1].type, '2 cells, 1 registers');
  assert.strictEqual(a.nets.length, 2);
  assert.strictEqual(a.nets[0].width, 33);
  assert.deepStrictEqual(a.nets[0].returns.map(r => r.name), ['s_axis_tready']);
  for (const n of a.nets) {
    for (const end of [n.driver, ...n.sinks]) {
      const block = a.blocks.find(b => b.id === end.nodeId);
      assert.ok(block ? [...block.inputs, ...block.outputs].some(p => p.name === end.portName) : a.topPorts.some(p => p.name === end.portName));
    }
  }
  // Blocks only: the path lane -> g1 -> g2 -> port survives as an indirect connection.
  const out = { id: 'port:done', name: 'done', direction: 'output', width: 1, src: [] };
  const only = buildArchitectureGraph({
    ...graph, topPorts: [...graph.topPorts, out], nets: [...graph.nets, net('n5', 'done', 1, pin('cell:g2', 'Q'), pin('port:done', 'done'))]
  }, { blocksOnly: true });
  assert.ok(only.blocks.every(b => b.isSubmodule));
  assert.deepStrictEqual(only.nets.filter(n => n.isIndirect).map(n => [n.driver.nodeId, n.sinks[0].nodeId, n.name]), [['cell:lane[0].u', 'port:done', 'x']]);
  assert.strictEqual(buildArchitectureGraph({ ...graph, blocks: [gate('g1', 'and')] }), null);
  assert.strictEqual(bundleLabel(['m_axi_awaddr', 'm_axi_wdata']), 'm_axi_* (2)');
});

test('architecture wires go around blocks and labels stay clear of them', () => {
  const { routeAll, placeLabel } = require('../media/archRouter');
  const rects = [{ x: 0, y: 0, w: 100, h: 60 }, { x: 200, y: 0, w: 100, h: 60 }, { x: 400, y: 0, w: 100, h: 60 }];
  const routes = routeAll(rects, [
    { key: 'past', net: 'a', from: { x: 100, y: 30 }, to: { x: 400, y: 30 } },
    { key: 'back', net: 'b', from: { x: 500, y: 40 }, to: { x: 0, y: 40 } }
  ]);
  assert.strictEqual(routes.size, 2);
  const inside = (x, y) => rects.some(r => x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h);
  for (const pts of routes.values()) {
    for (let i = 1; i < pts.length; i++) {
      const [x1, y1] = pts[i - 1], [x2, y2] = pts[i];
      assert.ok(x1 === x2 || y1 === y2, 'right angles only');
      for (let t = 0; t <= 1; t += 0.01) assert.ok(!inside(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t));
    }
    const box = placeLabel(pts, 60, 14, rects, []);
    assert.ok(box && !rects.some(r => box.x < r.x + r.w && box.x + box.w > r.x && box.y < r.y + r.h && box.y + box.h > r.y));
  }
  assert.strictEqual(placeLabel([[110, 30], [190, 30]], 100, 14, rects, []), null, 'no free spot, no label');
});

test('different signals never share an architecture line', () => {
  const { routeAll, fanOut, placeLabel } = require('../media/archRouter');
  const rects = [{ x: 0, y: 0, w: 60, h: 22 }, { x: 300, y: 0, w: 100, h: 60 }, { x: 300, y: 120, w: 100, h: 60 }];
  const port = () => ({ x: 60, y: 11, side: 'right', portH: 22 });
  const wires = [
    { key: 'data', net: 'data', from: port(), to: { x: 300, y: 30, side: 'left' } },
    { key: 'ctl', net: 'ctl', from: port(), to: { x: 300, y: 150, side: 'left' } }
  ];
  fanOut(wires);
  assert.ok(wires[0].from.y < wires[1].from.y, 'ordered by where they go');
  const routes = routeAll(rects, wires);
  const segments = key => routes.get(key).slice(1).map((p, i) => [routes.get(key)[i], p]);
  for (const [a, b] of segments('data')) {
    for (const [c, d] of segments('ctl')) {
      for (const k of [0, 1]) {
        if (a[1 - k] !== b[1 - k] || c[1 - k] !== d[1 - k] || Math.abs(a[1 - k] - c[1 - k]) > 3) continue;
        assert.ok(Math.min(Math.max(a[k], b[k]), Math.max(c[k], d[k])) - Math.max(Math.min(a[k], b[k]), Math.min(c[k], d[k])) <= 1);
      }
    }
  }
  // A crossing wire at the middle pushes the label aside.
  const box = placeLabel([[0, 50], [400, 50]], 40, 14, [], [], [[[200, 0], [200, 100]]]);
  assert.ok(box.x > 200 || box.x + box.w < 200);
});

test('parallel lines keep their distance and clock trunks are drawn once', () => {
  const { routeAll, branchOf } = require('../media/archRouter');
  const rects = [0, 30, 60].flatMap(y => [{ x: 0, y, w: 40, h: 8 }, { x: 600, y: y + 200, w: 40, h: 8 }]);
  const routes = routeAll(rects, [0, 30, 60].map(y => ({ key: `n${y}`, net: `n${y}`, from: { x: 40, y: y + 4 }, to: { x: 600, y: y + 204 } })));
  const verticals = [...routes.values()].map(pts => pts.find((p, i) => i && p[0] === pts[i - 1][0])[0]).sort((a, b) => a - b);
  assert.ok(verticals[1] - verticals[0] >= 17 && verticals[2] - verticals[1] >= 17, String(verticals));
  assert.deepStrictEqual(branchOf([[0, 0], [50, 0], [50, 30], [90, 30]], [[[0, 0], [80, 0], [80, 9]]]), [[50, 0], [50, 30], [90, 30]]);
  assert.deepStrictEqual(branchOf([[0, 0], [90, 0]], [[[0, 0], [50, 0], [50, 30]]]), [[50, 0], [90, 0]]);
});

test('logic of a generate loop merges, also across arrays', () => {
  const stage = i => ({ id: `cell:st[${i}].u`, name: `st[${i}].u`, displayName: `st[${i}].u`, type: 'stage', symbolKind: 'submodule', isSubmodule: true, inputs: [], outputs: [], src: [] });
  const mem = (i, kind) => ({ id: `cell:${kind}${i}`, name: `${kind}${i}`, displayName: kind, type: `$mem${kind}_v2`, symbolKind: 'generic', memId: `m${i}`, isSubmodule: false, inputs: [], outputs: [], src: [] });
  const wire = (id, name, from, to) => ({ id, name, width: 8, src: [], driver: { nodeId: from, portName: 'q' }, sinks: [{ nodeId: to, portName: 'd' }] });
  const mult = { ...stage(9), id: 'cell:m', name: 'm', type: 'mult' };
  const graph = {
    moduleName: 'm', topPorts: [],
    blocks: [stage(0), stage(1), mult, mem(0, 'wr'), mem(0, 'rd'), mem(1, 'wr'), mem(1, 'rd')],
    nets: [0, 1].flatMap(i => [wire(`a${i}`, `st[${i}].x`, `cell:st[${i}].u`, `cell:wr${i}`), wire(`b${i}`, `$${i}`, `cell:rd${i}`, 'cell:m')])
  };
  const a = buildArchitectureGraph(graph);
  const logic = a.blocks.filter(b => b.symbolKind === 'logic_cluster');
  assert.deepStrictEqual(logic.map(b => b.type), ['4 cells, 2 arrays']);
  assert.deepStrictEqual(a.nets.map(n => [n.name, n.driver.nodeId, n.sinks[0].nodeId]).sort(), [['d', logic[0].id, 'cell:m'], ['st[*].x', 'cell:st[0].u', logic[0].id]]);
  const only = buildArchitectureGraph(graph, { blocksOnly: true });
  assert.deepStrictEqual(only.nets.map(n => [n.driver.nodeId, n.sinks[0].nodeId, n.isIndirect]), [['cell:st[0].u', 'cell:m', true]]);
});

test('a module that computes something itself shows its datapath', () => {
  const pin = (name, width, constant) => ({ name, width, bits: Array(width).fill(constant ? '0' : 2) });
  const cell = (id, type, symbolKind, inputs, outputs, extra) => ({ id, name: id, type, symbolKind, inputs, outputs, src: [], ...extra });
  const net = (name, width, from, pinName, ...sinks) => ({ id: name, name, width, src: [], driver: { nodeId: from, portName: pinName }, sinks: sinks.map(([nodeId, portName]) => ({ nodeId, portName })) });
  const blocks = [], nets = [];
  const taps = [];
  for (const i of [0, 1]) {
    const mul = `cell:$mul${i}`, reg = `cell:$driver$g[${i}].m`;
    blocks.push(cell(mul, '$mul', 'arith', [pin('A', 8), pin('B', 8, true)], [pin('Y', 16)]));
    blocks.push(cell(reg, '$dff', 'dff', [pin('D', 16)], [pin('Q', 16)]));
    nets.push(net(`$y${i}`, 16, mul, 'Y', [reg, 'D']), net(`g[${i}].m`, 16, reg, 'Q', ['cell:$sum', i ? 'B' : 'A']));
    taps.push([mul, 'A']);
  }
  blocks.push(cell('cell:$rd', '$memrd_v2', 'generic', [], [pin('DATA', 8)], { memId: '\\line' }));
  nets.push(net('$r', 8, 'cell:$rd', 'DATA', ...taps));
  blocks.push(cell('cell:$sum', '$add', 'arith', [pin('A', 16), pin('B', 16)], [pin('Y', 17)]));
  blocks.push(cell('cell:$driver$total', '$dff', 'dff', [pin('D', 17)], [pin('Q', 17)]));
  nets.push(net('$s', 17, 'cell:$sum', 'Y', ['cell:$driver$total', 'D']));
  const views = buildArchitectureViews({ moduleName: 'm', topPorts: [], blocks, nets });
  assert.strictEqual(views.architecture, null, 'there are no submodules');
  const shown = views.architectureWithLogic;
  assert.strictEqual(shown.isDatapath, true);
  assert.deepStrictEqual(shown.blocks.map(b => [b.displayName, b.type]).sort(), [
    ['g[*] ×2', '1 constant multiplier, 1 register'],
    ['line', 'array, 8b wide'],
    ['total', '1 adder, 17b register']
  ]);
  assert.ok(shown.nets.some(n => n.name === 'line'), 'array reads carry the name of the array');
});

test('signals that meet at one pin get a row each', () => {
  const u = { id: 'cell:u', name: 'u', displayName: 'u', type: 't', symbolKind: 'submodule', isSubmodule: true, inputs: [], outputs: [], src: [] };
  const port = name => ({ id: `port:${name}`, name, direction: 'input', width: 1, src: [] });
  const net = name => ({ id: name, name, width: 1, src: [], driver: { nodeId: `port:${name}`, portName: name }, sinks: [{ nodeId: 'cell:u', portName: 'x' }] });
  const a = buildArchitectureGraph({ moduleName: 'm', topPorts: [port('en'), port('data')], blocks: [u], nets: [net('en'), net('data')] });
  assert.deepStrictEqual(a.blocks[0].inputs.map(p => p.label), ['x (en)', 'x (data)']);
  assert.strictEqual(new Set(a.nets.map(n => n.sinks[0].portName)).size, 2);
});

test('schematic wires branch from one line and never pass behind a block', () => {
  const { routeColumns } = require('../media/archRouter');
  const rects = new Map();
  for (let c = 0; c < 4; c++) for (let r = 0; r < 5; r++) rects.set(`${c}.${r}`, { x: c * 200, y: r * 60, w: 80, h: 35 });
  const out = (c, r) => ({ node: `${c}.${r}`, x: c * 200 + 80, y: r * 60 + 17, side: 'right' });
  const into = (c, r, side = 'left') => ({ node: `${c}.${r}`, x: c * 200 + (side === 'bottom' ? 40 : 0), y: r * 60 + (side === 'bottom' ? 35 : 10), side });
  const nets = [
    { id: 'clk', from: out(0, 0), sinks: [1, 2, 3].flatMap(c => [0, 1, 2, 3, 4].map(r => into(c, r))) },
    { id: 'far', from: out(0, 2), sinks: [into(3, 2)] },
    { id: 'back', from: out(3, 1), sinks: [into(0, 3), into(1, 2, 'bottom')] }
  ];
  const { wires: routes, shifts } = routeColumns(rects, nets);
  assert.ok([...shifts.values()].every(dx => dx === 0), 'enough room already');
  for (const [id, { segments }] of routes) {
    for (const [[x1, y1], [x2, y2]] of segments) {
      assert.ok(Math.abs(x1 - x2) < 0.01 || Math.abs(y1 - y2) < 0.01, 'right angles only');
      for (const r of rects.values()) {
        const hit = Math.max(x1, x2) > r.x + 0.5 && Math.min(x1, x2) < r.x + r.w - 0.5 && Math.max(y1, y2) > r.y + 0.5 && Math.min(y1, y2) < r.y + r.h - 0.5;
        assert.ok(!hit, `${id} passes behind a block`);
      }
    }
  }
  const vertical = routes.get('clk').segments.filter(([a, b]) => a[0] === b[0]);
  assert.strictEqual(vertical.length, 3, 'one vertical line per column');
  assert.ok(routes.get('clk').dots.length >= 12);
  // A bus of many signals in a narrow gap pushes the next column away.
  const dense = new Map([...Array(40).keys()].flatMap(r => [[`0.${r}`, { x: 0, y: r * 60, w: 80, h: 35 }], [`1.${r}`, { x: 120, y: r * 60, w: 80, h: 35 }]]));
  const reversed = routeColumns(dense, [...Array(40).keys()].map(r => ({ id: `n${r}`, from: out(0, r), sinks: [{ ...into(1, 39 - r), x: 120 }] })));
  assert.ok(reversed.shifts.get('1.0') > 200);
  const lanes = [...reversed.wires.values()].flatMap(w => w.segments.filter(([a, b]) => a[0] === b[0]).map(([a]) => a[0])).sort((p, q) => p - q);
  assert.ok(lanes.every((x, i) => !i || x - lanes[i - 1] > 7.9));
  // Every pin is reached.
  for (const n of nets) {
    const ends = new Set(routes.get(n.id).segments.flat().map(String));
    for (const p of [n.from, ...n.sinks]) assert.ok(ends.has(String([p.x, p.y])));
  }
});

// Needs a real toolchain: set RTL_STUDIO_CONFIG as described in testEnv.js.
test('a design with missing modules elaborates with black boxes', { skip: !process.env.RTL_STUDIO_CONFIG }, async () => {
  const { tool } = require('./testEnv');
  const p = project(SOC);
  try {
    const graph = await elaborateModule({
      yosysPath: tool('yosysPath'),
      toolchain: { slang: tool('slangPath'), dot: tool('dotPath') },
      targetFile: p.abs['rtl/top/soc.sv'],
      topModule: 'soc',
      searchFiles: p.all
    });
    const block = name => graph.blocks.find(b => b.name === name);
    assert.strictEqual(graph.isTestbench, undefined, 'must not fall back to the testbench view');
    assert.strictEqual(block('u_clk').blackboxReason, 'missing');
    assert.strictEqual(block('u_spare').blackboxReason, 'vendor');
    assert.strictEqual(block('u_brk').blackboxReason, 'excluded');
    assert.ok(!block('u_add').isBlackbox, 'a broken sibling must not black out healthy modules');
    assert.strictEqual(path.basename(block('u_add').defSrc.file), 'adder.sv', 'closed boxes keep their definition');
    assert.strictEqual(graph.stats.hierarchy, null);
    const lane = block('lane[1].u_f');
    assert.deepStrictEqual(lane.inputs.map(x => `${x.name}:${x.width}`), ['clk:1', 'd:12']);
    assert.deepStrictEqual(lane.outputs.map(x => `${x.name}:${x.width}`), ['q:12']);
    assert.strictEqual(lane.defSrc, null);
    assert.ok(graph.architecture.blocks.some(b => b.instanceCount === 2 && b.isBlackbox));
  } finally {
    p.cleanup();
  }
});
