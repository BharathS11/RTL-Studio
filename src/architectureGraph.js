'use strict';

/**
 * Architecture overview of an elaborated module.
 *
 * Reduces a schematic to the parts that matter when reading a large design:
 *   - submodules, black boxes, interfaces and testbench blocks stay as blocks,
 *   - repeated instances (`lane[0].u_rx`, `lane[1].u_rx`, ...) collapse into one stack,
 *   - connected gates/registers collapse into one "logic" block, and so do those that sit
 *     between the same blocks (the per-stage logic of a generate loop),
 *   - all signals between two blocks become one connection,
 *   - top-level ports sharing a prefix (`m_axi_*`) become one port.
 *
 * The result has the same shape as a schematic graph, so the same layout and viewer code
 * draws it. A kept block reuses the id of the (first) original block, which keeps source
 * navigation and drill-down working.
 */

const { datapathStages, isDatapathCell } = require('./datapath');

const MAJOR_KINDS = new Set(['submodule', 'interface', 'tb_block']);
const CONST_KINDS = new Set(['vcc', 'gnd', 'const']);
const MIN_PORT_GROUP = 3;
const MAX_STAGES = 40; // more than this is a schematic again, not an overview

const isMajor = b => b.isSubmodule || MAJOR_KINDS.has(b.symbolKind);

