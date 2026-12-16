(function () {
  'use strict';

  const vscode = acquireVsCodeApi();

  const svg = document.getElementById('fsmSvg');
  const viewport = document.getElementById('fsmViewport');
  const canvasWrap = document.getElementById('fsmCanvasWrap');
  const titleBadge = document.getElementById('fsmTitleBadge');
  const inspectorText = document.getElementById('fsmInspectorText');
  const btnGoToSource = document.getElementById('btnFsmGoToSource');
  const btnDir = document.getElementById('btnFsmDir');
  const btnConds = document.getElementById('btnFsmConds');
  const btnComments = document.getElementById('btnFsmComments');
  const btnSelfLoops = document.getElementById('btnFsmSelfLoops');
  const btnTable = document.getElementById('btnFsmTable');
  const btnCloseTable = document.getElementById('btnCloseFsmTable');
  const tableDrawer = document.getElementById('fsmTableDrawer');
  const tableBody = document.getElementById('fsmTableBody');
  const legendBar = document.getElementById('fsmLegend');

  const SVG_NS = 'http://www.w3.org/2000/svg';

  let currentFsm = null;
  let currentLayout = null;
  let rankdir = 'LR';
  let showConditions = true;
  let showComments = true;
  let showSelfLoops = true;
  let tableOpen = false;
  let selectedKind = null; // 'state' | 'transition' | 'reset'
  let selectedId = null;

  // Pan / zoom state
  let tx = 40;
  let ty = 40;
  let scale = 1;
  let isDragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOrigTx = 0;
  let dragOrigTy = 0;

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

  function applyTransform() {
    viewport.setAttribute('transform', `translate(${tx.toFixed(2)}, ${ty.toFixed(2)}) scale(${scale.toFixed(4)})`);
  }

  function fitToView() {
    if (!currentLayout) return;
    const rect = canvasWrap.getBoundingClientRect();
    const pad = 40;
    const availW = Math.max(120, rect.width - (tableOpen ? 340 : 0) - pad * 2);
    const availH = Math.max(120, rect.height - pad * 2);
    const cw = Math.max(1, currentLayout.width);
    const ch = Math.max(1, currentLayout.height);
    scale = Math.min(availW / cw, availH / ch, 1.35);
    scale = Math.max(0.1, scale);
    const usableW = rect.width - (tableOpen ? 340 : 0);
    tx = (usableW - cw * scale) / 2;
    ty = (rect.height - ch * scale) / 2;
    applyTransform();
  }

  function wrapLabelLines(text, maxChars = 26) {
    const s = String(text || '').trim();
    if (!s) return [];
    if (s.length <= maxChars) return [s];
    const parts = s.split(/(\s+(?:&&|\|\||and|or)\s+)/i);
    const lines = [];
    let cur = '';
    for (const part of parts) {
      if ((cur + part).length > maxChars && cur.trim()) {
        lines.push(cur.trim());
        cur = part.trimStart();
      } else {
        cur += part;
      }
    }
    if (cur.trim()) lines.push(cur.trim());
    // Hard wrap any remaining overly long single segment
    const out = [];
    for (const line of lines) {
      if (line.length <= maxChars + 6) {
        out.push(line);
      } else {
        for (let i = 0; i < line.length; i += maxChars) {
          out.push(line.slice(i, i + maxChars));
        }
      }
    }
    return out.slice(0, 4);
  }

  /**
   * Intersect a ray from rect center (cx, cy) toward (tx, ty) with the rounded
   * rectangle boundary (w, h) + small margin so arrowheads land cleanly on the border.
   */
  function rectEdgePoint(rect, targetX, targetY, pad = 2) {
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    const dx = targetX - cx;
    const dy = targetY - cy;
    if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return { x: cx, y: cy };
    const hw = rect.w / 2 + pad;
    const hh = rect.h / 2 + pad;
    const sx = Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : Infinity;
    const sy = Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : Infinity;
    const t = Math.min(sx, sy);
    return { x: cx + dx * t, y: cy + dy * t };
  }

  function ensureMarkers() {
    let defs = svg.querySelector('defs');
    if (defs) defs.remove();
    defs = el('defs', {}, svg);

    const makeArrow = (id, color) => {
      const m = el('marker', {
        id,
        viewBox: '0 0 10 10',
        refX: '9',
        refY: '5',
        markerWidth: '7',
        markerHeight: '7',
        orient: 'auto-start-reverse'
      }, defs);
      el('path', { d: 'M 0 1.5 L 10 5 L 0 8.5 z', fill: color }, m);
    };

    makeArrow('arrowDefault', '#8ea4c8');
    makeArrow('arrowSelected', '#ffd166');
    makeArrow('arrowPrev', '#4fc1ff');
    makeArrow('arrowNext', '#4ec9b0');
    makeArrow('arrowReset', '#4ec9b0');
    makeArrow('arrowUnresolved', '#dcdcaa');
  }

  function buildEdgeLabelLines(tr) {
    const lines = [];
    if (showConditions && tr.condition) {
      lines.push(...wrapLabelLines(tr.condition, 28));
    }
    if (showComments && tr.comment) {
      const cLines = wrapLabelLines(`// ${tr.comment}`, 28);
      for (const cl of cLines) lines.push({ text: cl, isComment: true });
    }
    return lines.map(l => (typeof l === 'string' ? { text: l, isComment: false } : l));
  }

  function drawEdgeLabel(g, x, y, labelItems) {
    if (!labelItems || labelItems.length === 0) return;
    const lineH = 12;
    const maxLen = labelItems.reduce((m, it) => Math.max(m, it.text.length), 0);
    const bw = Math.max(24, maxLen * 5.9 + 12);
    const bh = labelItems.length * lineH + 6;

    el('rect', {
      class: 'fsm-edge-label-bg',
      x: x - bw / 2,
      y: y - bh / 2,
      width: bw,
      height: bh,
      rx: 3
    }, g);

    labelItems.forEach((it, idx) => {
      const t = el('text', {
        class: 'fsm-edge-label-text' + (it.isComment ? ' comment' : ''),
        x,
        y: y - bh / 2 + 12 + idx * lineH,
        'text-anchor': 'middle'
      }, g);
      t.textContent = it.text;
    });
  }

  function updateInspector() {
    btnGoToSource.classList.add('hidden');
    if (!currentFsm) return;

    if (!selectedKind || !selectedId) {
      const nStates = currentFsm.states.filter(s => !s.isUnresolved).length;
      const nTrans = currentFsm.transitions.length;
      const deadCnt = currentFsm.states.filter(s => s.isDead).length;
      const unusedCnt = currentFsm.states.filter(s => s.isUnused).length;
      const extras = [];
      if (currentFsm.resetState) extras.push(`reset: ${currentFsm.resetState}`);
      if (deadCnt > 0) extras.push(`${deadCnt} dead`);
      if (unusedCnt > 0) extras.push(`${unusedCnt} unused`);
      inspectorText.textContent = `${currentFsm.moduleName}.${currentFsm.stateVar} — ${nStates} states, ${nTrans} transitions${extras.length ? ' (' + extras.join(', ') + ')' : ''}. Click to highlight prev/next; double-click to jump to source.`;
      return;
    }

    if (selectedKind === 'state') {
      const st = currentFsm.states.find(s => s.id === selectedId);
      if (!st) return;
      const tags = [];
      if (st.isReset) tags.push('RESET');
      if (st.isDead) tags.push('DEAD-END');
      if (st.isUnused) tags.push('UNUSED');
      if (st.isUnresolved) tags.push('UNRESOLVED');
      const loc = st.caseLoc || st.defLoc;
      const locStr = loc ? `line ${loc.startLine}` : '';
      inspectorText.textContent = `State: ${st.name}${st.encoding ? ' (' + st.encoding + ')' : ''}${tags.length ? ' [' + tags.join(', ') + ']' : ''} — ${st.incomingCount} in / ${st.outgoingCount} out${locStr ? ' — ' + locStr : ''}`;
      if (loc) {
        btnGoToSource.classList.remove('hidden');
        btnGoToSource.onclick = () => vscode.postMessage({ type: 'goToSource', loc, label: st.name });
      }
    } else if (selectedKind === 'transition') {
      const tr = currentFsm.transitions.find(t => t.id === selectedId);
      if (!tr) return;
      const condPart = tr.condition ? ` [${tr.condition}]` : ' (unconditional)';
      const commPart = tr.comment ? ` — // ${tr.comment}` : '';
      const locStr = tr.loc ? ` — line ${tr.loc.startLine}` : '';
      inspectorText.textContent = `Transition: ${tr.from} → ${tr.to}${condPart}${commPart}${locStr}`;
      if (tr.loc) {
        btnGoToSource.classList.remove('hidden');
        btnGoToSource.onclick = () => vscode.postMessage({ type: 'goToSource', loc: tr.loc, label: `${tr.from} → ${tr.to}` });
      }
    } else if (selectedKind === 'reset' && currentFsm.resetState) {
      const condPart = currentFsm.resetCondition ? ` when (${currentFsm.resetCondition})` : '';
      const locStr = currentFsm.resetLoc ? ` — line ${currentFsm.resetLoc.startLine}` : '';
      inspectorText.textContent = `Reset → ${currentFsm.resetState}${condPart}${locStr}`;
      if (currentFsm.resetLoc) {
        btnGoToSource.classList.remove('hidden');
        btnGoToSource.onclick = () => vscode.postMessage({ type: 'goToSource', loc: currentFsm.resetLoc, label: currentFsm.resetState });
      }
    }
  }

  function clearSelection() {
    selectedKind = null;
    selectedId = null;
    viewport.querySelectorAll('.selected, .prev-hl, .next-hl, .dimmed').forEach(n => {
      n.classList.remove('selected', 'prev-hl', 'next-hl', 'dimmed');
    });
    viewport.querySelectorAll('.fsm-edge-path').forEach(p => {
      const base = p.getAttribute('data-base-marker') || 'url(#arrowDefault)';
      p.setAttribute('marker-end', base);
    });
    if (tableBody) {
      tableBody.querySelectorAll('tr.selected').forEach(r => r.classList.remove('selected'));
    }
    updateInspector();
  }

  function selectState(stateId) {
    clearSelection();
    if (!currentFsm) return;
    const targetNode = viewport.querySelector(`.fsm-state[data-id="${CSS.escape(stateId)}"]`);
    if (!targetNode) return;

    selectedKind = 'state';
    selectedId = stateId;

    viewport.querySelectorAll('.fsm-state, .fsm-edge, .fsm-reset-group').forEach(n => n.classList.add('dimmed'));
    targetNode.classList.remove('dimmed');
    targetNode.classList.add('selected');

    for (const tr of currentFsm.transitions) {
      const isOut = tr.from === stateId;
      const isIn = tr.to === stateId;
      if (!isOut && !isIn) continue;

      const edgeEl = viewport.querySelector(`.fsm-edge[data-id="${CSS.escape(tr.id)}"]`);
      if (edgeEl) {
        edgeEl.classList.remove('dimmed');
        const cls = isOut ? 'next-hl' : 'prev-hl';
        edgeEl.classList.add(cls);
        const path = edgeEl.querySelector('.fsm-edge-path');
        if (path) path.setAttribute('marker-end', isOut ? 'url(#arrowNext)' : 'url(#arrowPrev)');
      }
      if (isOut && tr.to !== stateId) {
        const nextSt = viewport.querySelector(`.fsm-state[data-id="${CSS.escape(tr.to)}"]`);
        if (nextSt) {
          nextSt.classList.remove('dimmed');
          nextSt.classList.add('next-hl');
        }
      }
      if (isIn && tr.from !== stateId) {
        const prevSt = viewport.querySelector(`.fsm-state[data-id="${CSS.escape(tr.from)}"]`);
        if (prevSt) {
          prevSt.classList.remove('dimmed');
          prevSt.classList.add('prev-hl');
        }
      }
    }

    if (currentFsm.resetState === stateId) {
      const rstG = viewport.querySelector('.fsm-reset-group');
      if (rstG) rstG.classList.remove('dimmed');
    }

    updateInspector();
  }

  function selectTransition(trId) {
    clearSelection();
    if (!currentFsm) return;
    const tr = currentFsm.transitions.find(t => t.id === trId);
    if (!tr) return;

    selectedKind = 'transition';
    selectedId = trId;

    viewport.querySelectorAll('.fsm-state, .fsm-edge, .fsm-reset-group').forEach(n => n.classList.add('dimmed'));
    const edgeEl = viewport.querySelector(`.fsm-edge[data-id="${CSS.escape(trId)}"]`);
    if (edgeEl) {
      edgeEl.classList.remove('dimmed');
      edgeEl.classList.add('selected');
      const path = edgeEl.querySelector('.fsm-edge-path');
      if (path) path.setAttribute('marker-end', 'url(#arrowSelected)');
    }
    const fromEl = viewport.querySelector(`.fsm-state[data-id="${CSS.escape(tr.from)}"]`);
    if (fromEl) {
      fromEl.classList.remove('dimmed');
      fromEl.classList.add('prev-hl');
    }
    const toEl = viewport.querySelector(`.fsm-state[data-id="${CSS.escape(tr.to)}"]`);
    if (toEl) {
      toEl.classList.remove('dimmed');
      toEl.classList.add('next-hl');
    }

    if (tableBody) {
      const row = tableBody.querySelector(`tr[data-id="${CSS.escape(trId)}"]`);
      if (row) {
        row.classList.add('selected');
        row.scrollIntoView({ block: 'nearest' });
      }
    }

    updateInspector();
  }

  function renderTransitionsTable() {
    if (!tableDrawer || !tableBody) return;
    tableDrawer.classList.toggle('hidden', !tableOpen);
    if (!tableOpen || !currentFsm) return;

    tableBody.innerHTML = '';
    const visibleTrans = currentFsm.transitions.filter(t => showSelfLoops || !t.isSelfLoop);
    if (visibleTrans.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'fsm-table-empty';
      td.textContent = 'No transitions to display.';
      tr.appendChild(td);
      tableBody.appendChild(tr);
      return;
    }

    for (const tr of visibleTrans) {
      const row = document.createElement('tr');
      row.setAttribute('data-id', tr.id);
      if (selectedKind === 'transition' && selectedId === tr.id) row.classList.add('selected');

      const tdFrom = document.createElement('td');
      tdFrom.textContent = tr.from;
      const tdTo = document.createElement('td');
      tdTo.textContent = tr.to;
      const tdCond = document.createElement('td');
      tdCond.textContent = tr.condition || '—';
      if (tr.comment) tdCond.title = `// ${tr.comment}`;
      const tdLine = document.createElement('td');
      tdLine.className = 'num';
      tdLine.textContent = tr.loc ? `:${tr.loc.startLine}` : '';

      row.appendChild(tdFrom);
      row.appendChild(tdTo);
      row.appendChild(tdCond);
      row.appendChild(tdLine);

      row.addEventListener('click', () => selectTransition(tr.id));
      row.addEventListener('dblclick', () => {
        if (tr.loc) vscode.postMessage({ type: 'goToSource', loc: tr.loc, label: `${tr.from} → ${tr.to}` });
      });

      tableBody.appendChild(row);
    }
  }

  function renderFsm(fsm, layout, dir) {
    currentFsm = fsm;
    currentLayout = layout;
    if (dir) rankdir = dir;
    selectedKind = null;
    selectedId = null;

    ensureMarkers();
    viewport.innerHTML = '';

    const pairTag = fsm.nextStateVar ? ` / ${fsm.nextStateVar}` : '';
    titleBadge.textContent = `${fsm.moduleName}.${fsm.stateVar}${pairTag} (${fsm.language.toUpperCase()})`;
    btnDir.textContent = `Dir: ${rankdir}`;
    btnConds.classList.toggle('active-toggle', showConditions);
    btnComments.classList.toggle('active-toggle', showComments);
    btnSelfLoops.classList.toggle('active-toggle', showSelfLoops);
    btnTable.classList.toggle('active-toggle', tableOpen);

    const edgesLayer = el('g', { id: 'fsmEdgesLayer' }, viewport);
    const nodesLayer = el('g', { id: 'fsmNodesLayer' }, viewport);
    const positions = (layout && layout.positions) || {};

    // 1. Reset entry arrow
    if (fsm.resetState && positions[fsm.resetState]) {
      const dstRect = positions[fsm.resetState];
      const rstPos = positions.__rst || {
        x: rankdir === 'TB' ? dstRect.x + dstRect.w / 2 - 8 : dstRect.x - 54,
        y: rankdir === 'TB' ? dstRect.y - 54 : dstRect.y + dstRect.h / 2 - 8,
        w: 16,
        h: 16
      };
      const rx = rstPos.x + rstPos.w / 2;
      const ry = rstPos.y + rstPos.h / 2;
      const endPt = rectEdgePoint(dstRect, rx, ry, 3);

      const rg = el('g', { class: 'fsm-reset-group' }, edgesLayer);
      el('title', {}, rg).textContent = `Reset → ${fsm.resetState}${fsm.resetCondition ? ' when ' + fsm.resetCondition : ''}`;
      el('circle', { class: 'fsm-reset-dot', cx: rx, cy: ry, r: 6 }, rg);
      const rTxt = el('text', { class: 'fsm-reset-label', x: rx, y: ry - 10, 'text-anchor': 'middle' }, rg);
      rTxt.textContent = 'RST';
      el('path', {
        class: 'fsm-reset-path',
        d: `M ${rx} ${ry} L ${endPt.x} ${endPt.y}`,
        'marker-end': 'url(#arrowReset)'
      }, rg);

      rg.addEventListener('click', (e) => {
        e.stopPropagation();
        clearSelection();
        selectedKind = 'reset';
        selectedId = 'reset';
        updateInspector();
      });
      rg.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        if (fsm.resetLoc) vscode.postMessage({ type: 'goToSource', loc: fsm.resetLoc, label: fsm.resetState });
      });
    }

    // 2. Group transitions by unordered/directed pair so parallel & bidirectional arcs fan out cleanly
    const visibleTrans = fsm.transitions.filter(t => showSelfLoops || !t.isSelfLoop);
    const pairBuckets = new Map();
    const hasReverse = new Set();
    for (const tr of visibleTrans) {
      const k = `${tr.from}->${tr.to}`;
      if (!pairBuckets.has(k)) pairBuckets.set(k, []);
      pairBuckets.get(k).push(tr);
      hasReverse.add(k);
    }

    for (const [key, group] of pairBuckets.entries()) {
      const total = group.length;
      group.forEach((tr, idx) => {
        const srcRect = positions[tr.from];
        const dstRect = positions[tr.to];
        if (!srcRect || !dstRect) return;

        const g = el('g', {
          class: 'fsm-edge' + (tr.isUnresolved ? ' unresolved' : '') + (tr.isDefault ? ' default-edge' : ''),
          'data-id': tr.id
        }, edgesLayer);
        el('title', {}, g).textContent = `${tr.from} → ${tr.to}${tr.condition ? ' [' + tr.condition + ']' : ''}${tr.comment ? ' // ' + tr.comment : ''}`;

        let d = '';
        let lblX = 0;
        let lblY = 0;

        if (tr.isSelfLoop) {
          const cx = srcRect.x + srcRect.w / 2;
          const topY = srcRect.y;
          const spread = 18 + idx * 14;
          const loopH = 44 + idx * 24;
          const sx = cx - Math.min(srcRect.w * 0.28, 20);
          const ex = cx + Math.min(srcRect.w * 0.28, 20);
          d = `M ${sx} ${topY} C ${sx - spread} ${topY - loopH}, ${ex + spread} ${topY - loopH}, ${ex} ${topY - 2}`;
          lblX = cx;
          lblY = topY - loopH + 4;
        } else {
          const sx0 = srcRect.x + srcRect.w / 2;
          const sy0 = srcRect.y + srcRect.h / 2;
          const dx0 = dstRect.x + dstRect.w / 2;
          const dy0 = dstRect.y + dstRect.h / 2;
          const vx = dx0 - sx0;
          const vy = dy0 - sy0;
          const dist = Math.max(1, Math.hypot(vx, vy));
          // Unit normal perpendicular to edge
          const nx = -vy / dist;
          const ny = vx / dist;

          const revExists = hasReverse.has(`${tr.to}->${tr.from}`);
          const baseCurve = revExists ? 30 : 0;
          const spread = total > 1 ? (idx - (total - 1) / 2) * 34 : 0;
          const bend = baseCurve + spread;

          const ctrlX = (sx0 + dx0) / 2 + nx * bend;
          const ctrlY = (sy0 + dy0) / 2 + ny * bend;

          const startPt = rectEdgePoint(srcRect, ctrlX, ctrlY, 2);
          const endPt = rectEdgePoint(dstRect, ctrlX, ctrlY, 4);
          d = `M ${startPt.x.toFixed(1)} ${startPt.y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${endPt.x.toFixed(1)} ${endPt.y.toFixed(1)}`;
          // Quadratic midpoint at t=0.5
          lblX = 0.25 * startPt.x + 0.5 * ctrlX + 0.25 * endPt.x;
          lblY = 0.25 * startPt.y + 0.5 * ctrlY + 0.25 * endPt.y;
        }

        const baseMarker = tr.isUnresolved ? 'url(#arrowUnresolved)' : 'url(#arrowDefault)';
        el('path', { class: 'fsm-edge-hit', d }, g);
        el('path', {
          class: 'fsm-edge-path' + (tr.isUnresolved ? ' dashed' : ''),
          d,
          'marker-end': baseMarker,
          'data-base-marker': baseMarker
        }, g);

        drawEdgeLabel(g, lblX, lblY, buildEdgeLabelLines(tr));

        g.addEventListener('click', (e) => {
          e.stopPropagation();
          selectTransition(tr.id);
        });
        g.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          if (tr.loc) vscode.postMessage({ type: 'goToSource', loc: tr.loc, label: `${tr.from} → ${tr.to}` });
        });
      });
    }

    // 3. Render State Nodes
    for (const st of fsm.states) {
      const r = positions[st.id];
      if (!r) continue;
      const cls = [
        'fsm-state',
        st.isReset ? 'reset-state' : '',
        st.isDead ? 'dead-state' : '',
        st.isUnused ? 'unused-state' : '',
        st.isUnresolved ? 'unresolved-state' : ''
      ].filter(Boolean).join(' ');

      const g = el('g', {
        class: cls,
        'data-id': st.id,
        transform: `translate(${r.x.toFixed(1)}, ${r.y.toFixed(1)})`
      }, nodesLayer);

      const tip = [st.name];
      if (st.encoding) tip.push(`encoding: ${st.encoding}`);
      if (st.isReset) tip.push('reset state');
      if (st.isDead) tip.push('dead-end state (no outgoing transitions)');
      if (st.isUnused) tip.push('unused state (isolated)');
      if (st.isUnresolved) tip.push('unresolved dynamic transition target');
      el('title', {}, g).textContent = tip.join(' · ');

      if (st.isUnresolved) {
        el('circle', {
          class: 'fsm-state-shape',
          cx: r.w / 2,
          cy: r.h / 2,
          r: Math.min(r.w, r.h) / 2
        }, g);
        const t = el('text', { class: 'fsm-state-name', x: r.w / 2, y: r.h / 2 + 5, 'text-anchor': 'middle' }, g);
        t.textContent = '?';
      } else {
        const radius = r.h / 2;
        el('rect', {
          class: 'fsm-state-shape',
          x: 0,
          y: 0,
          width: r.w,
          height: r.h,
          rx: radius,
          ry: radius
        }, g);
        if (st.isReset) {
          el('rect', {
            class: 'fsm-state-inner-ring',
            x: 3.5,
            y: 3.5,
            width: r.w - 7,
            height: r.h - 7,
            rx: Math.max(4, radius - 3.5),
            ry: Math.max(4, radius - 3.5)
          }, g);
        }
        const nameY = st.encoding ? r.h / 2 - 2 : r.h / 2 + 4;
        const t = el('text', { class: 'fsm-state-name', x: r.w / 2, y: nameY, 'text-anchor': 'middle' }, g);
        t.textContent = st.name;
        if (st.encoding) {
          const enc = el('text', { class: 'fsm-state-enc', x: r.w / 2, y: r.h / 2 + 12, 'text-anchor': 'middle' }, g);
          enc.textContent = st.encoding;
        }
      }

      g.addEventListener('click', (e) => {
        e.stopPropagation();
        selectState(st.id);
      });
      g.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        const loc = st.caseLoc || st.defLoc;
        if (loc) vscode.postMessage({ type: 'goToSource', loc, label: st.name });
      });
    }

    renderTransitionsTable();
    updateInspector();
    requestAnimationFrame(fitToView);
  }

  function viewerCssText() {
    const inline = document.getElementById('fsmWebviewStyles');
    return inline ? inline.textContent : '';
  }

  // Pan & Zoom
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
    applyTransform();
  });

  window.addEventListener('mouseup', () => {
    isDragging = false;
    canvasWrap.classList.remove('dragging');
  });

  svg.addEventListener('click', () => clearSelection());

  canvasWrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = canvasWrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const newScale = Math.min(4, Math.max(0.08, scale * factor));
    tx = mx - (mx - tx) * (newScale / scale);
    ty = my - (my - ty) * (newScale / scale);
    scale = newScale;
    applyTransform();
  }, { passive: false });

  if (tableDrawer) {
    ['mousedown', 'wheel', 'click'].forEach(ev => {
      tableDrawer.addEventListener(ev, e => e.stopPropagation());
    });
  }

  // Toolbar controls
  btnDir.addEventListener('click', () => {
    rankdir = rankdir === 'LR' ? 'TB' : 'LR';
    vscode.postMessage({ type: 'changeDirection', rankdir });
  });
  btnConds.addEventListener('click', () => {
    showConditions = !showConditions;
    if (currentFsm) renderFsm(currentFsm, currentLayout, rankdir);
  });
  btnComments.addEventListener('click', () => {
    showComments = !showComments;
    if (currentFsm) renderFsm(currentFsm, currentLayout, rankdir);
  });
  btnSelfLoops.addEventListener('click', () => {
    showSelfLoops = !showSelfLoops;
    if (currentFsm) renderFsm(currentFsm, currentLayout, rankdir);
  });
  btnTable.addEventListener('click', () => {
    tableOpen = !tableOpen;
    btnTable.classList.toggle('active-toggle', tableOpen);
    renderTransitionsTable();
    requestAnimationFrame(fitToView);
  });
  btnCloseTable.addEventListener('click', () => {
    tableOpen = false;
    btnTable.classList.remove('active-toggle');
    renderTransitionsTable();
    requestAnimationFrame(fitToView);
  });

  document.getElementById('btnFsmFit').addEventListener('click', fitToView);
  document.getElementById('btnFsmZoomIn').addEventListener('click', () => {
    const rect = canvasWrap.getBoundingClientRect();
    const cx = rect.width / 2, cy = rect.height / 2;
    const ns = Math.min(4, scale * 1.25);
    tx = cx - (cx - tx) * (ns / scale);
    ty = cy - (cy - ty) * (ns / scale);
    scale = ns;
    applyTransform();
  });
  document.getElementById('btnFsmZoomOut').addEventListener('click', () => {
    const rect = canvasWrap.getBoundingClientRect();
    const cx = rect.width / 2, cy = rect.height / 2;
    const ns = Math.max(0.08, scale / 1.25);
    tx = cx - (cx - tx) * (ns / scale);
    ty = cy - (cy - ty) * (ns / scale);
    scale = ns;
    applyTransform();
  });
  document.getElementById('btnFsmReload').addEventListener('click', () => {
    vscode.postMessage({ type: 'reloadFsm', rankdir });
  });
  document.getElementById('btnFsmExport').addEventListener('click', () => {
    if (!currentLayout) return;
    const clone = svg.cloneNode(true);
    clone.setAttribute('viewBox', `0 0 ${Math.ceil(currentLayout.width)} ${Math.ceil(currentLayout.height)}`);
    clone.setAttribute('width', String(Math.ceil(currentLayout.width)));
    clone.setAttribute('height', String(Math.ceil(currentLayout.height)));
    const vp = clone.querySelector('#fsmViewport');
    if (vp) vp.setAttribute('transform', 'translate(0,0) scale(1)');
    const css = viewerCssText();
    if (css) {
      const style = document.createElementNS(SVG_NS, 'style');
      style.textContent = css;
      clone.insertBefore(style, clone.firstChild);
    }
    const serializer = new XMLSerializer();
    vscode.postMessage({ type: 'exportFsmSvg', svgText: serializer.serializeToString(clone) });
  });

  if (legendBar) {
    legendBar.addEventListener('mousedown', e => e.stopPropagation());
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === 'renderFsm') {
      renderFsm(msg.fsm, msg.layout, msg.rankdir);
    }
  });
})();
