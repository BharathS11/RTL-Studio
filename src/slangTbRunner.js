'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const toolPaths = require('./toolPaths');
const { slangStdArgs } = require('./languageStandards');
const { getCompileArgs } = require('./toolArgs');

function parseTypeWidth(typeStr) {
  if (!typeStr || typeof typeStr !== 'string') return 1;
  const m = typeStr.match(/\[(\d+):(\d+)\]/);
  if (m) return Math.abs(parseInt(m[1], 10) - parseInt(m[2], 10)) + 1;
  return 1;
}

function makeSrc(file, line, col, projectRoot) {
  if (!file) return [];
  const absFile = path.isAbsolute(file) ? file : path.resolve(projectRoot, file);
  const l = line || 1;
  const c = col || 1;
  return [{ file: absFile, startLine: l, startCol: c, endLine: l, endCol: c }];
}

function isClockOrResetNet(name) {
  return /(^|[._])(clk|clock|rst|reset|arst|srst)([._0-9a-z]*)$/i.test(name || '');
}

/**
 * Walk a slang AST expression/statement subtree to find reads/writes to top-level
 * signals, interface instances, and calls to top-level tasks/functions.
 */
function walkAstRefs(node, ctx, mode) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAstRefs(item, ctx, mode);
    return;
  }

  if (node.kind === 'Assignment') {
    walkAstRefs(node.left, ctx, 'write');
    walkAstRefs(node.right, ctx, 'read');
    return;
  }

  if (node.kind === 'Call' && node.subroutine) {
    const addr = Number(String(node.subroutine).split(' ')[0]);
    if (ctx.subAddrs.has(addr)) {
      ctx.calls.add(ctx.subAddrs.get(addr));
    }
  }

  if (node.kind === 'HierarchicalValue' || node.kind === 'NamedValue') {
    const addr = Number(String(node.symbol || '').split(' ')[0]);
    if (ctx.topVarAddrs.has(addr)) {
      const name = ctx.topVarAddrs.get(addr);
      if (mode === 'write') ctx.sigWrites.add(name);
      else ctx.sigReads.add(name);
    } else if (ctx.ifaceVarAddrs.has(addr)) {
      const info = ctx.ifaceVarAddrs.get(addr);
      if (mode === 'write') ctx.ifaceWrites.add(info.iface);
      else ctx.ifaceReads.add(info.iface);
    }
  }

  for (const [k, v] of Object.entries(node)) {
    if (k === 'left' || k === 'right') continue;
    if (v && typeof v === 'object') walkAstRefs(v, ctx, mode);
  }
}

/**
 * Extract the primary signal name referenced by a port connection expression.
 */
function extractExprSignalNames(expr, topVarAddrs, out = new Set()) {
  if (!expr || typeof expr !== 'object') return out;
  if (Array.isArray(expr)) {
    for (const item of expr) extractExprSignalNames(item, topVarAddrs, out);
    return out;
  }
  if (expr.kind === 'NamedValue' || expr.kind === 'HierarchicalValue') {
    const addr = Number(String(expr.symbol || '').split(' ')[0]);
    if (topVarAddrs.has(addr)) {
      out.add(topVarAddrs.get(addr));
    } else if (expr.symbol) {
      const parts = String(expr.symbol).split(' ');
      if (parts.length > 1) out.add(parts.slice(1).join(' '));
    }
  }
  for (const v of Object.values(expr)) {
    if (v && typeof v === 'object') extractExprSignalNames(v, topVarAddrs, out);
  }
  return out;
}

/**
 * Determine whether a modport on an interface instance is predominantly an input
 * or an output from the perspective of the module using that modport.
 */
function getModportDirection(ifaceMember, modportName) {
  if (!ifaceMember || !ifaceMember.body || !ifaceMember.body.members) return 'input';
  const mp = ifaceMember.body.members.find(
    m => m.kind === 'Modport' && m.name === modportName
  );
  if (!mp || !mp.members) return 'input';
  let inCnt = 0;
  let outCnt = 0;
  for (const p of mp.members) {
    if (p.direction === 'Out') outCnt++;
    else if (p.direction === 'In') inCnt++;
  }
  return outCnt > inCnt ? 'output' : 'input';
}

