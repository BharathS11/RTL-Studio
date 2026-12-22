'use strict';

/**
 * Splits the logic written directly in a module into stages a designer would recognise.
 *
 * Registers and arrays keep their names from the source, so each becomes the core of a
 * stage together with the gates that compute its next value. Stages inside a generate
 * block join into one stage named after the block, and its copies become one stack:
 * `g_sum[0].g_lut[1].ph` and its siblings are all part of `g_sum[*].g_lut[*] ×6`.
 */

const ARITH = new Map([['$mul', 'multiplier'], ['$macc', 'multiply-add'], ['$macc_v2', 'multiply-add'], ['$div', 'divider'], ['$mod', 'divider'],
  ['$add', 'adder'], ['$sub', 'adder'], ['$alu', 'adder'], ['$neg', 'negate'],
  ['$lt', 'comparator'], ['$le', 'comparator'], ['$gt', 'comparator'], ['$ge', 'comparator'], ['$eq', 'comparator'], ['$ne', 'comparator'],
  ['$shl', 'shifter'], ['$shr', 'shifter'], ['$sshl', 'shifter'], ['$sshr', 'shifter'], ['$shiftx', 'selector'],
  ['$mux', 'mux'], ['$pmux', 'mux']]);

const star = name => name.replace(/\[\d+\]/g, '[*]');
const widthOf = (block, pin) => ([...block.inputs, ...block.outputs].find(p => p.name === pin) || { width: 0 }).width;
const isConstPin = pin => Boolean(pin) && (pin.bits || []).length > 0 && pin.bits.every(b => typeof b !== 'number');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : /(s|x)$/.test(word) ? 'es' : 's'}`;

/** Arithmetic on two signals, as opposed to a counter or an address increment. */
function isDatapathCell(b) {
  if (!/^\$(mul|macc|macc_v2|add|sub|alu)$/.test(b.type)) return false;
  if (b.type.startsWith('$macc')) return true;
  const a = b.inputs.find(p => p.name === 'A'), c = b.inputs.find(p => p.name === 'B');
  if (b.type === '$mul') return true;
  return Boolean(a && c) && !isConstPin(a) && !isConstPin(c) && Math.min(a.width, c.width) >= 4;
}

/**
 * @param {object} graph full schematic
 * @param {Array<object>} gates its blocks other than submodules and constants
 * @returns {Array<{name:string, label:string, type:string, count:number, src:Array, members:Array<object>}>}
 */
function datapathStages(graph, gates) {
  const gateById = new Map(gates.map(b => [b.id, b]));
  const outNets = new Map();
  const inNets = new Map();
  const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
  for (const n of graph.nets) {
    if (!n.driver) continue;
    push(outNets, n.driver.nodeId, n);
    for (const s of n.sinks) push(inNets, s.nodeId, { net: n, pin: s.portName });
  }

  // 1. Registers and arrays, by the name of what they hold.
  const stageOf = new Map(); // gate id -> stage key
  const held = new Map(); // gate id -> signal name
  for (const b of gates) {
    let name = null;
    if (b.memId) name = b.memId.replace(/^\\/, '');
    else if (b.symbolKind === 'dff') {
      const q = (outNets.get(b.id) || [])[0];
      name = /\$driver\$(.+)$/.test(b.id) ? b.id.replace(/^.*?\$driver\$/, '') : q && !q.name.startsWith('$') ? q.name : b.name;
    }
    if (!name) continue;
    held.set(b.id, name);
    // `gen[0].sub[1].reg` belongs to the generate block `gen[0].sub[1]`.
    const bare = name.replace(/(\[\d+\])+$/, '');
    const cut = bare.lastIndexOf('.');
    stageOf.set(b.id, cut > 0 ? `${bare.slice(0, cut)}.` : bare);
  }

  // 2. Gates go with the stage they compute a value for, or else with the one they read.
  const isGate = id => gateById.has(id) && !stageOf.has(id);
  const reach = (first, next) => {
    const found = new Set();
    const seen = new Set([first]);
    const queue = [first];
    while (queue.length) {
      for (const id of next(queue.pop())) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (isGate(id)) queue.push(id);
        else found.add(stageOf.get(id) || id);
      }
    }
    return found;
  };
  const forward = id => (outNets.get(id) || []).flatMap(n => n.sinks.map(s => s.nodeId));
  const backward = id => (inNets.get(id) || []).filter(({ net }) => !net.isConst).map(({ net }) => net.driver.nodeId);
  const isStage = new Set(stageOf.values());
  const placed = new Map();
  const loose = [];
  for (const b of gates) {
    if (stageOf.has(b.id)) continue;
    const to = reach(b.id, forward);
    const from = to.size === 1 && isStage.has([...to][0]) ? null : reach(b.id, backward);
    if (!from) placed.set(b.id, [...to][0]);
    else if (from.size === 1 && isStage.has([...from][0])) placed.set(b.id, [...from][0]);
    else loose.push(b);
  }
  for (const [id, key] of placed) stageOf.set(id, key);

  // 3. What is left sits between several stages; connected pieces stay together.
  const looseIds = new Set(loose.map(b => b.id));
  for (const b of loose) {
    if (stageOf.has(b.id)) continue;
    const group = [];
    const queue = [b.id];
    looseIds.delete(b.id);
    while (queue.length) {
      const id = queue.pop();
      group.push(id);
      for (const next of [...forward(id), ...backward(id)]) if (looseIds.delete(next)) queue.push(next);
    }
    const names = group.flatMap(id => outNets.get(id) || []).map(n => n.name).filter(n => !n.startsWith('$'));
    const name = names[names.length - 1] || 'logic';
    for (const id of group) stageOf.set(id, `${name}#${b.id}`);
  }

  // 4. Copies from generate loops become one stage.
  const stages = new Map();
  for (const b of gates) {
    const key = stageOf.get(b.id);
    const name = key.replace(/#.*$/, '').replace(/\.$/, '');
    const id = key.includes('#') ? `${star(name)}#${isStage.has(key) ? '' : star(key.split('#')[1]).replace(/\$\d+$/, '')}` : star(key);
    if (!stages.has(id)) stages.set(id, { name: star(name), copies: new Set(), members: [] });
    const stage = stages.get(id);
    stage.copies.add(key);
    stage.members.push(b);
  }
  return [...stages.values()].map(({ name, copies, members }) => {
    const count = copies.size;
    const state = members.find(b => held.has(b.id));
    return {
      name,
      label: count > 1 ? `${name} ×${count}` : [...copies][0].replace(/#.*$/, '').replace(/\.$/, ''),
      type: describe(members, held, count, inNets, outNets),
      count,
      src: ((state || members[0]).src || []),
      members
    };
  });
}

/** One line on what a stage does, for one copy of it: `2 multipliers, 1 adder, 3 registers`. */
function describe(members, held, count, inNets, outNets) {
  const registers = members.filter(b => b.symbolKind === 'dff');
  const arrays = new Map();
  for (const b of members) if (b.memId) arrays.set(b.memId, [...(arrays.get(b.memId) || []), b]);
  const ops = new Map();
  for (const b of members) {
    let op = ARITH.get(b.type);
    if (op === 'multiplier' && b.inputs.some(isConstPin)) op = 'constant multiplier';
    if (op) ops.set(op, (ops.get(op) || 0) + 1);
  }
  const each = n => Math.max(1, Math.round(n / count));
  const parts = [...ops].filter(([op]) => op !== 'mux' && op !== 'comparator').map(([op, n]) => plural(each(n), op));
  if (ops.has('mux')) parts.push(plural(each(ops.get('mux')), 'mux'));

  if (registers.length === 0 && arrays.size > 0) {
    const [cells] = [...arrays.values()];
    const writes = cells.filter(b => b.type.startsWith('$memwr'));
    const reads = new Set(cells.filter(b => b.type.startsWith('$memrd')).map(b => b.id));
    const bits = widthOf(writes[0] || cells[0], 'DATA');
    // Entries that are written from other entries of the same array shift along.
    const shifted = writes.filter(b => (inNets.get(b.id) || []).some(({ net, pin }) => pin === 'DATA' && net.driver && reads.has(net.driver.nodeId)));
    const what = shifted.length > 0 ? `delay line, ${shifted.length + 1} × ${bits}b` : `array, ${bits}b wide`;
    return [arrays.size === 1 ? what : plural(each(arrays.size), 'array'), ...parts].join(', ');
  }
  if (registers.length === 1 && arrays.size === 0) {
    const [r] = registers;
    const bits = widthOf(r, 'Q');
    const feedsItself = (outNets.get(r.id) || []).some(n => n.sinks.some(s => s.nodeId === r.id));
    if (feedsItself && members.length === 1 && bits > 1) return `shift register, ${bits}b`;
    const own = new Set(members.map(b => b.id));
    const counts = members.some(b => /^\$(add|sub)$/.test(b.type) && b.inputs.some(isConstPin) &&
      (inNets.get(b.id) || []).some(({ net }) => net.driver && net.driver.nodeId === r.id && own.has(b.id)));
    if (counts) return `counter, ${bits}b`;
    return [...parts, `${bits}b register`].join(', ');
  }
  if (registers.length > 0) parts.push(plural(each(registers.length), 'register'));
  if (arrays.size > 0) parts.push(plural(each(arrays.size), 'array'));
  return parts.length ? parts.join(', ') : plural(each(members.length), 'gate');
}

module.exports = { datapathStages, isDatapathCell };