/** Longest `_`-terminated prefix shared by all names, without the underscore. */
function commonPrefix(names) {
  if (names.length === 0) return '';
  let prefix = names[0];
  for (const n of names) {
    while (!n.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  const cut = prefix.lastIndexOf('_');
  return cut > 0 ? prefix.slice(0, cut) : '';
}

function bundleLabel(names) {
  let unique = [...new Set(names)];
  if (unique.length === 1) return unique[0];
  // Copies of one signal from a generate loop or array read as one name: `lane[*].data`.
  unique = [...new Set(unique.map(n => n.replace(/\[\d+\]/g, '[*]')))];
  if (unique.length === 1) return unique[0];
  const prefix = commonPrefix(unique);
  return prefix ? `${prefix}_* (${unique.length})` : `${unique.length} signals`;
}

/** Group top-level ports by the part of the name before the last underscore. */
function groupPorts(topPorts, clockIds = new Set()) {
  const buckets = new Map();
  for (const p of topPorts) {
    const cut = p.name.lastIndexOf('_');
    // Clocks and resets stay separate, so their lines never run along with the data.
    const key = clockIds.has(p.id) ? `${p.name} clock` : cut > 0 ? p.name.slice(0, cut) : p.name;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(p);
  }
  const ports = [];
  const nodeOf = new Map();
  for (const [key, members] of buckets) {
    if (members.length < MIN_PORT_GROUP) {
      for (const p of members) {
        ports.push({ ...p });
        nodeOf.set(p.id, p.id);
      }
      continue;
    }
    const bits = dir => members.filter(p => p.direction === dir).reduce((s, p) => s + p.width, 0);
    const id = `portgroup:${key}`;
    ports.push({
      id,
      name: `${key}_* (${members.length})`,
      direction: bits('output') > bits('input') ? 'output' : 'input',
      width: 1,
      bits: [],
      src: members[0].src || [],
      members: members.map(p => `${p.direction} ${p.name}${p.width > 1 ? `[${p.width}]` : ''}`)
    });
    for (const p of members) nodeOf.set(p.id, id);
  }
  return { ports, nodeOf };
}

/**
 * @param {boolean} [options.blocksOnly] leave gates and registers out entirely; blocks
 *   that only connect through them get an `isIndirect` connection instead
 * @param {boolean} [options.datapath] show the module's own logic as named stages instead of
 *   anonymous logic blocks
 * @returns {object|null} architecture graph, or null when there is nothing to show
 */
function buildArchitectureGraph(graph, { blocksOnly = false, datapath = false } = {}) {
  const majors = graph.blocks.filter(isMajor);
  if (majors.length === 0 && !datapath) return null;

  const { ports, nodeOf } = groupPorts(graph.topPorts, new Set(graph.nets.filter(n => n.isClkRst && n.driver).map(n => n.driver.nodeId)));
  const nodes = new Map(); // id -> architecture block

  const stacks = new Map();
  for (const b of majors) {
    const pattern = b.name.replace(/\[\d+\]/g, '[*]');
    const key = `${b.type}|${pattern}`;
    if (!stacks.has(key)) stacks.set(key, { pattern, members: [] });
    stacks.get(key).members.push(b);
  }
  for (const { pattern, members } of stacks.values()) {
    const first = members[0];
    nodes.set(first.id, {
      ...first,
      displayName: members.length > 1 ? `${pattern} ×${members.length}` : first.displayName,
      instanceCount: members.length,
      inputs: [],
      outputs: []
    });
    for (const b of members) nodeOf.set(b.id, first.id);
  }

  // Connected gates and registers form one logic block (union-find over their nets).
  const gates = graph.blocks.filter(b => !isMajor(b) && !CONST_KINDS.has(b.symbolKind));
  const parent = new Map(gates.map(b => [b.id, b.id]));
  const find = (id) => {
    while (parent.get(id) !== id) {
      parent.set(id, parent.get(parent.get(id)));
      id = parent.get(id);
    }
    return id;
  };
  for (const n of graph.nets) {
    if (n.isClkRst || !n.driver || !parent.has(n.driver.nodeId)) continue;
    for (const s of n.sinks) {
      if (parent.has(s.nodeId)) parent.set(find(s.nodeId), find(n.driver.nodeId));
    }
  }
  const arrays = new Map(); // memory id -> cells accessing it
  for (const b of gates) {
    if (!b.memId) continue;
    if (!arrays.has(b.memId)) arrays.set(b.memId, []);
    arrays.get(b.memId).push(b);
    parent.set(find(b.id), find(arrays.get(b.memId)[0].id));
  }

  // Which blocks and ports each piece of logic sits between.
  const between = new Map();
  const touch = (gate, side, other) => {
    const root = find(gate);
    if (!between.has(root)) between.set(root, { in: new Set(), out: new Set() });
    between.get(root)[side].add(nodeOf.get(other));
  };
  for (const n of graph.nets) {
    if (n.isClkRst || n.isConst || !n.driver) continue;
    for (const s of n.sinks) {
      if (parent.has(s.nodeId) && nodeOf.has(n.driver.nodeId)) touch(s.nodeId, 'in', n.driver.nodeId);
      if (parent.has(n.driver.nodeId) && nodeOf.has(s.nodeId)) touch(n.driver.nodeId, 'out', s.nodeId);
    }
  }
  const rootByPlace = new Map();
  for (const [root, { in: from, out: to }] of between) {
    const key = `${[...from].sort().join()}>${[...to].sort().join()}`;
    if (rootByPlace.has(key)) parent.set(root, rootByPlace.get(key));
    else rootByPlace.set(key, root);
  }

  const clusters = new Map();
  for (const b of gates) {
    const root = find(b.id);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(b);
  }
  if (datapath) {
    const stages = datapathStages(graph, gates);
    if (stages.length < 2 || stages.length > MAX_STAGES) return null;
    stages.forEach((stage, i) => {
      const id = `logic:stage${i}`;
      nodes.set(id, {
        id,
        name: stage.name,
        displayName: stage.label,
        type: stage.type,
        instanceCount: stage.count,
        isSubmodule: false,
        symbolKind: 'logic_cluster',
        src: stage.src,
        defSrc: null,
        inputs: [],
        outputs: []
      });
      for (const b of stage.members) nodeOf.set(b.id, id);
    });
  }
  for (const [root, members] of blocksOnly || datapath ? [] : clusters) {
    const id = `logic:${root}`;
    const registers = members.filter(b => b.symbolKind === 'dff').length;
    const memories = new Set(members.filter(b => b.memId).map(b => b.memId)).size;
    nodes.set(id, {
      id,
      name: id,
      displayName: registers > 0 ? 'Registers + logic' : memories > 0 ? 'Memory + logic' : 'Logic',
      type: `${members.length} cells${registers > 0 ? `, ${registers} registers` : ''}${memories > 0 ? `, ${memories} arrays` : ''}`,
      isSubmodule: false,
      symbolKind: 'logic_cluster',
      src: (members.find(b => b.src && b.src.length) || { src: [] }).src,
      defSrc: null,
      inputs: [],
      outputs: []
    });
    for (const b of members) nodeOf.set(b.id, id);
  }

  // One connection per pair of nodes (clock/reset kept apart so it can be hidden).
  const arrayName = new Map(gates.filter(b => datapath && b.memId).map(b => [b.id, b.memId.replace(/^\\/, '')]));
  const bundles = new Map();
  for (const n of graph.nets) {
    if (!n.driver || n.isConst) continue;
    const from = nodeOf.get(n.driver.nodeId);
    for (const s of n.sinks) {
      const to = nodeOf.get(s.nodeId);
      if (!from || !to || from === to) continue;
      const key = `${from}|${to}|${n.isClkRst ? 'clk' : 'data'}`;
      if (!bundles.has(key)) bundles.set(key, { from, to, isClkRst: Boolean(n.isClkRst), signals: new Map(), fromPins: [], toPins: [], src: n.src || [] });
      const b = bundles.get(key);
      b.signals.set(n.id, { name: n.name.startsWith('$') && arrayName.get(n.driver.nodeId) || n.name, width: n.width, fromPin: n.driver.portName, toPin: s.portName });
      b.fromPins.push(n.driver.portName);
      b.toPins.push(s.portName);
    }
  }

  if (blocksOnly) {
    const gateIds = new Set(gates.map(b => b.id));
    const arrayOf = new Map(gates.filter(b => b.memId).map(b => [b.id, b.memId]));
    const drivenBy = new Map(); // gate id -> data nets it drives
    for (const n of graph.nets) {
      if (n.isClkRst || !n.driver || !gateIds.has(n.driver.nodeId)) continue;
      if (!drivenBy.has(n.driver.nodeId)) drivenBy.set(n.driver.nodeId, []);
      drivenBy.get(n.driver.nodeId).push(n);
    }
    for (const n of graph.nets) {
      const from = !n.isClkRst && !n.isConst && n.driver && nodeOf.get(n.driver.nodeId);
      if (!from) continue;
      // Follow the signal through gates and registers until it reaches blocks or ports.
      const seen = new Set();
      const queue = n.sinks.filter(s => gateIds.has(s.nodeId)).map(s => s.nodeId);
      while (queue.length) {
        const gate = queue.pop();
        if (seen.has(gate)) continue;
        seen.add(gate);
        const array = arrayOf.get(gate);
        if (array) queue.push(...arrays.get(array).map(b => b.id));
        for (const out of drivenBy.get(gate) || []) {
          for (const s of out.sinks) {
            if (gateIds.has(s.nodeId)) { queue.push(s.nodeId); continue; }
            const to = nodeOf.get(s.nodeId);
            if (!to || to === from || bundles.has(`${from}|${to}|data`)) continue;
            const key = `${from}|${to}|via`;
            if (!bundles.has(key)) bundles.set(key, { from, to, isClkRst: false, isIndirect: true, signals: new Map(), fromPins: [], toPins: [], src: n.src || [] });
            const b = bundles.get(key);
            b.signals.set(n.id, { name: n.name, width: n.width });
            b.fromPins.push(n.driver.portName);
            b.toPins.push(s.portName);
          }
        }
      }
    }
  }

  // Back-pressure (tready and the like) reaches every block through logic. It would add
  // lines running against the data flow, so the blocks-only view leaves it out.
  const directionOf = new Map(ports.map(p => [p.id, p.direction]));
  for (const [key, b] of [...bundles]) {
    if (b.isIndirect && (directionOf.get(b.from) === 'output' || directionOf.get(b.to) === 'input')) bundles.delete(key);
  }

  const portIds = new Set(ports.map(p => p.id));
  const bits = b => [...b.signals.values()].reduce((s, x) => s + x.width, 0);

  // Fold narrow return paths (ready/ack/status) into the connection they belong to.
  for (const [key, b] of [...bundles]) {
    const kind = key.split('|')[2];
    const back = bundles.get(`${b.to}|${b.from}|${kind}`);
    if (!back || !bundles.has(key)) continue;
    const viaPortGroup = [b.from, b.to].some(id => id.startsWith('portgroup:'));
    if (bits(back) >= bits(b) || (!viaPortGroup && bits(back) * 8 > bits(b))) continue;
    b.returns = [...back.signals.values()];
    bundles.delete(`${b.to}|${b.from}|${kind}`);
  }

  const portNames = new Map(ports.map(p => [p.id, p.name]));
  // Connections that end on the same pin get a row each, so their lines never join.
  const arrivals = new Map();
  for (const b of bundles.values()) {
    if (portIds.has(b.to) || b.to.startsWith('logic:')) continue;
    const key = `${b.to}|${bundleLabel(b.toPins)}`;
    arrivals.set(key, (arrivals.get(key) || 0) + 1);
  }
  const addPin = (nodeId, side, names, signalNames) => {
    if (portIds.has(nodeId)) return portNames.get(nodeId);
    const list = nodes.get(nodeId)[side];
    let label = bundleLabel(names);
    if (side === 'inputs' && arrivals.get(`${nodeId}|${label}`) > 1) label += ` (${bundleLabel(signalNames)})`;
    const name = `${side}:${label}`;
    if (!list.some(p => p.name === name)) {
      list.push({ name, label, direction: side === 'inputs' ? 'input' : 'output', width: 1, bits: [] });
    }
    return name;
  };

  const nets = [];
  // Widest first: the layout breaks feedback loops at the connections it sees last.
  for (const b of [...bundles.values()].sort((x, y) => Number(Boolean(x.isIndirect)) - Number(Boolean(y.isIndirect)) || bits(y) - bits(x))) {
    const signals = [...b.signals.values()];
    // Unnamed wires get internal names like `$328y`; the pins they connect say more.
    const named = pin => (/^[A-Za-z_]\w*$/.test(pin || '') ? pin : 'internal');
    const pinOf = x => (!b.to.startsWith('logic:') ? named(x.toPin) : !b.from.startsWith('logic:') ? named(x.fromPin) : 'internal');
    const names = signals.map(s => (s.name.startsWith('$') ? pinOf(s) : s.name));
    // Gate pins are all called A/B/Y, so a logic block shows net names instead.
    const pinNames = (id, pins) => (id.startsWith('logic:') ? names : pins);
    nets.push({
      id: `archnet:${blocksOnly ? 'blocks' : datapath ? 'stages' : 'logic'}:${nets.length}`,
      name: bundleLabel(names),
      aliases: names,
      width: bits(b),
      isClkRst: b.isClkRst,
      isBundle: true,
      isIndirect: Boolean(b.isIndirect),
      signals,
      returns: b.returns || [],
      src: b.src,
      driver: { nodeId: b.from, portName: addPin(b.from, 'outputs', pinNames(b.from, b.fromPins)), isTopPort: portIds.has(b.from) },
      sinks: [{ nodeId: b.to, portName: addPin(b.to, 'inputs', pinNames(b.to, b.toPins), names), isTopPort: portIds.has(b.to), bitCount: bits(b) }]
    });
  }

  return {
    moduleName: graph.moduleName,
    moduleSrc: graph.moduleSrc,
    isTestbench: graph.isTestbench,
    isArchitecture: true,
    isDatapath: datapath,
    topPorts: ports,
    blocks: [...nodes.values()],
    nets
  };
}

/** The overviews of a module: submodules only, and with its own logic. Either may be null. */
function buildArchitectureViews(graph) {
  const own = graph.blocks.filter(b => !isMajor(b) && !CONST_KINDS.has(b.symbolKind));
  const datapath = own.some(isDatapathCell) ? buildArchitectureGraph(graph, { datapath: true }) : null;
  return {
    architecture: buildArchitectureGraph(graph, { blocksOnly: true }),
    architectureWithLogic: datapath || buildArchitectureGraph(graph)
  };
}

module.exports = { buildArchitectureViews, buildArchitectureGraph, bundleLabel, groupPorts };