/** Lift members of generate blocks to the module level, naming them by hierarchical path. */
function flattenGenerateMembers(members, prefix = '') {
  const out = [];
  for (const m of members || []) {
    if (m.kind === 'GenerateBlockArray') {
      for (const g of m.members || []) {
        if (g.kind !== 'GenerateBlock' || g.isUninstantiated) continue;
        const loopVar = (g.members || []).find(x => x.kind === 'Parameter' && x.isLocal);
        const index = loopVar ? loopVar.value : g.constructIndex;
        out.push(...flattenGenerateMembers(g.members, `${prefix}${m.name}[${index}].`));
      }
    } else if (m.kind === 'GenerateBlock') {
      if (!m.isUninstantiated) out.push(...flattenGenerateMembers(m.members, m.name ? `${prefix}${m.name}.` : prefix));
    } else {
      out.push(prefix && m.name ? { ...m, name: prefix + m.name } : m);
    }
  }
  return out;
}

/**
 * Build a viewer-compatible schematic graph from `slang --ast-json` output.
 * Supports non-synthesizable SystemVerilog testbenches, showing:
 *   - Instantiated DUT(s) / submodules (double-clickable to dive into RTL)
 *   - SystemVerilog interface instances (with modport directions)
 *   - Testbench behavioral blocks (clock generators, stimulus drivers, monitors, tasks)
 *   - Logical signal & bus connections between testbench blocks, interfaces, and DUTs
 */
