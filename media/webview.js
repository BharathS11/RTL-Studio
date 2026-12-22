(function () {
  'use strict';

  const vscode = acquireVsCodeApi();

  const svg = document.getElementById('schematicSvg');
  const viewport = document.getElementById('viewport');
  const canvasWrap = document.getElementById('canvasWrap');
  const loadingOverlay = document.getElementById('loadingOverlay');
  const breadcrumbsEl = document.getElementById('breadcrumbs');
  const inspectorText = document.getElementById('inspectorText');
  const btnGoToDef = document.getElementById('btnGoToDef');
  const btnClkRst = document.getElementById('btnClkRst');
  const btnArch = document.getElementById('btnArch');
  const btnLogic = document.getElementById('btnLogic');
  const blackboxBar = document.getElementById('blackboxBar');
  const btnStats = document.getElementById('btnStats');
  const statsDrawer = document.getElementById('statsDrawer');
  const statsTitle = document.getElementById('statsTitle');
  const statsBody = document.getElementById('statsBody');
  const btnCloseStats = document.getElementById('btnCloseStats');
  const btnBack = document.getElementById('btnBack');
  const btnForward = document.getElementById('btnForward');
  const searchBox = document.getElementById('searchBox');

  const SVG_NS = 'http://www.w3.org/2000/svg';

  let currentGraph = null; // the graph on screen: detailGraph or its architecture overview
  let detailGraph = null;
  let archMode = false;
  // Show a module's own logic in the architecture overview; null picks what suits the module.
  let archLogic = null;
  let currentBreadcrumbs = [];
  let layoutState = null;
  let selectedKind = null;
  let selectedId = null;
  let hideClkRst = false;
  let canGoBack = false;
  let canGoForward = false;
  let statsDrawerOpen = false;
  let statsScope = 'module'; // 'module' | 'hierarchy'
  let gateStatsLoading = false;
  let gateStatsError = '';

  // Pan / zoom transform state
  let tx = 40;
  let ty = 40;
  let scale = 1;
  let isDragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOrigTx = 0;
  let dragOrigTy = 0;

  // Performance: rAF transform coalescing, zoom LOD, and viewport culling
  const LOD_LOW_SCALE = 0.30;
  const CULL_THRESHOLD = 120;
  let transformRaf = 0;
  let interactingTimer = 0;
  let renderItems = []; // [{ el, minX, minY, maxX, maxY }]

  const BLACKBOX_TEXT = {
    missing: 'source not found',
    vendor: 'FPGA primitive',
    stub: 'empty stub only',
    excluded: 'source did not compile'
  };

  const OP_GLYPHS = {
    '$eq': '==',
    '$ne': '!=',
    '$eqx': '===',
    '$nex': '!==',
    '$lt': '<',
    '$le': '<=',
    '$gt': '>',
    '$ge': '>=',
    '$add': '+',
    '$sub': '−',
    '$mul': '×',
    '$div': '÷',
    '$mod': '%',
    '$shl': '<<',
    '$shr': '>>',
    '$sshr': '>>>',
    '$shift': '<<>>',
    '$shiftx': '>>'
  };

  function el(tag, attrs, parent) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, String(v));
      }
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  function updateLod() {
    svg.classList.toggle('lod-low', scale < LOD_LOW_SCALE);
  }

  function updateViewportCulling() {
    if (renderItems.length < CULL_THRESHOLD) {
      for (let i = 0; i < renderItems.length; i++) {
        renderItems[i].el.classList.remove('culled');
      }
      return;
    }
    const rect = canvasWrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const margin = 240 / Math.max(0.05, scale);
    const viewMinX = -tx / scale - margin;
    const viewMinY = -ty / scale - margin;
    const viewMaxX = (rect.width - tx) / scale + margin;
    const viewMaxY = (rect.height - ty) / scale + margin;
    for (let i = 0; i < renderItems.length; i++) {
      const item = renderItems[i];
      const cls = item.el.classList;
      if (cls.contains('selected') || cls.contains('connected')) {
        cls.remove('culled');
        continue;
      }
      const visible =
        item.maxX >= viewMinX &&
        item.minX <= viewMaxX &&
        item.maxY >= viewMinY &&
        item.minY <= viewMaxY;
      cls.toggle('culled', !visible);
    }
  }

  function markInteracting() {
    svg.classList.add('interacting');
    if (interactingTimer) clearTimeout(interactingTimer);
    interactingTimer = setTimeout(() => {
      interactingTimer = 0;
      svg.classList.remove('interacting');
      updateViewportCulling();
    }, 140);
  }

  function applyTransform() {
    viewport.setAttribute('transform', `translate(${tx.toFixed(2)}, ${ty.toFixed(2)}) scale(${scale.toFixed(4)})`);
    updateLod();
  }

  function scheduleTransform({ interacting = false } = {}) {
    if (interacting) markInteracting();
    if (transformRaf) return;
    transformRaf = requestAnimationFrame(() => {
      transformRaf = 0;
      applyTransform();
      updateViewportCulling();
    });
  }

  function fitToView() {
    if (!layoutState) return;
    const rect = canvasWrap.getBoundingClientRect();
    const pad = 32;
    const availW = Math.max(100, rect.width - pad * 2);
    const availH = Math.max(100, rect.height - pad * 2);
    const contentW = Math.max(1, layoutState.width);
    const contentH = Math.max(1, layoutState.height);
    scale = Math.min(availW / contentW, availH / contentH, 1.3);
    scale = Math.max(0.06, scale);
    tx = (rect.width - contentW * scale) / 2;
    ty = (rect.height - contentH * scale) / 2;
    applyTransform();
    updateViewportCulling();
  }

  function focusBounds(bbox) {
    if (!bbox) return;
    const rect = canvasWrap.getBoundingClientRect();
    const pad = 80;
    const availW = Math.max(120, rect.width - pad * 2);
    const availH = Math.max(120, rect.height - pad * 2);
    const bw = Math.max(160, bbox.width);
    const bh = Math.max(110, bbox.height);
    scale = Math.min(Math.max(0.35, Math.min(availW / bw, availH / bh)), 1.5);
    const cx = bbox.x + bbox.width / 2;
    const cy = bbox.y + bbox.height / 2;
    tx = rect.width / 2 - cx * scale;
    ty = rect.height / 2 - cy * scale;
    applyTransform();
    updateViewportCulling();
  }

  /**
   * Compute pin coordinates for a block according to its electrical symbol geometry.
   */
  function computeBlockPins(b, r, pinPos) {
    const kind = b.symbolKind || (b.isSubmodule ? 'submodule' : 'generic');

    if (kind === 'vcc' || kind === 'gnd' || kind === 'const') {
      b.outputs.forEach((pin) => {
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + r.w - 2, y: r.y + r.h / 2, side: 'right' });
      });
      return;
    }

    if (kind === 'and' || kind === 'or' || kind === 'xor' || kind === 'xnor') {
      const nIn = Math.max(1, b.inputs.length);
      b.inputs.forEach((pin, idx) => {
        const py = r.y + ((idx + 1) / (nIn + 1)) * r.h;
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + (kind === 'xor' || kind === 'xnor' ? 2 : 5), y: py, side: 'left' });
      });
      b.outputs.forEach((pin, idx) => {
        const py = r.y + ((idx + 1) / (Math.max(1, b.outputs.length) + 1)) * r.h;
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + r.w - 2, y: py, side: 'right' });
      });
      return;
    }

    if (kind === 'not' || kind === 'buf') {
      b.inputs.forEach((pin, idx) => {
        const py = r.y + ((idx + 1) / (Math.max(1, b.inputs.length) + 1)) * r.h;
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + 4, y: py, side: 'left' });
      });
      b.outputs.forEach((pin) => {
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + r.w - 2, y: r.y + r.h / 2, side: 'right' });
      });
      return;
    }

    if (kind === 'mux') {
      const dataIns = b.inputs.filter(p => p.name !== 'S');
      const selIn = b.inputs.find(p => p.name === 'S');
      dataIns.forEach((pin, idx) => {
        const py = r.y + ((idx + 1) / (Math.max(1, dataIns.length) + 1)) * r.h;
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + 6, y: py, side: 'left' });
      });
      if (selIn) {
        pinPos.set(`${b.id}|${selIn.name}`, { x: r.x + r.w / 2, y: r.y + r.h - 4, side: 'bottom' });
      }
      b.outputs.forEach((pin) => {
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + r.w - 6, y: r.y + r.h / 2, side: 'right' });
      });
      return;
    }

    if (kind === 'dff') {
      const nIn = Math.max(1, b.inputs.length);
      b.inputs.forEach((pin, idx) => {
        const py = r.y + 12 + ((idx + 0.5) / nIn) * (r.h - 20);
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x, y: py, side: 'left' });
      });
      const nOut = Math.max(1, b.outputs.length);
      b.outputs.forEach((pin, idx) => {
        const py = r.y + 12 + ((idx + 0.5) / nOut) * (r.h - 20);
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + r.w, y: py, side: 'right' });
      });
      return;
    }

    if (kind === 'cmp' || kind === 'arith') {
      const nIn = Math.max(1, b.inputs.length);
      b.inputs.forEach((pin, idx) => {
        const py = r.y + ((idx + 1) / (nIn + 1)) * r.h;
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + 4, y: py, side: 'left' });
      });
      b.outputs.forEach((pin) => {
        pinPos.set(`${b.id}|${pin.name}`, { x: r.x + r.w - 4, y: r.y + r.h / 2, side: 'right' });
      });
      return;
    }

    // Submodule or generic multi-port block
    const HEADER_H = 34;
    const PIN_STEP = 16;
    b.inputs.forEach((pin, idx) => {
      pinPos.set(`${b.id}|${pin.name}`, {
        x: r.x,
        y: r.y + HEADER_H + idx * PIN_STEP + PIN_STEP / 2,
        side: 'left'
      });
    });
    b.outputs.forEach((pin, idx) => {
      pinPos.set(`${b.id}|${pin.name}`, {
        x: r.x + r.w,
        y: r.y + HEADER_H + idx * PIN_STEP + PIN_STEP / 2,
        side: 'right'
      });
    });
  }

  /**
   * Build layoutState from server-computed Graphviz `dot` rankdir=LR positions,
   * falling back to a simple JS left-to-right layout if `dot` wasn't available.
   */
  function buildLayoutState(graph) {
    const nodeRects = new Map();
    const pinPos = new Map();

    if (graph.layout && graph.layout.positions) {
      for (const [id, r] of Object.entries(graph.layout.positions)) {
        nodeRects.set(id, r);
      }
      for (const p of graph.topPorts) {
        const r = nodeRects.get(p.id);
        if (!r) continue;
        if (p.direction === 'output') {
          pinPos.set(`${p.id}|${p.name}`, { x: r.x, y: r.y + r.h / 2, side: 'left' });
        } else {
          pinPos.set(`${p.id}|${p.name}`, { x: r.x + r.w, y: r.y + r.h / 2, side: 'right' });
        }
      }
      for (const b of graph.blocks) {
        const r = nodeRects.get(b.id);
        if (r) computeBlockPins(b, r, pinPos);
      }
      return {
        width: graph.layout.width,
        height: graph.layout.height,
        nodeRects,
        pinPos,
        netBounds: new Map()
      };
    }

    // Fallback landscape grid if dot is unavailable
    const inPorts = graph.topPorts.filter(p => p.direction !== 'output');
    const outPorts = graph.topPorts.filter(p => p.direction === 'output');
    let y = 30;
    for (const p of inPorts) {
      const w = Math.max(96, p.name.length * 6.6 + 26);
      nodeRects.set(p.id, { x: 30, y, w, h: 22 });
      pinPos.set(`${p.id}|${p.name}`, { x: 30 + w, y: y + 11, side: 'right' });
      y += 32;
    }
    let bx = 260, by = 30, colMaxW = 0, maxH = y;
    const cols = Math.max(2, Math.ceil(Math.sqrt(graph.blocks.length * 1.6)));
    const perCol = Math.ceil(graph.blocks.length / cols);
    graph.blocks.forEach((b, i) => {
      if (i > 0 && i % perCol === 0) {
        bx += colMaxW + 140;
        by = 30;
        colMaxW = 0;
      }
      const w = b.isSubmodule ? 210 : 60;
      const h = b.isSubmodule ? 34 + Math.max(1, b.inputs.length, b.outputs.length) * 16 + 10 : 42;
      const r = { x: bx, y: by, w, h };
      nodeRects.set(b.id, r);
      computeBlockPins(b, r, pinPos);
      colMaxW = Math.max(colMaxW, w);
      by += h + 36;
      maxH = Math.max(maxH, by);
    });
    const outX = bx + colMaxW + 160;
    let oy = 30;
    for (const p of outPorts) {
      const w = Math.max(96, p.name.length * 6.6 + 26);
      nodeRects.set(p.id, { x: outX, y: oy, w, h: 22 });
      pinPos.set(`${p.id}|${p.name}`, { x: outX, y: oy + 11, side: 'left' });
      oy += 32;
    }
    return {
      width: outX + 220,
      height: Math.max(maxH, oy) + 40,
      nodeRects,
      pinPos,
      netBounds: new Map()
    };
  }

  /**
   * Render an electrical symbol or submodule card for block `b` inside group `g`.
   */
  function drawBlockShape(b, r, g) {
    const kind = b.symbolKind || (b.isSubmodule ? 'submodule' : 'generic');
    const w = r.w;
    const h = r.h;

    if (kind === 'vcc') {
      // Electrical VCC / Logic-1 Power Rail Symbol
      const midY = h / 2;
      el('path', { class: 'const-vcc-stroke', d: `M 14,10 L 14,${midY} L ${w - 2},${midY}` }, g);
      el('path', { class: 'const-vcc-stroke', d: 'M 7,10 L 21,10' }, g);
      el('path', { class: 'const-vcc-fill', d: 'M 14,3 L 9,10 L 19,10 Z' }, g);
      const t = el('text', { class: 'const-vcc-text', x: 14, y: h - 2, 'text-anchor': 'middle' }, g);
      t.textContent = b.displayName === 'VCC' ? 'VCC' : b.displayName;
      drawGatePinDots(b, r, g);
      return;
    }

    if (kind === 'gnd') {
      // Electrical GND / Logic-0 Ground Symbol
      const midY = h / 2;
      el('path', { class: 'const-gnd-stroke', d: `M 14,${midY} L ${w - 2},${midY}` }, g);
      el('path', { class: 'const-gnd-stroke', d: `M 14,${midY} L 14,20` }, g);
      el('path', { class: 'const-gnd-stroke', d: 'M 6,20 L 22,20 M 9,24 L 19,24 M 12,28 L 16,28' }, g);
      const t = el('text', { class: 'const-gnd-text', x: 14, y: 10, 'text-anchor': 'middle' }, g);
      t.textContent = b.displayName === 'GND' ? 'GND' : b.displayName;
      drawGatePinDots(b, r, g);
      return;
    }

    if (kind === 'const') {
      // Compact Constant Value Pill Block (e.g. 16'h0008, 3'd2, 1'bx)
      el('rect', { class: 'gate-shape const-shape', x: 2, y: 2, width: w - 6, height: h - 4, rx: 4, ry: 4 }, g);
      const t = el('text', { class: 'const-val-text', x: (w - 4) / 2, y: h / 2 + 3.5, 'text-anchor': 'middle' }, g);
      t.textContent = b.displayName;
      drawGatePinDots(b, r, g);
      return;
    }

    if (kind === 'and') {
      // Classic IEEE D-shaped AND gate
      const bodyW = w - 8;
      const rad = (h - 4) / 2;
      const flatW = Math.max(10, bodyW - rad);
      el('path', {
        class: 'gate-shape',
        d: `M 4,2 L ${4 + flatW},2 A ${rad},${rad} 0 0,1 ${4 + flatW},${h - 2} L 4,${h - 2} Z`
      }, g);
      const t = el('text', { class: 'gate-mini-label', x: 4 + flatW * 0.55, y: h / 2 + 3, 'text-anchor': 'middle' }, g);
      t.textContent = '&';
      drawGatePinDots(b, r, g);
      return;
    }

    if (kind === 'or' || kind === 'xor' || kind === 'xnor') {
      const xOff = (kind === 'xor' || kind === 'xnor') ? 7 : 3;
      const noseX = kind === 'xnor' ? w - 10 : w - 3;
      const midY = h / 2;
      if (kind === 'xor' || kind === 'xnor') {
        el('path', {
          class: 'gate-arc',
          d: `M 2,2 Q 12,${midY} 2,${h - 2}`
        }, g);
      }
      el('path', {
        class: 'gate-shape',
        d: `M ${xOff},2 Q ${xOff + 11},${midY} ${xOff},${h - 2} Q ${xOff + (noseX - xOff) * 0.62},${h - 2} ${noseX},${midY} Q ${xOff + (noseX - xOff) * 0.62},2 ${xOff},2 Z`
      }, g);
      if (kind === 'xnor') {
        el('circle', { class: 'gate-bubble', cx: noseX + 4, cy: midY, r: 4 }, g);
      }
      drawGatePinDots(b, r, g);
      return;
    }

    if (kind === 'not' || kind === 'buf') {
      const tipX = kind === 'not' ? w - 11 : w - 4;
      const midY = h / 2;
      el('path', {
        class: 'gate-shape',
        d: `M 4,3 L ${tipX},${midY} L 4,${h - 3} Z`
      }, g);
      if (kind === 'not') {
        el('circle', { class: 'gate-bubble', cx: tipX + 4.5, cy: midY, r: 4.5 }, g);
      }
      drawGatePinDots(b, r, g);
      return;
    }

    if (kind === 'mux') {
      // Classic IEEE trapezoid MUX
      el('path', {
        class: 'gate-shape mux-shape',
        d: `M 6,2 L ${w - 6},12 L ${w - 6},${h - 12} L 6,${h - 2} Z`
      }, g);
      const dataIns = b.inputs.filter(p => p.name !== 'S');
      dataIns.forEach((pin, idx) => {
        const py = ((idx + 1) / (Math.max(1, dataIns.length) + 1)) * h;
        const lbl = el('text', { class: 'gate-mini-label', x: 11, y: py + 3 }, g);
        lbl.textContent = pin.name === 'A' ? '0' : pin.name === 'B' ? '1' : pin.name;
      });
      const selIn = b.inputs.find(p => p.name === 'S');
      if (selIn) {
        const sl = el('text', { class: 'gate-mini-label', x: w / 2, y: h - 10, 'text-anchor': 'middle' }, g);
        sl.textContent = 'S';
      }
      drawGatePinDots(b, r, g);
      return;
    }

    if (kind === 'dff') {
      // Classic IEEE D Flip-Flop
      el('rect', { class: 'gate-shape dff-shape', x: 0, y: 0, width: w, height: h, rx: 3, ry: 3 }, g);
      const hdr = el('text', { class: 'gate-mini-label', x: w / 2, y: 11, 'text-anchor': 'middle' }, g);
      hdr.textContent = b.type.replace(/^\$/, '').toUpperCase();
      const nIn = Math.max(1, b.inputs.length);
      b.inputs.forEach((pin, idx) => {
        const py = 12 + ((idx + 0.5) / nIn) * (h - 20);
        if (pin.name === 'CLK' || pin.name === 'C') {
          el('path', { class: 'gate-clk-tri', d: `M 0,${py - 5} L 8,${py} L 0,${py + 5}` }, g);
        } else {
          const lbl = el('text', { class: 'gate-mini-label', x: 6, y: py + 3 }, g);
          lbl.textContent = pin.name;
        }
      });
      const nOut = Math.max(1, b.outputs.length);
      b.outputs.forEach((pin, idx) => {
        const py = 12 + ((idx + 0.5) / nOut) * (h - 20);
        const lbl = el('text', { class: 'gate-mini-label', x: w - 6, y: py + 3, 'text-anchor': 'end' }, g);
        lbl.textContent = pin.name;
      });
      drawGatePinDots(b, r, g);
      return;
    }

    if (kind === 'cmp' || kind === 'arith') {
      // Compact rounded ALU / comparator operator symbol
      el('rect', { class: 'gate-shape alu-shape', x: 4, y: 2, width: w - 8, height: h - 4, rx: 14, ry: 14 }, g);
      const op = el('text', { class: 'gate-op-text', x: w / 2, y: h / 2 + 4.5, 'text-anchor': 'middle' }, g);
      op.textContent = OP_GLYPHS[b.type] || b.type.replace(/^\$/, '');
      drawGatePinDots(b, r, g);
      return;
    }

    // Submodule or generic RTL block card
    if (b.instanceCount > 1) {
      el('rect', { class: 'block-body stack-shadow', x: 8, y: 8, width: w, height: h }, g);
      el('rect', { class: 'block-body stack-shadow', x: 4, y: 4, width: w, height: h }, g);
    }
    el('rect', { class: 'block-body', x: 0, y: 0, width: w, height: h }, g);
    el('rect', { class: 'block-header', x: 0, y: 0, width: w, height: 32 }, g);

    const title = el('text', { class: 'block-title', x: 9, y: 14 }, g);
    title.textContent = b.displayName;
    const sub = el('text', { class: 'block-subtitle', x: 9, y: 26 }, g);
    sub.textContent = b.isSubmodule || b.symbolKind === 'logic_cluster' ? b.type : `cell ${b.type}`;

    b.inputs.forEach((pin, idx) => {
      const py = 34 + idx * 16 + 8;
      el('circle', { class: 'pin-dot in', cx: 0, cy: py, r: 3.2 }, g);
      const pt = el('text', { class: 'pin-label', x: 7, y: py + 3 }, g);
      pt.textContent = pin.width > 1 ? `${pin.name}[${pin.width}]` : (pin.label || pin.name);
    });

    b.outputs.forEach((pin, idx) => {
      const py = 34 + idx * 16 + 8;
      el('circle', { class: 'pin-dot out', cx: w, cy: py, r: 3.2 }, g);
      const pt = el('text', { class: 'pin-label', x: w - 7, y: py + 3, 'text-anchor': 'end' }, g);
      pt.textContent = pin.width > 1 ? `${pin.name}[${pin.width}]` : (pin.label || pin.name);
    });
  }

  function drawGatePinDots(b, r, g) {
    for (const pin of b.inputs) {
      const pos = layoutState.pinPos.get(`${b.id}|${pin.name}`);
      if (pos) el('circle', { class: 'pin-dot in', cx: pos.x - r.x, cy: pos.y - r.y, r: 2.6 }, g);
    }
    for (const pin of b.outputs) {
      const pos = layoutState.pinPos.get(`${b.id}|${pin.name}`);
      if (pos) el('circle', { class: 'pin-dot out', cx: pos.x - r.x, cy: pos.y - r.y, r: 2.6 }, g);
    }
  }

  /**
   * Orthogonal Manhattan wire router respecting pin side (left/right/bottom).
   */
  function routeWire(srcPos, dstPos, channelSlot, totalSlots) {
    const x1 = srcPos.x, y1 = srcPos.y;
    const x2 = dstPos.x, y2 = dstPos.y;
    const stub = 16;
    const spread = Math.min(90, Math.max(20, totalSlots > 1 ? 70 : 0));
    const frac = totalSlots > 1 ? (channelSlot / (totalSlots - 1) - 0.5) : 0;

    if (dstPos.side === 'bottom') {
      const midX = x1 + stub + Math.abs(frac) * 28;
      const dropY = Math.max(y1, y2) + 18 + (channelSlot % 5) * 6;
      return {
        d: `M ${x1} ${y1} L ${midX} ${y1} L ${midX} ${dropY} L ${x2} ${dropY} L ${x2} ${y2}`,
        pts: [[x1, y1], [midX, y1], [midX, dropY], [x2, dropY], [x2, y2]],
        midX: (midX + x2) / 2,
        midY: dropY
      };
    }

    if (x2 >= x1 + stub * 2) {
      const midX = (x1 + x2) / 2 + frac * spread;
      return {
        d: `M ${x1} ${y1} L ${midX} ${y1} L ${midX} ${y2} L ${x2} ${y2}`,
        pts: [[x1, y1], [midX, y1], [midX, y2], [x2, y2]],
        midX,
        midY: (y1 + y2) / 2
      };
    } else {
      const outX = x1 + stub + (channelSlot % 6) * 7;
      const inX = x2 - stub - (channelSlot % 6) * 7;
      const detourY = Math.min(y1, y2) - 22 - (channelSlot % 8) * 8;
      return {
        d: `M ${x1} ${y1} L ${outX} ${y1} L ${outX} ${detourY} L ${inX} ${detourY} L ${inX} ${y2} L ${x2} ${y2}`,
        pts: [[x1, y1], [outX, y1], [outX, detourY], [inX, detourY], [inX, y2], [x2, y2]],
        midX: (outX + inX) / 2,
        midY: detourY
      };
    }
  }

  /** Wires of a full schematic, keyed by net id. Moves blocks apart where wires need room. */
  function routeSchematic(graph) {
    const pin = (p) => {
      const pos = layoutState.pinPos.get(`${p.nodeId}|${p.portName}`);
      return pos && layoutState.nodeRects.has(p.nodeId) ? { node: p.nodeId, ...pos } : null;
    };
    const nets = [];
    for (const net of graph.nets) {
      const from = net.driver && pin(net.driver);
      const sinks = net.sinks.map(pin).filter(Boolean);
      if (from && sinks.length) nets.push({ id: net.id, from, sinks });
    }
    let widest = 0;
    const { wires, shifts } = ArchRouter.routeColumns(layoutState.nodeRects, nets);
    const { nodeRects, pinPos } = layoutState;
    for (const [id, r] of nodeRects) nodeRects.set(id, { ...r, x: r.x + shifts.get(id) });
    for (const p of graph.topPorts) {
      const key = `${p.id}|${p.name}`;
      if (pinPos.has(key)) pinPos.set(key, { ...pinPos.get(key), x: pinPos.get(key).x + shifts.get(p.id) });
    }
    for (const b of graph.blocks) if (nodeRects.has(b.id)) computeBlockPins(b, nodeRects.get(b.id), pinPos);
    for (const dx of new Set(shifts.values())) widest = Math.max(widest, dx);
    layoutState.width += widest;
    return wires;
  }

  /** Corner points for every connection of an architecture overview, keyed `netId|sinkIndex`. */
  function routeArchitecture(graph, rects) {
    const wires = [];
    const portH = id => (graph.topPorts.some(p => p.id === id) ? layoutState.nodeRects.get(id).h : 0);
    for (const net of graph.nets) {
      if (!net.driver) continue;
      const from = layoutState.pinPos.get(`${net.driver.nodeId}|${net.driver.portName}`);
      if (!from) continue;
      net.sinks.forEach((sink, i) => {
        const to = layoutState.pinPos.get(`${sink.nodeId}|${sink.portName}`);
        if (to && from.side !== 'bottom' && to.side !== 'bottom') {
          wires.push({
            key: `${net.id}|${i}`,
            // Only the same signals drawn in the same style may share a line.
            net: `${net.driver.nodeId}|${[...(net.aliases || [net.name])].sort().join()}|${Boolean(net.isIndirect)}`,
            from: { ...from, portH: portH(net.driver.nodeId) },
            to: { ...to, portH: portH(sink.nodeId) }
          });
        }
      });
    }
    ArchRouter.fanOut(wires);
    return ArchRouter.routeAll(rects, wires);
  }

  function renderBreadcrumbs(crumbs) {
    breadcrumbsEl.innerHTML = '';
    crumbs.forEach((name, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '›';
        breadcrumbsEl.appendChild(sep);
      }
      const span = document.createElement('span');
      span.className = 'crumb' + (idx === crumbs.length - 1 ? ' active' : '');
      span.textContent = name;
      if (idx < crumbs.length - 1) {
        span.addEventListener('click', () => {
          vscode.postMessage({ type: 'navigateBreadcrumb', index: idx });
        });
      }
      breadcrumbsEl.appendChild(span);
    });
  }

  function updateInspector(kind, id) {
    btnGoToDef.classList.add('hidden');
    inspectorText.title = '';
    if (!currentGraph || !kind || !id) {
      const modeTag = currentGraph && currentGraph.isTestbench ? ' [Testbench / Behavioral View]' : '';
      inspectorText.textContent = `${currentGraph ? currentGraph.moduleName + modeTag : ''} — Click any block, gate, port, or net to focus its source code. Double-click a submodule/DUT to dive in.`;
      return;
    }

    if (kind === 'block') {
      const b = currentGraph.blocks.find(x => x.id === id);
      if (!b) return;
      const loc = (b.src && b.src[0]) ? `${b.src[0].file.split('/').pop()}:${b.src[0].startLine}` : 'no src';
      const boxNote = b.isBlackbox
        ? ` — BLACK BOX (${BLACKBOX_TEXT[b.blackboxReason] || 'no source'}${b.blackboxReason === 'missing' ? '; pin directions inferred' : ''})`
        : '';
      inspectorText.textContent = `Block: ${b.displayName} (${b.type})${boxNote} — ${b.inputs.length} in / ${b.outputs.length} out — ${loc}`;
      if (b.isSubmodule && b.defSrc) {
        btnGoToDef.classList.remove('hidden');
        btnGoToDef.onclick = () => vscode.postMessage({ type: 'openBlockDefinition', id: b.id });
      }
    } else if (kind === 'net') {
      const n = currentGraph.nets.find(x => x.id === id);
      if (!n) return;
      const loc = (n.src && n.src[0]) ? `${n.src[0].file.split('/').pop()}:${n.src[0].startLine}` : '';
      if (n.isBundle) {
        const list = sigs => sigs.map(x => (x.width > 1 ? `${x.name}[${x.width}]` : x.name)).join(', ');
        inspectorText.textContent = `Connection${n.isIndirect ? ' through logic' : ''}: ${list(n.signals)}${n.returns.length ? ` — returning: ${list(n.returns)}` : ''}`;
        inspectorText.title = inspectorText.textContent;
        return;
      }
      const drv = n.driver ? `${n.driver.nodeId.replace(/^(cell|port):/, '')}.${n.driver.portName}` : '?';
      inspectorText.textContent = `Net: ${n.name} [${n.width}b] — driver: ${drv} → ${n.sinks.length} sink(s)${loc ? ' — ' + loc : ''}`;
    } else if (kind === 'port') {
      const p = currentGraph.topPorts.find(x => x.id === id);
      if (!p) return;
      const loc = (p.src && p.src[0]) ? `${p.src[0].file.split('/').pop()}:${p.src[0].startLine}` : '';
      inspectorText.textContent = p.members
        ? `Ports: ${p.members.join(', ')}`
        : `Port (${p.direction}): ${p.name} [${p.width}b]${loc ? ' — ' + loc : ''}`;
    }
  }

  function clearSelection() {
    selectedKind = null;
    selectedId = null;
    viewport.querySelectorAll('.selected, .connected, .dimmed, .pulse').forEach(node => {
      node.classList.remove('selected', 'connected', 'dimmed', 'pulse');
    });
    // Nets revealed by a selection (search / cross-probe) must be hidden again when
    // the clk/rst filter is active.
    applyClkRstFilter();
    updateInspector(null, null);
  }

  function selectElement(kind, id, { notifyExtension = true, panTo = false, pulse = false } = {}) {
    clearSelection();

    // Ignore unknown kinds/ids (e.g. a stale cross-probe request) instead of
    // dimming the whole diagram with nothing selected.
    const kindClass = kind === 'block' ? 'block-group' : kind === 'port' ? 'port-group' : kind === 'net' ? 'net-group' : null;
    if (!kindClass || !id) return;
    const targetEl = viewport.querySelector(`.${kindClass}[data-id="${CSS.escape(id)}"]`);
    if (!targetEl) return;

    selectedKind = kind;
    selectedId = id;

    viewport.querySelectorAll('.block-group, .port-group, .net-group').forEach(n => n.classList.add('dimmed'));

    let targetBox = null;

    if (kind === 'block' || kind === 'port') {
      targetEl.classList.remove('dimmed');
      targetEl.classList.add('selected');
      if (pulse) targetEl.classList.add('pulse');
      if (currentGraph) {
        for (const n of currentGraph.nets) {
          const isConnected =
            (n.driver && n.driver.nodeId === id) ||
            n.sinks.some(s => s.nodeId === id);
          if (isConnected) {
            const netEl = viewport.querySelector(`.net-group[data-id="${CSS.escape(n.id)}"]`);
            if (netEl) {
              netEl.classList.remove('dimmed', 'hidden');
              netEl.classList.add('connected');
            }
            const peerIds = new Set();
            if (n.driver) peerIds.add(n.driver.nodeId);
            n.sinks.forEach(s => peerIds.add(s.nodeId));
            for (const pid of peerIds) {
              const pEl = viewport.querySelector(`[data-id="${CSS.escape(pid)}"]`);
              if (pEl) pEl.classList.remove('dimmed');
            }
          }
        }
      }
      const r = layoutState && layoutState.nodeRects.get(id);
      if (r) targetBox = { x: r.x, y: r.y, width: r.w, height: r.h };
    } else {
      targetEl.classList.remove('dimmed', 'hidden');
      targetEl.classList.add('selected');
      if (pulse) targetEl.classList.add('pulse');
      if (targetEl.parentNode) targetEl.parentNode.appendChild(targetEl);
      const net = currentGraph && currentGraph.nets.find(n => n.id === id);
      if (net) {
        const peerIds = new Set();
        if (net.driver) peerIds.add(net.driver.nodeId);
        net.sinks.forEach(s => peerIds.add(s.nodeId));
        for (const pid of peerIds) {
          const pEl = viewport.querySelector(`[data-id="${CSS.escape(pid)}"]`);
          if (pEl) pEl.classList.remove('dimmed');
        }
      }
      targetBox = layoutState && layoutState.netBounds.get(id);
    }

    // Labels have their own layer; dim those whose wire is dimmed.
    viewport.querySelectorAll('#labelsLayer .net-label').forEach(label => {
      const wire = viewport.querySelector(`.net-group[data-id="${CSS.escape(label.dataset.net)}"]`);
      label.classList.toggle('dimmed', Boolean(wire && wire.classList.contains('dimmed')));
    });

    updateInspector(kind, id);
    if (panTo && targetBox) {
      focusBounds(targetBox);
    }

    if (notifyExtension) {
      if (kind === 'block') vscode.postMessage({ type: 'selectBlock', id });
      else if (kind === 'net') vscode.postMessage({ type: 'selectNet', id });
      else if (kind === 'port') vscode.postMessage({ type: 'selectPort', id });
    }
  }

  function applyClkRstFilter() {
    if (!currentGraph) return;
    viewport.querySelectorAll('.net-group.clkrst-net').forEach(node => {
      if (hideClkRst && !node.classList.contains('selected')) {
        node.classList.add('hidden');
      } else {
        node.classList.remove('hidden');
      }
    });
    btnClkRst.classList.toggle('active-toggle', hideClkRst);
    btnClkRst.textContent = hideClkRst ? 'Show clk/rst' : 'Hide clk/rst';
  }

  /** A module that computes something itself is not explained by its submodules alone. */
  function showsLogic() {
    const { architecture, architectureWithLogic } = detailGraph;
    if (!architecture || !architectureWithLogic) return Boolean(architectureWithLogic);
    return archLogic === null ? Boolean(architectureWithLogic.isDatapath) : archLogic;
  }

  /** Switch between the full schematic and the architecture overview of the same module. */
  function showGraph() {
    const overview = archMode && (showsLogic() ? detailGraph.architectureWithLogic : detailGraph.architecture);
    renderGraph(overview ? { ...overview, stats: detailGraph.stats, gateStats: detailGraph.gateStats } : detailGraph, currentBreadcrumbs);
  }

  function updateArchButton() {
    if (!btnArch) return;
    const available = Boolean(detailGraph && (detailGraph.architecture || detailGraph.architectureWithLogic));
    btnArch.disabled = !available;
    btnArch.classList.toggle('active-toggle', archMode && available);
    if (btnLogic) {
      btnLogic.classList.toggle('hidden', !(archMode && available && detailGraph.architecture));
      btnLogic.classList.toggle('active-toggle', available && showsLogic());
      btnLogic.textContent = available && showsLogic() ? 'Hide logic' : 'Show logic';
    }
  }

  /** List the black boxes of this module; clicking a name cycles through its instances. */
  function renderBlackboxBar() {
    if (!blackboxBar) return;
    const byType = new Map();
    for (const b of currentGraph.blocks) {
      if (!b.isBlackbox) continue;
      if (!byType.has(b.type)) byType.set(b.type, { reason: b.blackboxReason, ids: [], count: 0 });
      const entry = byType.get(b.type);
      entry.ids.push(b.id);
      entry.count += b.instanceCount || 1;
    }
    blackboxBar.innerHTML = '';
    blackboxBar.classList.toggle('hidden', byType.size === 0);
    if (byType.size === 0) return;
    const label = document.createElement('span');
    label.textContent = 'Black boxes:';
    blackboxBar.appendChild(label);
    for (const [type, entry] of byType) {
      let next = 0;
      const chip = document.createElement('button');
      chip.className = 'blackbox-chip';
      chip.textContent = entry.count > 1 ? `${type} ×${entry.count}` : type;
      chip.title = BLACKBOX_TEXT[entry.reason] || 'no source';
      chip.addEventListener('click', () => {
        selectElement('block', entry.ids[next], { notifyExtension: false, panTo: true, pulse: true });
        next = (next + 1) % entry.ids.length;
      });
      blackboxBar.appendChild(chip);
    }
  }

  function renderGraph(graph, breadcrumbs) {
    currentGraph = graph;
    selectedKind = null;
    selectedId = null;
    renderItems = [];
    renderBreadcrumbs(breadcrumbs || [graph.moduleName]);
    viewport.innerHTML = '';

    layoutState = buildLayoutState(graph);

    const netsLayer = el('g', { id: 'netsLayer' }, viewport);
    const labelsLayer = el('g', { id: 'labelsLayer' }, viewport);
    const nodesLayer = el('g', { id: 'nodesLayer' }, viewport);

    // 1. Render Nets
    const totalNets = graph.nets.length;
    const wiring = graph.isArchitecture ? null : routeSchematic(graph);
    const stacks = new Set(graph.blocks.filter(b => b.instanceCount > 1).map(b => b.id));
    // A stack of repeated instances is drawn 8px larger than its front card.
    const rects = [...layoutState.nodeRects].map(([id, r]) => (stacks.has(id) ? { ...r, w: r.w + 8, h: r.h + 8 } : r));
    const routes = graph.isArchitecture ? routeArchitecture(graph, rects) : null;
    const labels = [];
    const drawn = [];
    graph.nets.forEach((net, netIndex) => {
      if (!net.driver) return;
      const srcPos = layoutState.pinPos.get(`${net.driver.nodeId}|${net.driver.portName}`);
      if (!srcPos) return;

      const g = el('g', {
        class: 'net-group' + (net.isClkRst ? ' clkrst-net' : ''),
        'data-id': net.id
      }, netsLayer);
      el('title', {}, g).textContent = `${net.name} [${net.width}b]`;

      let minX = srcPos.x, maxX = srcPos.x, minY = srcPos.y, maxY = srcPos.y;
      let badgeRoute = null;
      const wireCls = 'net-wire' + (net.width > 1 ? ' bus' : '') + (net.isIndirect ? ' indirect' : net.isBundle && net.width > 1 ? ' bundle' : '') + (net.isClkRst ? ' clkrst' : '');
      const include = (pts) => {
        for (const [x, y] of pts) {
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
        }
      };

      const wire = wiring && wiring.get(net.id);
      if (wire) {
        // A single path, so that a highlight glows as one line.
        const d = wire.segments.map(pts => ArchRouter.pathOf(pts)).join(' ');
        el('path', { class: 'net-hit', d }, g);
        el('path', { class: wireCls, d }, g);
        for (const [cx, cy] of wire.dots) el('circle', { class: 'net-junction', cx, cy, r: 2.6 }, g);
        wire.segments.forEach(include);
        const length = ([a, b]) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
        badgeRoute = { runs: wire.segments.slice().sort((p, q) => Number(q[0][1] === q[1][1]) - Number(p[0][1] === p[1][1]) || length(q) - length(p)) };
      }

      if (!wiring) net.sinks.forEach((sink, sIdx) => {
        const dstPos = layoutState.pinPos.get(`${sink.nodeId}|${sink.portName}`);
        if (!dstPos) return;
        const pts = routes && routes.get(`${net.id}|${sIdx}`);
        const route = pts
          ? { d: ArchRouter.pathOf(pts), pts }
          : routeWire(srcPos, dstPos, (netIndex + sIdx) % 16, Math.min(16, totalNets));

        include(route.pts);
        el('path', { class: 'net-hit', d: route.d }, g);
        const shared = pts && net.isClkRst ? drawn.filter(d => d.trunk === net.name).map(d => d.pts) : [];
        const branch = shared.length ? ArchRouter.branchOf(pts, shared) : pts;
        // Branches of one clock draw their common part once; the full line of a branch
        // only appears when it is highlighted.
        el('path', { class: wireCls + (branch !== pts ? ' whole' : ''), d: route.d }, g);
        if (branch !== pts) el('path', { class: `${wireCls} branch`, d: ArchRouter.pathOf(branch) }, g);

        if (!badgeRoute) badgeRoute = route;
        drawn.push({ id: net.id, pts: route.pts, trunk: net.isClkRst ? net.name : null });
      });

      layoutState.netBounds.set(net.id, {
        x: minX,
        y: minY,
        width: Math.max(40, maxX - minX),
        height: Math.max(40, maxY - minY)
      });
      if (badgeRoute && (net.width > 1 || net.isBundle) && !net.isClkRst) labels.push({ net, g, runs: badgeRoute.runs || [badgeRoute.pts] });
      renderItems.push({ el: g, minX, minY, maxX, maxY });

      g.addEventListener('click', (e) => {
        e.stopPropagation();
        selectElement('net', net.id, { notifyExtension: true, panTo: false });
      });
    });

    // Labels go where they cover neither a block nor another label. Direct connections
    // pick first; a label without a free spot is left out (hover or click shows the name).
    const placed = [];
    labels.sort((a, b) => Number(Boolean(a.net.isIndirect)) - Number(Boolean(b.net.isIndirect)));
    for (const { net, g, runs } of labels) {
      const label = net.isIndirect ? net.name : net.isBundle ? `${net.name} · ${net.width}b` : `[${net.width}]`;
      const others = graph.isArchitecture ? drawn.filter(d => d.id !== net.id).map(d => d.pts) : [];
      let box = null;
      for (const pts of runs) {
        box = ArchRouter.placeLabel(pts, label.length * 5.6 + 6, 14, rects, placed, others);
        if (box) break;
      }
      if (!box) continue;
      if (!net.isIndirect) placed.push(box);
      // Labels sit above all wires, except those that only show up with their own wire.
      const lg = el('g', { class: 'net-label', 'data-net': net.id }, net.isIndirect ? g : labelsLayer);
      if (!net.isIndirect) {
        lg.addEventListener('click', (e) => {
          e.stopPropagation();
          selectElement('net', net.id, { notifyExtension: true, panTo: false });
        });
      }
      el('rect', { class: 'net-badge-bg', x: box.x, y: box.y, width: box.w, height: box.h }, lg);
      el('text', { class: 'net-badge-text', x: box.x + box.w / 2, y: box.y + 10, 'text-anchor': 'middle' }, lg).textContent = label;
      if (net.isIndirect) g.classList.add('indirect-net');
    }
    // 2. Render Yosys-style Port Flags (inputs on left, outputs on right)
    for (const p of graph.topPorts) {
      const r = layoutState.nodeRects.get(p.id);
      if (!r) continue;
      const g = el('g', {
        class: `port-group ${p.direction}`,
        'data-id': p.id,
        transform: `translate(${r.x}, ${r.y})`
      }, nodesLayer);
      el('title', {}, g).textContent = `${p.direction} ${p.name} [${p.width}b]`;

      const w = r.w, h = r.h, tip = 9;
      const d = p.direction === 'output'
        ? `M 0,${h / 2} L ${tip},0 L ${w},0 L ${w},${h} L ${tip},${h} Z`
        : `M 0,0 L ${w - tip},0 L ${w},${h / 2} L ${w - tip},${h} L 0,${h} Z`;
      el('path', { class: 'port-flag', d }, g);

      const label = p.width > 1 ? `${p.name}[${p.width}]` : p.name;
      const textX = p.direction === 'output' ? (w + tip) / 2 : (w - tip) / 2;
      const t = el('text', { class: 'port-text', x: textX, y: h / 2 + 3.5, 'text-anchor': 'middle' }, g);
      t.textContent = label;
      renderItems.push({ el: g, minX: r.x, minY: r.y, maxX: r.x + r.w, maxY: r.y + r.h });

      g.addEventListener('click', (e) => {
        e.stopPropagation();
        selectElement('port', p.id, { notifyExtension: true, panTo: false });
      });
    }

    // 3. Render Blocks & Electrical Gate Symbols
    for (const b of graph.blocks) {
      const r = layoutState.nodeRects.get(b.id);
      if (!r) continue;
      const extraCls = b.symbolKind === 'interface'
        ? ' iface-block'
        : b.symbolKind === 'tb_block'
          ? ' tb-block'
          : b.symbolKind === 'logic_cluster'
            ? ' logic-cluster' + (b.instanceCount > 1 ? ' stacked' : '')
            : (b.isSubmodule ? ' submodule' : ' primitive') + (b.isBlackbox ? ' blackbox' : '') + (b.instanceCount > 1 ? ' stacked' : '');
      const g = el('g', {
        class: 'block-group' + extraCls,
        'data-id': b.id,
        transform: `translate(${r.x}, ${r.y})`
      }, nodesLayer);
      el('title', {}, g).textContent = `${b.displayName} : ${b.type}` + (b.isBlackbox
        ? ` (black box: ${BLACKBOX_TEXT[b.blackboxReason] || 'no source'})`
        : b.isSubmodule ? ' (double-click to open)' : '');

      drawBlockShape(b, r, g);
      renderItems.push({ el: g, minX: r.x, minY: r.y, maxX: r.x + r.w, maxY: r.y + r.h });

      g.addEventListener('click', (e) => {
        e.stopPropagation();
        selectElement('block', b.id, { notifyExtension: true, panTo: false });
      });

      if (b.isSubmodule) {
        g.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          vscode.postMessage({ type: 'diveSubmodule', id: b.id });
        });
      }
    }

    applyClkRstFilter();
    updateArchButton();
    renderBlackboxBar();
    loadingOverlay.classList.add('hidden');
    updateInspector(null, null);
    gateStatsLoading = false;
    gateStatsError = '';
    updateStatsUI();
    requestAnimationFrame(fitToView);
  }

  function formatStatSource(src) {
    if (src === 'yosys+ghdl') return 'Yosys + GHDL (RTL)';
    if (src === 'yosys') return 'Yosys (RTL)';
    if (src === 'yosys+ghdl-gate') return 'Yosys + GHDL (Gate-Level)';
    if (src === 'yosys-gate') return 'Yosys (Gate-Level)';
    if (src === 'vhdl-structural') return 'VHDL Structural';
    if (src === 'slang-ast') return 'Slang AST (Structural)';
    return src || 'RTL';
  }

  function updateStatsButton() {
    if (!btnStats) return;
    const st = currentGraph && currentGraph.stats;
    if (!st || !st.module) {
      btnStats.textContent = 'Stats';
      btnStats.classList.toggle('active-toggle', statsDrawerOpen);
      return;
    }
    const active = (statsScope === 'hierarchy' && st.hierarchy) ? st.hierarchy : st.module;
    const parts = [`${active.totalCells} cells`];
    if (active.flipFlops > 0) parts.push(`${active.flipFlops} FFs`);
    else if (active.submodules > 0) parts.push(`${active.submodules} sub`);
    btnStats.textContent = `Stats: ${parts.join(' · ')}`;
    btnStats.classList.toggle('active-toggle', statsDrawerOpen);
  }

  function buildMetricGrid(summary, includeSubmodules) {
    const grid = document.createElement('div');
    grid.className = 'stats-grid';
    const items = [
      ['Total Cells', summary.totalCells],
      ['Flip-Flops', summary.flipFlops],
      ['Muxes', summary.muxes],
      ['Logic Gates', summary.logic],
      ['Arith / Cmp', summary.arith],
      ['Wire Bits', summary.wireBits]
    ];
    if (includeSubmodules && summary.submodules > 0) {
      items.push(['Submodules', summary.submodules]);
    }
    if (summary.memories > 0 || summary.memoryBits > 0) {
      items.push(['Memories', summary.memoryBits > 0 ? `${summary.memories} (${summary.memoryBits}b)` : summary.memories]);
    }
    for (const [label, value] of items) {
      const card = document.createElement('div');
      card.className = 'stats-card';
      const v = document.createElement('div');
      v.className = 'stats-card-val';
      v.textContent = typeof value === 'number' ? value.toLocaleString() : String(value);
      const l = document.createElement('div');
      l.className = 'stats-card-lbl';
      l.textContent = label;
      card.appendChild(v);
      card.appendChild(l);
      grid.appendChild(card);
    }
    return grid;
  }

  function buildCellTable(byType) {
    const table = document.createElement('table');
    table.className = 'stats-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    const th1 = document.createElement('th');
    th1.textContent = 'Cell Type';
    const th2 = document.createElement('th');
    th2.className = 'num';
    th2.textContent = 'Count';
    hr.appendChild(th1);
    hr.appendChild(th2);
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const row of byType) {
      const tr = document.createElement('tr');
      const td1 = document.createElement('td');
      td1.textContent = row.type;
      const td2 = document.createElement('td');
      td2.className = 'num';
      td2.textContent = row.count.toLocaleString();
      tr.appendChild(td1);
      tr.appendChild(td2);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    return table;
  }

  function renderStatsDrawer() {
    if (!statsDrawer || !statsBody) return;
    statsDrawer.classList.toggle('hidden', !statsDrawerOpen);
    if (!statsDrawerOpen) return;

    statsBody.innerHTML = '';
    if (!currentGraph || !currentGraph.stats) {
      if (statsTitle) statsTitle.textContent = 'Design Statistics';
      const empty = document.createElement('div');
      empty.className = 'stats-hint';
      empty.textContent = 'No statistics available for this view.';
      statsBody.appendChild(empty);
      return;
    }

    const st = currentGraph.stats;
    if (statsTitle) statsTitle.textContent = `Statistics — ${currentGraph.moduleName}`;

    // Meta row: source badge + Module / Hierarchy toggle
    const metaRow = document.createElement('div');
    metaRow.className = 'stats-meta-row';
    const badge = document.createElement('span');
    badge.className = 'stats-badge';
    badge.textContent = formatStatSource(st.source);
    metaRow.appendChild(badge);

    if (st.hierarchy) {
      const tabs = document.createElement('div');
      tabs.className = 'stats-scope-tabs';
      for (const [scopeKey, label] of [['module', 'Module'], ['hierarchy', 'Full Hierarchy']]) {
        const b = document.createElement('button');
        b.className = 'stats-scope-btn' + (statsScope === scopeKey ? ' active' : '');
        b.textContent = label;
        b.addEventListener('click', () => {
          statsScope = scopeKey;
          updateStatsUI();
        });
        tabs.appendChild(b);
      }
      metaRow.appendChild(tabs);
    }
    statsBody.appendChild(metaRow);

    const active = (statsScope === 'hierarchy' && st.hierarchy) ? st.hierarchy : st.module;
    statsBody.appendChild(buildMetricGrid(active, true));

    if (active.byType && active.byType.length > 0) {
      const sec = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'stats-section-title';
      title.textContent = 'Cell Breakdown';
      sec.appendChild(title);
      sec.appendChild(buildCellTable(active.byType));
      statsBody.appendChild(sec);
    }

    // On-demand gate-level estimation section (for synthesizable RTL views)
    if (!currentGraph.isTestbench && st.level === 'rtl') {
      const gateBox = document.createElement('div');
      gateBox.className = 'stats-gate-box';

      const gateTitle = document.createElement('div');
      gateTitle.className = 'stats-section-title';
      gateTitle.textContent = 'Gate-Level Estimate (techmap + abc)';
      gateBox.appendChild(gateTitle);

      const gs = currentGraph.gateStats;
      if (gs && (gs.hierarchy || gs.module)) {
        const gSummary = gs.hierarchy || gs.module;
        const gMeta = document.createElement('div');
        gMeta.className = 'stats-hint';
        const dur = gs.durationMs ? ` in ${(gs.durationMs / 1000).toFixed(2)}s` : '';
        gMeta.textContent = `Flattened & mapped to primitive gates (${formatStatSource(gs.source)}${dur}).`;
        gateBox.appendChild(gMeta);
        gateBox.appendChild(buildMetricGrid(gSummary, false));
        if (gSummary.byType && gSummary.byType.length > 0) {
          gateBox.appendChild(buildCellTable(gSummary.byType));
        }
      } else {
        const hint = document.createElement('div');
        hint.className = 'stats-hint';
        hint.textContent = 'Flatten the hierarchy and map RTL operators to primitive gates (AND, OR, XOR, MUX, DFF) for an accurate gate count.';
        gateBox.appendChild(hint);

        const estBtn = document.createElement('button');
        estBtn.className = 'primary-btn';
        estBtn.disabled = gateStatsLoading;
        estBtn.textContent = gateStatsLoading ? 'Synthesizing gates…' : 'Estimate Gate Count';
        estBtn.addEventListener('click', () => {
          gateStatsLoading = true;
          gateStatsError = '';
          renderStatsDrawer();
          vscode.postMessage({ type: 'estimateGateStats' });
        });
        gateBox.appendChild(estBtn);

        if (gateStatsError) {
          const errEl = document.createElement('div');
          errEl.className = 'stats-error';
          errEl.textContent = gateStatsError;
          gateBox.appendChild(errEl);
        }
      }

      statsBody.appendChild(gateBox);
    }
  }

  function updateStatsUI() {
    updateStatsButton();
    renderStatsDrawer();
  }

  /**
   * The viewer stylesheet inlined by the extension host, used to make exported
   * SVG files self-contained. Falls back to the linked stylesheet when inline
   * styles are unavailable.
   */
  function viewerCssText() {
    const inline = document.getElementById('webviewStyles');
    if (inline && inline.textContent.trim()) return inline.textContent;
    try {
      for (const sheet of document.styleSheets) {
        if (sheet.ownerNode && sheet.ownerNode.id === 'webviewStyles') {
          return Array.from(sheet.cssRules).map(r => r.cssText).join('\n');
        }
      }
    } catch (_) {
      // Cross-origin stylesheet: ignore and export without embedded styles
    }
    return '';
  }

  // Pan & zoom interactions
  canvasWrap.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    isDragging = true;
    canvasWrap.classList.add('dragging');
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragOrigTx = tx;
    dragOrigTy = ty;
  });

  window.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    tx = dragOrigTx + (e.clientX - dragStartX);
    ty = dragOrigTy + (e.clientY - dragStartY);
    scheduleTransform({ interacting: true });
  });

  // Mouse Back (button 3) & Forward (button 4) hierarchy navigation
  function handleNavMouse(e, trigger) {
    if (e.button === 3) {
      e.preventDefault();
      e.stopPropagation();
      if (trigger && canGoBack) vscode.postMessage({ type: 'goBack' });
    } else if (e.button === 4) {
      e.preventDefault();
      e.stopPropagation();
      if (trigger && canGoForward) vscode.postMessage({ type: 'goForward' });
    }
  }

  window.addEventListener('mousedown', (e) => handleNavMouse(e, false), true);
  window.addEventListener('auxclick', (e) => handleNavMouse(e, false), true);
  window.addEventListener('mouseup', (e) => {
    if (e.button === 3 || e.button === 4) {
      handleNavMouse(e, true);
      return;
    }
    isDragging = false;
    canvasWrap.classList.remove('dragging');
  }, true);

  // Keyboard Back/Forward shortcuts (Alt+Left/Right or Cmd+[/])
  window.addEventListener('keydown', (e) => {
    if (document.activeElement === searchBox) return;
    const isBack = (e.altKey && e.key === 'ArrowLeft') || (e.metaKey && e.key === '[');
    const isFwd = (e.altKey && e.key === 'ArrowRight') || (e.metaKey && e.key === ']');
    if (isBack && canGoBack) {
      e.preventDefault();
      vscode.postMessage({ type: 'goBack' });
    } else if (isFwd && canGoForward) {
      e.preventDefault();
      vscode.postMessage({ type: 'goForward' });
    }
  });

  svg.addEventListener('click', () => clearSelection());

  canvasWrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = canvasWrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const newScale = Math.min(4, Math.max(0.05, scale * factor));
    tx = mx - (mx - tx) * (newScale / scale);
    ty = my - (my - ty) * (newScale / scale);
    scale = newScale;
    scheduleTransform({ interacting: true });
  }, { passive: false });

  // Toolbar actions
  btnBack.addEventListener('click', () => {
    if (canGoBack) vscode.postMessage({ type: 'goBack' });
  });
  btnForward.addEventListener('click', () => {
    if (canGoForward) vscode.postMessage({ type: 'goForward' });
  });

  if (btnArch) {
    btnArch.addEventListener('click', () => {
      if (!detailGraph || !(detailGraph.architecture || detailGraph.architectureWithLogic)) return;
      archMode = !archMode;
      showGraph();
    });
  }

  if (btnLogic) {
    btnLogic.addEventListener('click', () => {
      archLogic = !showsLogic();
      showGraph();
    });
  }

  btnClkRst.addEventListener('click', () => {
    hideClkRst = !hideClkRst;
    applyClkRstFilter();
  });

  if (btnStats) {
    btnStats.addEventListener('click', () => {
      statsDrawerOpen = !statsDrawerOpen;
      updateStatsUI();
    });
  }
  if (btnCloseStats) {
    btnCloseStats.addEventListener('click', () => {
      statsDrawerOpen = false;
      updateStatsUI();
    });
  }
  if (statsDrawer) {
    ['mousedown', 'wheel', 'click'].forEach((evName) => {
      statsDrawer.addEventListener(evName, (e) => e.stopPropagation());
    });
  }

  document.getElementById('btnFit').addEventListener('click', fitToView);
  document.getElementById('btnZoomIn').addEventListener('click', () => {
    const rect = canvasWrap.getBoundingClientRect();
    const cx = rect.width / 2, cy = rect.height / 2;
    const ns = Math.min(4, scale * 1.25);
    tx = cx - (cx - tx) * (ns / scale);
    ty = cy - (cy - ty) * (ns / scale);
    scale = ns;
    scheduleTransform();
  });
  document.getElementById('btnZoomOut').addEventListener('click', () => {
    const rect = canvasWrap.getBoundingClientRect();
    const cx = rect.width / 2, cy = rect.height / 2;
    const ns = Math.max(0.05, scale / 1.25);
    tx = cx - (cx - tx) * (ns / scale);
    ty = cy - (cy - ty) * (ns / scale);
    scale = ns;
    scheduleTransform();
  });
  document.getElementById('btnReload').addEventListener('click', () => {
    vscode.postMessage({ type: 'reload' });
  });
  document.getElementById('btnExport').addEventListener('click', () => {
    if (!layoutState) return;
    const clone = svg.cloneNode(true);
    clone.classList.remove('lod-low', 'interacting');
    clone.querySelectorAll('.culled').forEach(n => n.classList.remove('culled'));
    clone.setAttribute('viewBox', `0 0 ${Math.ceil(layoutState.width)} ${Math.ceil(layoutState.height)}`);
    clone.setAttribute('width', String(Math.ceil(layoutState.width)));
    clone.setAttribute('height', String(Math.ceil(layoutState.height)));
    const vp = clone.querySelector('#viewport');
    if (vp) vp.setAttribute('transform', 'translate(0,0) scale(1)');

    // Embedded styles keep exported SVGs faithful outside the webview, where the
    // linked stylesheet is unavailable.
    const css = viewerCssText();
    if (css) {
      const style = document.createElementNS(SVG_NS, 'style');
      style.textContent = css;
      clone.insertBefore(style, clone.firstChild);
    }

    const serializer = new XMLSerializer();
    vscode.postMessage({ type: 'exportSvg', svgText: serializer.serializeToString(clone) });
  });

  // Search box
  searchBox.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !currentGraph) return;
    const q = searchBox.value.trim().toLowerCase();
    if (!q) {
      clearSelection();
      return;
    }
    const blk = currentGraph.blocks.find(
      b => b.displayName.toLowerCase().includes(q) || b.type.toLowerCase().includes(q)
    );
    if (blk) {
      selectElement('block', blk.id, { notifyExtension: true, panTo: true, pulse: true });
      return;
    }
    const net = currentGraph.nets.find(
      n => n.name.toLowerCase().includes(q) || (n.aliases && n.aliases.some(a => a.toLowerCase().includes(q)))
    );
    if (net) {
      selectElement('net', net.id, { notifyExtension: true, panTo: true, pulse: true });
      return;
    }
    const port = currentGraph.topPorts.find(p => p.name.toLowerCase().includes(q));
    if (port) {
      selectElement('port', port.id, { notifyExtension: true, panTo: true, pulse: true });
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg) return;

    if (msg.type === 'loading') {
      loadingOverlay.innerHTML = '';
      const span = document.createElement('span');
      span.textContent = msg.message || 'Elaborating RTL…';
      loadingOverlay.appendChild(span);
      loadingOverlay.classList.remove('hidden');
    } else if (msg.type === 'error') {
      loadingOverlay.innerHTML = '';
      const box = document.createElement('div');
      box.id = 'errorBox';
      const title = document.createElement('div');
      title.id = 'errorTitle';
      title.textContent = `Cannot synthesize ${msg.moduleName || 'module'} into an RTL schematic`;
      const hint = document.createElement('div');
      hint.textContent = msg.dut
        ? `This file looks like a simulation testbench (behavioral tasks like $fscanf / delays cannot be synthesized). You can open the instantiated DUT (${msg.dut.moduleName}) instead:`
        : 'Yosys read_slang reported an elaboration error:';
      const detail = document.createElement('pre');
      detail.id = 'errorDetail';
      detail.textContent = msg.message || '';
      const actions = document.createElement('div');
      actions.id = 'errorActions';
      if (msg.dut) {
        const dutBtn = document.createElement('button');
        dutBtn.className = 'primary-btn';
        dutBtn.textContent = `Open DUT Schematic (${msg.dut.moduleName})`;
        dutBtn.addEventListener('mousedown', (e) => e.stopPropagation());
        dutBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ type: 'openDut', file: msg.dut.file, moduleName: msg.dut.moduleName });
        });
        actions.appendChild(dutBtn);
      }
      box.appendChild(title);
      box.appendChild(hint);
      box.appendChild(detail);
      if (actions.childNodes.length) box.appendChild(actions);
      loadingOverlay.appendChild(box);
      loadingOverlay.classList.remove('hidden');
    } else if (msg.type === 'renderGraph') {
      canGoBack = Boolean(msg.canGoBack);
      canGoForward = Boolean(msg.canGoForward);
      btnBack.disabled = !canGoBack;
      btnForward.disabled = !canGoForward;
      if (typeof msg.hideClkRst === 'boolean') hideClkRst = msg.hideClkRst;
      if (!detailGraph || detailGraph.moduleName !== msg.graph.moduleName) archLogic = null;
      detailGraph = msg.graph;
      currentBreadcrumbs = msg.breadcrumbs || [msg.graph.moduleName];
      showGraph();
    } else if (msg.type === 'focusElement') {
      const onScreen = g => [...g.blocks, ...g.nets, ...g.topPorts].some(x => x.id === msg.id);
      if (archMode && currentGraph && !onScreen(currentGraph)) {
        // The overview hides gates and single nets: show the full schematic for them.
        archMode = false;
        showGraph();
        requestAnimationFrame(() => requestAnimationFrame(() => selectElement(msg.kind, msg.id, { notifyExtension: false, panTo: true, pulse: true })));
        return;
      }
      selectElement(msg.kind, msg.id, { notifyExtension: false, panTo: true, pulse: true });
    } else if (msg.type === 'gateStatsResult') {
      gateStatsLoading = false;
      gateStatsError = '';
      if (currentGraph && (!msg.moduleName || msg.moduleName === currentGraph.moduleName)) {
        currentGraph.gateStats = msg.stats;
        detailGraph.gateStats = msg.stats;
      }
      updateStatsUI();
    } else if (msg.type === 'gateStatsError') {
      gateStatsLoading = false;
      gateStatsError = msg.message || 'Gate-level synthesis failed.';
      renderStatsDrawer();
    }
  });
})();