function buildTestbenchGraph(ast, topName, projectRoot, projectFiles, stubOriginMap = null) {
  const members = (ast && ast.design && ast.design.members) || [];
  const topInst = members.find(m => m.name === topName) || members[0];
  if (!topInst || !topInst.body || !topInst.body.members) {
    throw new Error(`Module '${topName}' not found in slang AST.`);
  }

  const bodyMembers = flattenGenerateMembers(topInst.body.members);

  // 1. Index top-level signals, interfaces, module instances, and subroutines
  const topVars = new Map(); // name -> { addr, name, width, src }
  const topVarAddrs = new Map(); // addr -> name
  const ifaceMembers = new Map(); // name -> ast member
  const ifaceAddrs = new Map(); // addr -> name
  const ifaceVarAddrs = new Map(); // varAddr -> { iface, sig }
  const modInstances = [];
  const subAddrs = new Map(); // addr -> name
  const subroutines = [];
  const procBlocks = [];
  const contAssigns = [];

  for (const m of bodyMembers) {
    if (m.kind === 'Variable' || m.kind === 'Net') {
      const info = {
        addr: m.addr,
        name: m.name,
        width: parseTypeWidth(m.type),
        src: makeSrc(m.source_file, m.source_line, m.source_column, projectRoot)
      };
      topVars.set(m.name, info);
      topVarAddrs.set(m.addr, m.name);
    } else if (m.kind === 'Instance' && m.body && m.body.members) {
      const isIface = m.body.members.some(x => x.kind === 'Modport') || (!m.connections || m.connections.length === 0) && m.body.name.endsWith('_if');
      if (isIface) {
        ifaceMembers.set(m.name, m);
        ifaceAddrs.set(m.addr, m.name);
        for (const im of m.body.members) {
          if (im.kind === 'Variable' || im.kind === 'Net') {
            ifaceVarAddrs.set(im.addr, { iface: m.name, sig: im.name });
          }
        }
      } else {
        modInstances.push(m);
      }
    } else if (m.kind === 'Subroutine') {
      subAddrs.set(m.addr, m.name);
      subroutines.push(m);
    } else if (m.kind === 'ProceduralBlock') {
      procBlocks.push(m);
    } else if (m.kind === 'ContinuousAssign') {
      contAssigns.push(m);
    }
  }

  // 2. Collect all signals and interfaces connected to any instantiated module (DUT)
  const dutSignals = new Set();
  const dutIfaces = new Map(); // ifaceName -> { dirFromDut: 'input'|'output', modport, dutConnections: [] }

  const blocks = [];
  const topPorts = [];
  const nets = [];
  let netIdx = 0;

  // Map signalName -> { drivers: [{nodeId, portName, isTopPort}], sinks: [{nodeId, portName, isTopPort}] }
  const sigEndpoints = new Map();
  const ensureSig = (name) => {
    let e = sigEndpoints.get(name);
    if (!e) {
      e = { drivers: [], sinks: [] };
      sigEndpoints.set(name, e);
    }
    return e;
  };

  // 3. Build DUT / submodule blocks
  for (const inst of modInstances) {
    const blockId = `cell:${inst.name}`;
    const modType = inst.body.name || inst.name;
    const inputs = [];
    const outputs = [];
    const instSrc = makeSrc(inst.source_file, inst.source_line, inst.source_column, projectRoot);
    const vhdlOrigin = stubOriginMap && stubOriginMap.get(modType);
    const defSrcArr = vhdlOrigin
      ? [vhdlOrigin]
      : makeSrc(inst.body.source_file, inst.body.source_line, inst.body.source_column, projectRoot);

    for (const conn of inst.connections || []) {
      const port = conn.port;
      if (!port) continue;

      if (port.kind === 'InterfacePort') {
        const ifaceAddr = Number(String(conn.ifaceInstance || '').split(' ')[0]);
        const ifaceName = ifaceAddrs.get(ifaceAddr) || String(conn.ifaceInstance || '').split(' ').slice(1).join(' ');
        const mpName = port.modport || String(conn.modport || '').split(' ').slice(1).join(' ');
        const ifaceAst = ifaceMembers.get(ifaceName);
        const dir = getModportDirection(ifaceAst, mpName);

        const portObj = { name: port.name, direction: dir, width: 1, bits: [] };
        if (dir === 'output') outputs.push(portObj);
        else inputs.push(portObj);

        if (ifaceName) {
          let entry = dutIfaces.get(ifaceName);
          if (!entry) {
            entry = { dirFromDut: dir, modport: mpName, dutConns: [] };
            dutIfaces.set(ifaceName, entry);
          }
          entry.dutConns.push({ nodeId: blockId, portName: port.name, dir, modport: mpName });
        }
      } else {
        const dir = port.direction === 'Out' ? 'output' : 'input';
        const width = parseTypeWidth(port.type);
        const portObj = { name: port.name, direction: dir, width, bits: [] };
        if (dir === 'output') outputs.push(portObj);
        else inputs.push(portObj);

        const sigNames = extractExprSignalNames(conn.expr, topVarAddrs);
        for (const sName of sigNames) {
          dutSignals.add(sName);
          const ep = ensureSig(sName);
          if (dir === 'output') {
            ep.drivers.push({ nodeId: blockId, portName: port.name, isTopPort: false });
          } else {
            ep.sinks.push({ nodeId: blockId, portName: port.name, isTopPort: false });
          }
        }
      }
    }

    blocks.push({
      id: blockId,
      name: inst.name,
      displayName: inst.name,
      type: modType,
      isSubmodule: true,
      symbolKind: 'submodule',
      src: instSrc,
      defSrc: defSrcArr[0] || null,
      inputs,
      outputs
    });
  }

  // 4. Build Interface Bus blocks (sitting between TB blocks and DUT)
  const ifaceBlockMap = new Map(); // ifaceName -> block
  for (const [ifaceName, ifaceAst] of ifaceMembers.entries()) {
    const blockId = `cell:${ifaceName}`;
    const ifaceType = ifaceAst.body.name || 'interface';
    const instSrc = makeSrc(ifaceAst.source_file, ifaceAst.source_line, ifaceAst.source_column, projectRoot);
    const defSrcArr = makeSrc(ifaceAst.body.source_file, ifaceAst.body.source_line, ifaceAst.body.source_column, projectRoot);
    const dutInfo = dutIfaces.get(ifaceName);

    const blk = {
      id: blockId,
      name: ifaceName,
      displayName: ifaceName,
      type: `interface ${ifaceType}`,
      isSubmodule: false,
      symbolKind: 'interface',
      src: instSrc,
      defSrc: defSrcArr[0] || null,
      inputs: [],
      outputs: []
    };

    if (dutInfo) {
      for (const dc of dutInfo.dutConns) {
        const pinLabel = dc.modport ? `.${dc.modport}` : 'dut';
        if (dc.dir === 'input') {
          // Interface drives DUT
          if (!blk.outputs.some(p => p.name === pinLabel)) {
            blk.outputs.push({ name: pinLabel, direction: 'output', width: 1, bits: [] });
          }
          nets.push({
            id: `net:${netIdx++}`,
            name: `${ifaceName}${dc.modport ? '.' + dc.modport : ''}`,
            aliases: [ifaceName, dc.portName],
            width: 1,
            isClkRst: false,
            src: instSrc,
            driver: { nodeId: blockId, portName: pinLabel, isTopPort: false },
            sinks: [{ nodeId: dc.nodeId, portName: dc.portName, isTopPort: false, bitCount: 1 }]
          });
        } else {
          // DUT drives Interface
          if (!blk.inputs.some(p => p.name === pinLabel)) {
            blk.inputs.push({ name: pinLabel, direction: 'input', width: 1, bits: [] });
          }
          nets.push({
            id: `net:${netIdx++}`,
            name: `${ifaceName}${dc.modport ? '.' + dc.modport : ''}`,
            aliases: [ifaceName, dc.portName],
            width: 1,
            isClkRst: false,
            src: instSrc,
            driver: { nodeId: dc.nodeId, portName: dc.portName, isTopPort: false },
            sinks: [{ nodeId: blockId, portName: pinLabel, isTopPort: false, bitCount: 1 }]
          });
        }
      }
    }

    blocks.push(blk);
    ifaceBlockMap.set(ifaceName, blk);
  }

  // 5. Analyze ProceduralBlocks & Subroutines for logical TB -> DUT / Interface connections
  const analyzeBlock = (astNode) => {
    const ctx = {
      topVarAddrs,
      ifaceVarAddrs,
      subAddrs,
      sigWrites: new Set(),
      sigReads: new Set(),
      ifaceWrites: new Set(),
      ifaceReads: new Set(),
      calls: new Set()
    };
    walkAstRefs(astNode.body, ctx, 'read');
    return ctx;
  };

  // Merge simple clock generator pairs (initial clk = 0; always #T clk = ~clk;)
  const clkGenGroups = new Map(); // sigName -> { line, src }
  const otherProcs = [];

  for (const pb of procBlocks) {
    const refs = analyzeBlock(pb);
    const dutWrites = [...refs.sigWrites].filter(s => dutSignals.has(s));
    const dutReads = [...refs.sigReads].filter(s => dutSignals.has(s));
    const ifWrites = [...refs.ifaceWrites].filter(i => ifaceBlockMap.has(i));
    const ifReads = [...refs.ifaceReads].filter(i => ifaceBlockMap.has(i));

    const isSimpleClkGen =
      dutWrites.length === 1 &&
      ifWrites.length === 0 &&
      ifReads.length === 0 &&
      refs.calls.size === 0 &&
      (dutReads.length === 0 || (dutReads.length === 1 && dutReads[0] === dutWrites[0])) &&
      isClockOrResetNet(dutWrites[0]);

    if (isSimpleClkGen) {
      const clkSig = dutWrites[0];
      if (!clkGenGroups.has(clkSig)) {
        clkGenGroups.set(clkSig, {
          sig: clkSig,
          line: pb.source_line,
          src: makeSrc(pb.source_file, pb.source_line, pb.source_column, projectRoot)
        });
      }
      continue;
    }

    if (dutWrites.length || dutReads.length || ifWrites.length || ifReads.length || refs.calls.size) {
      otherProcs.push({ pb, refs, dutWrites, dutReads, ifWrites, ifReads });
    }
  }

  // Add Clock Generator blocks
  for (const [clkSig, info] of clkGenGroups.entries()) {
    const blockId = `cell:tb_clk_${clkSig}`;
    const vInfo = topVars.get(clkSig);
    blocks.push({
      id: blockId,
      name: `clk_gen_${clkSig}`,
      displayName: `clk_gen: ${clkSig}`,
      type: 'TB clock generator',
      isSubmodule: false,
      symbolKind: 'tb_block',
      src: info.src,
      defSrc: null,
      inputs: [],
      outputs: [{ name: clkSig, direction: 'output', width: vInfo ? vInfo.width : 1, bits: [] }]
    });
    ensureSig(clkSig).drivers.push({ nodeId: blockId, portName: clkSig, isTopPort: false });
  }

  // Add Helper Tasks / Subroutines that interact with DUT signals or interfaces
  const activeSubs = new Map(); // subName -> { blockId, block }
  for (const sub of subroutines) {
    const refs = analyzeBlock(sub);
    const dutWrites = [...refs.sigWrites].filter(s => dutSignals.has(s));
    const dutReads = [...refs.sigReads].filter(s => dutSignals.has(s));
    const ifWrites = [...refs.ifaceWrites].filter(i => ifaceBlockMap.has(i));
    const ifReads = [...refs.ifaceReads].filter(i => ifaceBlockMap.has(i));
    if (!dutWrites.length && !dutReads.length && !ifWrites.length && !ifReads.length) continue;

    const blockId = `cell:task_${sub.name}`;
    const subSrc = makeSrc(sub.source_file, sub.source_line, sub.source_column, projectRoot);
    const inputs = [];
    const outputs = [];

    for (const s of dutReads) {
      if (dutWrites.includes(s)) continue;
      inputs.push({ name: s, direction: 'input', width: topVars.get(s)?.width || 1, bits: [] });
      ensureSig(s).sinks.push({ nodeId: blockId, portName: s, isTopPort: false });
    }
    for (const s of dutWrites) {
      outputs.push({ name: s, direction: 'output', width: topVars.get(s)?.width || 1, bits: [] });
      ensureSig(s).drivers.push({ nodeId: blockId, portName: s, isTopPort: false });
    }

    const touchedIfaces = new Set([...ifWrites, ...ifReads]);
    for (const ifName of touchedIfaces) {
      const ifBlk = ifaceBlockMap.get(ifName);
      const dutInfo = dutIfaces.get(ifName);
      const drivesIface = !dutInfo || dutInfo.dirFromDut === 'input';
      if (drivesIface) {
        outputs.push({ name: ifName, direction: 'output', width: 1, bits: [] });
        const pinIn = sub.name;
        if (!ifBlk.inputs.some(p => p.name === pinIn)) {
          ifBlk.inputs.push({ name: pinIn, direction: 'input', width: 1, bits: [] });
        }
        nets.push({
          id: `net:${netIdx++}`,
          name: `${sub.name} → ${ifName}`,
          aliases: [ifName, sub.name],
          width: 1,
          isClkRst: false,
          src: subSrc,
          driver: { nodeId: blockId, portName: ifName, isTopPort: false },
          sinks: [{ nodeId: ifBlk.id, portName: pinIn, isTopPort: false, bitCount: 1 }]
        });
      } else {
        inputs.push({ name: ifName, direction: 'input', width: 1, bits: [] });
        const pinOut = sub.name;
        if (!ifBlk.outputs.some(p => p.name === pinOut)) {
          ifBlk.outputs.push({ name: pinOut, direction: 'output', width: 1, bits: [] });
        }
        nets.push({
          id: `net:${netIdx++}`,
          name: `${ifName} → ${sub.name}`,
          aliases: [ifName, sub.name],
          width: 1,
          isClkRst: false,
          src: subSrc,
          driver: { nodeId: ifBlk.id, portName: pinOut, isTopPort: false },
          sinks: [{ nodeId: blockId, portName: ifName, isTopPort: false, bitCount: 1 }]
        });
      }
    }

    const blk = {
      id: blockId,
      name: sub.name,
      displayName: `task ${sub.name}`,
      type: `TB task (L${sub.source_line || '?'})`,
      isSubmodule: false,
      symbolKind: 'tb_block',
      src: subSrc,
      defSrc: null,
      inputs,
      outputs
    };
    blocks.push(blk);
    activeSubs.set(sub.name, blk);
  }

  // Add main ProceduralBlocks (stimulus initial blocks, monitors/checkers)
  for (const item of otherProcs) {
    const { pb, refs, dutWrites, dutReads, ifWrites, ifReads } = item;
    const pKind = (pb.procedureKind || 'proc').toLowerCase();
    const lineNum = pb.source_line || '?';
    const isStimulus = pKind === 'initial' || dutWrites.length > 0 || ifWrites.length > 0;
    const roleLabel = isStimulus ? 'TB stimulus' : 'TB monitor / checker';
    const blockName = `${pKind}_L${lineNum}`;
    const displayName = `${pKind} @ L${lineNum}`;
    const blockId = `cell:tb_${blockName}`;
    const pbSrc = makeSrc(pb.source_file, pb.source_line, pb.source_column, projectRoot);

    const inputs = [];
    const outputs = [];

    for (const s of dutReads) {
      if (dutWrites.includes(s)) continue;
      inputs.push({ name: s, direction: 'input', width: topVars.get(s)?.width || 1, bits: [] });
      ensureSig(s).sinks.push({ nodeId: blockId, portName: s, isTopPort: false });
    }
    for (const s of dutWrites) {
      outputs.push({ name: s, direction: 'output', width: topVars.get(s)?.width || 1, bits: [] });
      ensureSig(s).drivers.push({ nodeId: blockId, portName: s, isTopPort: false });
    }

    // Interface connections
    const touchedIfaces = new Set([...ifWrites, ...ifReads]);
    for (const ifName of touchedIfaces) {
      const ifBlk = ifaceBlockMap.get(ifName);
      const dutInfo = dutIfaces.get(ifName);
      const drivesIface = (!dutInfo || dutInfo.dirFromDut === 'input') && ifWrites.includes(ifName);
      if (drivesIface) {
        outputs.push({ name: ifName, direction: 'output', width: 1, bits: [] });
        const pinIn = displayName;
        if (!ifBlk.inputs.some(p => p.name === pinIn)) {
          ifBlk.inputs.push({ name: pinIn, direction: 'input', width: 1, bits: [] });
        }
        nets.push({
          id: `net:${netIdx++}`,
          name: `${ifName} (driven by ${displayName})`,
          aliases: [ifName],
          width: 1,
          isClkRst: false,
          src: pbSrc,
          driver: { nodeId: blockId, portName: ifName, isTopPort: false },
          sinks: [{ nodeId: ifBlk.id, portName: pinIn, isTopPort: false, bitCount: 1 }]
        });
      } else if (ifReads.includes(ifName)) {
        inputs.push({ name: ifName, direction: 'input', width: 1, bits: [] });
        const pinOut = displayName;
        if (!ifBlk.outputs.some(p => p.name === pinOut)) {
          ifBlk.outputs.push({ name: pinOut, direction: 'output', width: 1, bits: [] });
        }
        nets.push({
          id: `net:${netIdx++}`,
          name: `${ifName} (monitored by ${displayName})`,
          aliases: [ifName],
          width: 1,
          isClkRst: false,
          src: pbSrc,
          driver: { nodeId: ifBlk.id, portName: pinOut, isTopPort: false },
          sinks: [{ nodeId: blockId, portName: ifName, isTopPort: false, bitCount: 1 }]
        });
      }
    }

    // Task call edges
    for (const calleeName of refs.calls) {
      const subBlk = activeSubs.get(calleeName);
      if (!subBlk) continue;
      const outPin = `call ${calleeName}()`;
      outputs.push({ name: outPin, direction: 'output', width: 1, bits: [] });
      if (!subBlk.inputs.some(p => p.name === 'call')) {
        subBlk.inputs.push({ name: 'call', direction: 'input', width: 1, bits: [] });
      }
      nets.push({
        id: `net:${netIdx++}`,
        name: `${calleeName}()`,
        aliases: [calleeName],
        width: 1,
        isClkRst: false,
        src: pbSrc,
        driver: { nodeId: blockId, portName: outPin, isTopPort: false },
        sinks: [{ nodeId: subBlk.id, portName: 'call', isTopPort: false, bitCount: 1 }]
      });
    }

    blocks.push({
      id: blockId,
      name: blockName,
      displayName,
      type: roleLabel,
      isSubmodule: false,
      symbolKind: 'tb_block',
      src: pbSrc,
      defSrc: null,
      inputs,
      outputs
    });
  }

  // 6. Wire up signal nets; add probe port flags for DUT signals without a TB sink/driver
  for (const [sigName, ep] of sigEndpoints.entries()) {
    const vInfo = topVars.get(sigName);
    const width = vInfo ? vInfo.width : 1;
    const src = vInfo ? vInfo.src : [];

    // DUT output with no TB consumer -> render as an observable output flag on the right
    if (ep.drivers.length > 0 && ep.sinks.length === 0) {
      const portId = `port:${sigName}`;
      topPorts.push({
        id: portId,
        name: sigName,
        direction: 'output',
        width,
        bits: [],
        src
      });
      ep.sinks.push({ nodeId: portId, portName: sigName, isTopPort: true });
    }

    // DUT input with no TB driver -> render as an input flag on the left
    if (ep.drivers.length === 0 && ep.sinks.length > 0) {
      const portId = `port:${sigName}`;
      topPorts.push({
        id: portId,
        name: sigName,
        direction: 'input',
        width,
        bits: [],
        src
      });
      ep.drivers.push({ nodeId: portId, portName: sigName, isTopPort: true });
    }

    for (const drv of ep.drivers) {
      const sinks = ep.sinks
        .filter(s => !(s.nodeId === drv.nodeId && s.portName === drv.portName))
        .map(s => ({ ...s, bitCount: width }));
      if (sinks.length === 0) continue;
      nets.push({
        id: `net:${netIdx++}`,
        name: sigName,
        aliases: [sigName],
        width,
        isClkRst: isClockOrResetNet(sigName),
        src,
        driver: drv,
        sinks
      });
    }
  }

  return {
    moduleName: topName,
    isTestbench: true,
    moduleSrc: makeSrc(topInst.source_file, topInst.source_line, topInst.source_column, projectRoot)[0] || {
      file: path.resolve(projectFiles[projectFiles.length - 1]),
      startLine: 1,
      startCol: 1,
      endLine: 1,
      endCol: 1
    },
    projectRoot,
    projectFiles,
    topPorts,
    blocks,
    nets
  };
}

/**
 * Locate the standalone `slang` binary: next to the configured yosys, in a
 * known OSS CAD Suite install, or on PATH. A bare `yosys` on PATH (e.g. a
 * Homebrew build) has no sibling slang, so sibling-only lookup spuriously fails.
 */
function resolveSlangBinary(yosysPath, configuredPath) {
  const candidates = toolPaths.toolCandidates('slang', configuredPath, yosysPath);
  for (const cand of candidates) {
    if (!path.isAbsolute(cand)) continue;
    if (fs.existsSync(cand)) return cand;
  }
  return toolPaths.findOnPath('slang') || null;
}

/**
 * Elaborate a non-synthesizable SystemVerilog testbench using standalone `slang --ast-json`.
 */
function elaborateTestbenchWithSlang({ yosysPath, targetFile, topModule, files, projectRoot, slangPath: configuredSlangPath, languageStandards, toolArgs, stubFile = null, stubOriginMap = null }) {
  return new Promise((resolve, reject) => {
    const slangPath = resolveSlangBinary(yosysPath, configuredSlangPath);
    if (!slangPath) {
      return reject(new Error('Standalone slang binary not found (set rtlStudio.slangPath, or check the path next to yosys)'));
    }

    const tmpAst = path.join(
      os.tmpdir(),
      `rtl_tb_ast_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.json`
    );

    const extraCompileArgs = getCompileArgs('slang', toolArgs);
    const slangInputFiles = stubFile ? [...files, stubFile] : files;
    const args = [
      ...slangStdArgs(files, languageStandards),
      '--timescale', '1ns/1ps',
      '--top', topModule,
      '--ast-json', tmpAst,
      '--ast-json-source-info',
      ...extraCompileArgs,
      ...slangInputFiles
    ];

    execFile(
      slangPath,
      args,
      {
        cwd: projectRoot,
        maxBuffer: 64 * 1024 * 1024,
        env: toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(yosysPath) })
      },
      (err, stdout, stderr) => {
        if (err && !fs.existsSync(tmpAst)) {
          const msg = (stderr || stdout || err.message || '').trim();
          return reject(new Error(`Slang AST elaboration failed for ${topModule}:\n${msg.slice(-1500)}`));
        }

        let ast;
        try {
          ast = JSON.parse(fs.readFileSync(tmpAst, 'utf8'));
        } catch (readErr) {
          return reject(new Error(`Failed to read Slang AST JSON: ${readErr.message}`));
        } finally {
          try { fs.unlinkSync(tmpAst); } catch (_) {}
        }

        try {
          const graph = buildTestbenchGraph(ast, topModule, projectRoot, files, stubOriginMap);
          resolve(graph);
        } catch (buildErr) {
          reject(buildErr);
        }
      }
    );
  });
}

module.exports = { elaborateTestbenchWithSlang, buildTestbenchGraph, resolveSlangBinary };
