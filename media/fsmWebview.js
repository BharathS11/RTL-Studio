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
  const btnHoverLabels = document.getElementById('btnFsmHoverLabels');
  const btnComments = document.getElementById('btnFsmComments');
  const btnSelfLoops = document.getElementById('btnFsmSelfLoops');
  const btnTable = document.getElementById('btnFsmTable');
  const btnCloseTable = document.getElementById('btnCloseFsmTable');
  const tableDrawer = document.getElementById('fsmTableDrawer');
  const tableResizer = document.getElementById('fsmTableResizer');
  const tableFilter = document.getElementById('fsmTableFilter');
  const tableBody = document.getElementById('fsmTableBody');
  const legendBar = document.getElementById('fsmLegend');

  const SVG_NS = 'http://www.w3.org/2000/svg';

  let currentFsm = null;
  let currentLayout = null;
  let contentBounds = null;
  let rankdir = 'LR';
  let showConditions = true;
  let hoverOnlyLabels = false;
  let showComments = true;
  let showSelfLoops = true;
  let tableOpen = true;
  let userResizedTable = false;
  let isResizingTable = false;
  let filterQuery = '';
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
  let transformRaf = 0;
  let interactingTimer = 0;

  // Lookup maps rebuilt on each render
  const edgeElsById = new Map();
  const labelElsById = new Map();
  const stateElsById = new Map();
  const edgeCentersById = new Map();
  let hoveredEdgeId = null;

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

  function markInteracting() {
    svg.classList.add('interacting');
    if (interactingTimer) clearTimeout(interactingTimer);
    interactingTimer = setTimeout(() => {
      interactingTimer = 0;
      svg.classList.remove('interacting');
    }, 140);
  }

  function applyTransform() {
    viewport.setAttribute('transform', `translate(${tx.toFixed(2)}, ${ty.toFixed(2)}) scale(${scale.toFixed(4)})`);
  }

  function scheduleTransform({ interacting = false } = {}) {
    if (interacting) markInteracting();
    if (transformRaf) return;
    transformRaf = requestAnimationFrame(() => {
      transformRaf = 0;
      applyTransform();
    });
  }

  function usableCanvasWidth() {
    const rect = canvasWrap.getBoundingClientRect();
    const drawerW = tableOpen && tableDrawer ? tableDrawer.getBoundingClientRect().width || 350 : 0;
    return Math.max(180, rect.width - drawerW);
  }

  function fitToView() {
    if (!currentLayout) return;
    const rect = canvasWrap.getBoundingClientRect();
    const pad = 42;
    const usableW = usableCanvasWidth();
    const availW = Math.max(120, usableW - pad * 2);
    const availH = Math.max(120, rect.height - pad * 2);
    const b = contentBounds || { minX: 0, minY: 0, width: currentLayout.width, height: currentLayout.height };
    const cw = Math.max(1, b.width);
    const ch = Math.max(1, b.height);
    scale = Math.min(availW / cw, availH / ch, 1.35);
    scale = Math.max(0.08, scale);
    tx = (usableW - cw * scale) / 2 - b.minX * scale;
    ty = (rect.height - ch * scale) / 2 - b.minY * scale;
    applyTransform();
  }

  function panToPoint(wx, wy, minScale = 0.65) {
    const rect = canvasWrap.getBoundingClientRect();
    const usableW = usableCanvasWidth();
    if (scale < minScale) scale = Math.min(1.15, minScale);
    tx = usableW / 2 - wx * scale;
    ty = rect.height / 2 - wy * scale;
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

  function measureLabelBox(labelItems) {
    if (!labelItems || labelItems.length === 0) return { bw: 0, bh: 0 };
    const lineH = 12.5;
    const maxLen = labelItems.reduce((m, it) => Math.max(m, it.text.length), 0);
    const bw = Math.max(28, maxLen * 6.0 + 14);
    const bh = labelItems.length * lineH + 8;
    return { bw, bh };
  }

  /**
   * Iterative 2D bounding-box collision solver so transition signal labels
   * never overlap each other or any state bubble.
   */
  function resolveLabelCollisions(labelPlacements, stateRects) {
    const margin = 12;
    const nodeMargin = 14;
    const maxIter = 70;

    for (let iter = 0; iter < maxIter; iter++) {
      let moved = false;

      // 1. Push labels out of state bubbles
      for (const lp of labelPlacements) {
        for (const nr of stateRects) {
          const nCx = nr.x + nr.w / 2;
          const nCy = nr.y + nr.h / 2;
          const overlapX = (lp.bw / 2 + nr.w / 2 + nodeMargin) - Math.abs(lp.x - nCx);
          const overlapY = (lp.bh / 2 + nr.h / 2 + nodeMargin) - Math.abs(lp.y - nCy);
          if (overlapX > 0 && overlapY > 0) {
            moved = true;
            if (overlapY <= overlapX) {
              const dir = lp.y >= nCy ? 1 : -1;
              lp.y += dir * (overlapY + 1);
            } else {
              const dir = lp.x >= nCx ? 1 : -1;
              lp.x += dir * (overlapX + 1);
            }
          }
        }
      }

      // 2. Separate overlapping label boxes from each other
      for (let i = 0; i < labelPlacements.length; i++) {
        const a = labelPlacements[i];
        for (let j = i + 1; j < labelPlacements.length; j++) {
          const b = labelPlacements[j];
          const overlapX = (a.bw / 2 + b.bw / 2 + margin) - Math.abs(a.x - b.x);
          const overlapY = (a.bh / 2 + b.bh / 2 + margin) - Math.abs(a.y - b.y);
          if (overlapX > 0 && overlapY > 0) {
            moved = true;
            // Prefer vertical separation when boxes are wide (common for signal expressions)
            if (overlapY <= overlapX * 1.15) {
              const dir = a.y <= b.y ? -1 : 1;
              const shift = overlapY / 2 + 1;
              a.y += dir * shift;
              b.y -= dir * shift;
            } else {
              const dir = a.x <= b.x ? -1 : 1;
              const shift = overlapX / 2 + 1;
              a.x += dir * shift;
              b.x -= dir * shift;
            }
          }
        }
      }

      if (!moved) break;
    }
  }

  function clearHover() {
    if (hoveredEdgeId) {
      const prevEdge = edgeElsById.get(hoveredEdgeId);
      const prevLbl = labelElsById.get(hoveredEdgeId);
      if (prevEdge) prevEdge.classList.remove('hovered');
      if (prevLbl) prevLbl.classList.remove('hovered');
      hoveredEdgeId = null;
    }
    viewport.querySelectorAll('.hovered').forEach(n => n.classList.remove('hovered'));
  }

  function setEdgeHovered(trId, hovered) {
    // While a state or transition is selected, ignore hover on unrelated (dimmed) transitions
    if (hovered && selectedKind) {
      const candidateEdge = edgeElsById.get(trId);
      if (candidateEdge && candidateEdge.classList.contains('dimmed')) return;
    }
    if (hovered) {
      if (hoveredEdgeId && hoveredEdgeId !== trId) {
        clearHover();
      }
      hoveredEdgeId = trId;
      const edgeEl = edgeElsById.get(trId);
      const labelEl = labelElsById.get(trId);
      if (edgeEl) edgeEl.classList.add('hovered');
      if (labelEl) {
        labelEl.classList.add('hovered');
        if (labelEl.parentNode && labelEl.parentNode.lastChild !== labelEl) {
          labelEl.parentNode.appendChild(labelEl);
        }
      }
    } else {
      const edgeEl = edgeElsById.get(trId);
      const labelEl = labelElsById.get(trId);
      if (edgeEl) edgeEl.classList.remove('hovered');
      if (labelEl) labelEl.classList.remove('hovered');
      if (hoveredEdgeId === trId) hoveredEdgeId = null;
    }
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
      inspectorText.textContent = `${currentFsm.moduleName}.${currentFsm.stateVar} — ${nStates} states, ${nTrans} transitions${extras.length ? ' (' + extras.join(', ') + ')' : ''}. Select a state in the table or diagram to show only its conditions & jump to code.`;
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
      inspectorText.textContent = `State: ${st.name}${st.encoding ? ' (' + st.encoding + ')' : ''}${tags.length ? ' [' + tags.join(', ') + ']' : ''} — ${st.incomingCount} in / ${st.outgoingCount} out${locStr ? ' — ' + locStr : ''} (showing only this state's conditions)`;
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
    clearHover();
    selectedKind = null;
    selectedId = null;
    svg.classList.remove('has-selection');
    viewport.querySelectorAll('.selected, .prev-hl, .next-hl, .dimmed, .pulse-focus, .hovered').forEach(n => {
      n.classList.remove('selected', 'prev-hl', 'next-hl', 'dimmed', 'pulse-focus', 'hovered');
    });
    viewport.querySelectorAll('.fsm-edge-path').forEach(p => {
      const base = p.getAttribute('data-base-marker') || 'url(#arrowDefault)';
      p.setAttribute('marker-end', base);
    });
    if (tableBody) {
      tableBody.querySelectorAll('tr.selected, tr.state-related').forEach(r => {
        r.classList.remove('selected', 'state-related');
      });
      tableBody.querySelectorAll('.fsm-table-state-chip.active').forEach(c => {
        c.classList.remove('active');
      });
    }
    updateInspector();
  }

  function selectState(stateId, opts = {}) {
    clearSelection();
    if (!currentFsm) return;
    const targetNode = stateElsById.get(stateId);
    if (!targetNode) return;

    selectedKind = 'state';
    selectedId = stateId;
    svg.classList.add('has-selection');

    viewport.querySelectorAll('.fsm-state, .fsm-edge, .fsm-edge-label, .fsm-reset-group').forEach(n => {
      n.classList.add('dimmed');
    });
    targetNode.classList.remove('dimmed');
    targetNode.classList.add('selected');

    if (opts.pulse) {
      targetNode.classList.add('pulse-focus');
      setTimeout(() => targetNode.classList.remove('pulse-focus'), 900);
    }

    for (const tr of currentFsm.transitions) {
      const isOut = tr.from === stateId;
      const isIn = tr.to === stateId;
      if (!isOut && !isIn) continue;

      const cls = isOut ? 'next-hl' : 'prev-hl';
      const edgeEl = edgeElsById.get(tr.id);
      if (edgeEl) {
        edgeEl.classList.remove('dimmed');
        edgeEl.classList.add(cls);
        const path = edgeEl.querySelector('.fsm-edge-path');
        if (path) path.setAttribute('marker-end', isOut ? 'url(#arrowNext)' : 'url(#arrowPrev)');
      }
      const lblEl = labelElsById.get(tr.id);
      if (lblEl) {
        lblEl.classList.remove('dimmed');
        lblEl.classList.add(cls);
        if (lblEl.parentNode) lblEl.parentNode.appendChild(lblEl);
      }

      if (isOut && tr.to !== stateId) {
        const nextSt = stateElsById.get(tr.to);
        if (nextSt) {
          nextSt.classList.remove('dimmed');
          nextSt.classList.add('next-hl');
        }
      }
      if (isIn && tr.from !== stateId) {
        const prevSt = stateElsById.get(tr.from);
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

    // Sync state highlight in the table
    if (tableBody) {
      let firstMatch = null;
      tableBody.querySelectorAll('tr[data-from]').forEach(row => {
        const f = row.getAttribute('data-from');
        const t = row.getAttribute('data-to');
        if (f === stateId || t === stateId) {
          row.classList.add('state-related');
          if (!firstMatch && f === stateId) firstMatch = row;
        }
      });
      tableBody.querySelectorAll('.fsm-table-state-chip').forEach(chip => {
        if (chip.getAttribute('data-state') === stateId) chip.classList.add('active');
      });
      if (firstMatch && !opts.fromTable) {
        firstMatch.scrollIntoView({ block: 'nearest' });
      }
    }

    if (opts.panTo && currentLayout && currentLayout.positions && currentLayout.positions[stateId]) {
      const r = currentLayout.positions[stateId];
      panToPoint(r.x + r.w / 2, r.y + r.h / 2, 0.72);
    }

    if (opts.jumpSource) {
      const st = currentFsm.states.find(s => s.id === stateId);
      const loc = st && (st.caseLoc || st.defLoc);
      if (loc) vscode.postMessage({ type: 'goToSource', loc, label: st.name });
    }

    updateInspector();
  }

  function selectTransition(trId, opts = {}) {
    clearSelection();
    if (!currentFsm) return;
    const tr = currentFsm.transitions.find(t => t.id === trId);
    if (!tr) return;

    selectedKind = 'transition';
    selectedId = trId;
    svg.classList.add('has-selection');

    viewport.querySelectorAll('.fsm-state, .fsm-edge, .fsm-edge-label, .fsm-reset-group').forEach(n => {
      n.classList.add('dimmed');
    });
    const edgeEl = edgeElsById.get(trId);
    if (edgeEl) {
      edgeEl.classList.remove('dimmed');
      edgeEl.classList.add('selected');
      const path = edgeEl.querySelector('.fsm-edge-path');
      if (path) path.setAttribute('marker-end', 'url(#arrowSelected)');
    }
    const lblEl = labelElsById.get(trId);
    if (lblEl) {
      lblEl.classList.remove('dimmed');
      lblEl.classList.add('selected');
      if (lblEl.parentNode) lblEl.parentNode.appendChild(lblEl);
    }
    const fromEl = stateElsById.get(tr.from);
    if (fromEl) {
      fromEl.classList.remove('dimmed');
      fromEl.classList.add('prev-hl');
    }
    const toEl = stateElsById.get(tr.to);
    if (toEl) {
      toEl.classList.remove('dimmed');
      toEl.classList.add('next-hl');
    }

    if (tableBody) {
      const row = tableBody.querySelector(`tr[data-id="${CSS.escape(trId)}"]`);
      if (row) {
        row.classList.add('selected');
        if (!opts.fromTable) row.scrollIntoView({ block: 'nearest' });
      }
    }

    if (opts.panTo && edgeCentersById.has(trId)) {
      const pt = edgeCentersById.get(trId);
      panToPoint(pt.x, pt.y, 0.7);
    }

    if (opts.jumpSource && tr.loc) {
      vscode.postMessage({ type: 'goToSource', loc: tr.loc, label: `${tr.from} → ${tr.to}` });
    }

    updateInspector();
  }

  function renderTransitionsTable() {
    if (!tableDrawer || !tableBody) return;
    tableDrawer.classList.toggle('hidden', !tableOpen);
    if (!tableOpen || !currentFsm) return;

    tableBody.innerHTML = '';
    const q = filterQuery.trim().toLowerCase();
    const visibleTrans = currentFsm.transitions.filter(t => {
      if (!showSelfLoops && t.isSelfLoop) return false;
      if (!q) return true;
      return (
        t.from.toLowerCase().includes(q) ||
        t.to.toLowerCase().includes(q) ||
        (t.condition || '').toLowerCase().includes(q) ||
        (t.comment || '').toLowerCase().includes(q)
      );
    });

    if (visibleTrans.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'fsm-table-empty';
      td.textContent = q ? `No transitions match "${filterQuery}".` : 'No transitions to display.';
      tr.appendChild(td);
      tableBody.appendChild(tr);
      return;
    }

    const makeStateChip = (stateName) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fsm-table-state-chip';
      btn.setAttribute('data-state', stateName);
      btn.textContent = stateName;
      btn.title = `Focus ${stateName} in diagram, show only its conditions, and jump to code`;
      if (selectedKind === 'state' && selectedId === stateName) btn.classList.add('active');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectState(stateName, { panTo: true, pulse: true, jumpSource: true, fromTable: true });
      });
      return btn;
    };

    for (const tr of visibleTrans) {
      const row = document.createElement('tr');
      row.setAttribute('data-id', tr.id);
      row.setAttribute('data-from', tr.from);
      row.setAttribute('data-to', tr.to);
      if (selectedKind === 'transition' && selectedId === tr.id) row.classList.add('selected');
      if (selectedKind === 'state' && (tr.from === selectedId || tr.to === selectedId)) {
        row.classList.add('state-related');
      }

      const tdFrom = document.createElement('td');
      tdFrom.className = 'fsm-table-state';
      tdFrom.appendChild(makeStateChip(tr.from));

      const tdTo = document.createElement('td');
      tdTo.className = 'fsm-table-state';
      tdTo.appendChild(makeStateChip(tr.to));

      const tdCond = document.createElement('td');
      tdCond.className = 'fsm-table-cond';
      tdCond.textContent = tr.condition || '—';
      if (tr.comment) tdCond.title = `// ${tr.comment}`;

      const tdLine = document.createElement('td');
      tdLine.className = 'num';
      tdLine.textContent = tr.loc ? `:${tr.loc.startLine}` : '';

      row.appendChild(tdFrom);
      row.appendChild(tdTo);
      row.appendChild(tdCond);
      row.appendChild(tdLine);

      row.addEventListener('mouseenter', () => setEdgeHovered(tr.id, true));
      row.addEventListener('mouseleave', () => setEdgeHovered(tr.id, false));
      row.addEventListener('click', () => {
        selectTransition(tr.id, { panTo: true, jumpSource: true, fromTable: true });
      });

      tableBody.appendChild(row);
    }
  }

  function autoSizeTableDrawer(fsm) {
    if (!tableDrawer || !fsm || userResizedTable) return;
    const trans = fsm.transitions || [];
    const maxFromLen = trans.reduce((m, t) => Math.max(m, (t.from || '').length), 4);
    const maxToLen = trans.reduce((m, t) => Math.max(m, (t.to || '').length), 4);
    let maxCondToken = 16;
    let maxCondLen = 16;
    for (const t of trans) {
      const c = String(t.condition || '');
      if (c.length > maxCondLen) maxCondLen = c.length;
      for (const tok of c.split(/\s+/)) {
        if (tok.length > maxCondToken) maxCondToken = tok.length;
      }
    }
    const fromW = Math.round(maxFromLen * 6.8 + 30);
    const toW = Math.round(maxToLen * 6.8 + 30);
    const lineW = 54;
    const targetCondChars = Math.min(44, Math.max(28, maxCondToken + 4, Math.ceil(Math.min(maxCondLen, 42))));
    const condW = Math.round(targetCondChars * 6.8 + 20);
    const desired = fromW + toW + condW + lineW + 24;
    const canvasW = canvasWrap ? canvasWrap.getBoundingClientRect().width : 1200;
    const maxAllowed = Math.max(460, Math.min(760, Math.floor((canvasW || 1200) * 0.56)));
    const finalW = Math.max(420, Math.min(desired, maxAllowed));
    tableDrawer.style.width = `${finalW}px`;
  }

  function renderFsm(fsm, layout, dir) {
    currentFsm = fsm;
    currentLayout = layout;
    if (dir) rankdir = dir;
    selectedKind = null;
    selectedId = null;
    hoveredEdgeId = null;
    edgeElsById.clear();
    labelElsById.clear();
    stateElsById.clear();
    edgeCentersById.clear();

    ensureMarkers();
    viewport.innerHTML = '';
    svg.classList.remove('has-selection');
    svg.classList.toggle('hover-only-labels', hoverOnlyLabels);

    const pairTag = fsm.nextStateVar ? ` / ${fsm.nextStateVar}` : '';
    titleBadge.textContent = `${fsm.moduleName}.${fsm.stateVar}${pairTag} (${fsm.language.toUpperCase()})`;
    btnDir.textContent = `Dir: ${rankdir}`;
    btnConds.classList.toggle('active-toggle', showConditions);
    if (btnHoverLabels) btnHoverLabels.classList.toggle('active-toggle', hoverOnlyLabels);
    btnComments.classList.toggle('active-toggle', showComments);
    btnSelfLoops.classList.toggle('active-toggle', showSelfLoops);
    btnTable.classList.toggle('active-toggle', tableOpen);

    // Three explicit Z-layers: wires -> state bubbles -> signal labels (never covered by bubbles)
    const edgesLayer = el('g', { id: 'fsmEdgesLayer' }, viewport);
    const nodesLayer = el('g', { id: 'fsmNodesLayer' }, viewport);
    const labelsLayer = el('g', { id: 'fsmLabelsLayer' }, viewport);
    const positions = (layout && layout.positions) || {};

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const expandBounds = (x1, y1, x2, y2) => {
      if (x1 < minX) minX = x1;
      if (y1 < minY) minY = y1;
      if (x2 > maxX) maxX = x2;
      if (y2 > maxY) maxY = y2;
    };

    // Collect all state bounding boxes for label collision avoidance
    const stateRects = [];
    for (const st of fsm.states) {
      const r = positions[st.id];
      if (!r) continue;
      stateRects.push(r);
      expandBounds(r.x - 16, r.y - 16, r.x + r.w + 16, r.y + r.h + 16);
    }

    // 1. Reset entry arrow
    if (fsm.resetState && positions[fsm.resetState]) {
      const dstRect = positions[fsm.resetState];
      const rstPos = positions.__rst || {
        x: rankdir === 'TB' ? dstRect.x + dstRect.w / 2 - 8 : dstRect.x - 64,
        y: rankdir === 'TB' ? dstRect.y - 64 : dstRect.y + dstRect.h / 2 - 8,
        w: 16,
        h: 16
      };
      const rx = rstPos.x + rstPos.w / 2;
      const ry = rstPos.y + rstPos.h / 2;
      const endPt = rectEdgePoint(dstRect, rx, ry, 3);
      expandBounds(rx - 22, ry - 24, rx + 22, ry + 22);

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

    // 2. Group transitions so parallel, bidirectional, and self-loop arcs fan out cleanly
    const visibleTrans = fsm.transitions.filter(t => showSelfLoops || !t.isSelfLoop);
    const pairBuckets = new Map();
    const hasReverse = new Set();
    for (const tr of visibleTrans) {
      const k = `${tr.from}->${tr.to}`;
      if (!pairBuckets.has(k)) pairBuckets.set(k, []);
      pairBuckets.get(k).push(tr);
      hasReverse.add(k);
    }

    const labelPlacements = [];

    for (const [, group] of pairBuckets.entries()) {
      const total = group.length;
      group.forEach((tr, idx) => {
        const srcRect = positions[tr.from];
        const dstRect = positions[tr.to];
        if (!srcRect || !dstRect) return;

        const g = el('g', {
          class: 'fsm-edge' + (tr.isUnresolved ? ' unresolved' : '') + (tr.isDefault ? ' default-edge' : ''),
          'data-id': tr.id
        }, edgesLayer);
        edgeElsById.set(tr.id, g);
        el('title', {}, g).textContent = `${tr.from} → ${tr.to}${tr.condition ? ' [' + tr.condition + ']' : ''}${tr.comment ? ' // ' + tr.comment : ''}`;

        let d = '';
        let anchorX = 0;
        let anchorY = 0;
        let initLblX = 0;
        let initLblY = 0;

        if (tr.isSelfLoop) {
          // Fan multiple self-loops radially around the top/top-left/top-right of the bubble
          const cx = srcRect.x + srcRect.w / 2;
          const cy = srcRect.y + srcRect.h / 2;
          const baseAngle = -Math.PI / 2;
          const span = Math.min(Math.PI * 0.95, Math.max(0.45, (total - 1) * 0.42));
          const theta = total === 1 ? baseAngle : baseAngle - span / 2 + (idx / (total - 1)) * span;
          const ux = Math.cos(theta);
          const uy = Math.sin(theta);
          const txu = -uy;
          const tyu = ux;

          const startPt = rectEdgePoint(srcRect, cx + (ux - txu * 0.45) * 90, cy + (uy - tyu * 0.45) * 90, 1);
          const endPt = rectEdgePoint(srcRect, cx + (ux + txu * 0.45) * 90, cy + (uy + tyu * 0.45) * 90, 3);
          const loopReach = 62 + (idx % 2) * 26 + Math.floor(idx / 2) * 24;
          const spread = 34 + (idx % 2) * 10;

          const c1x = startPt.x + ux * loopReach - txu * spread;
          const c1y = startPt.y + uy * loopReach - tyu * spread;
          const c2x = endPt.x + ux * loopReach + txu * spread;
          const c2y = endPt.y + uy * loopReach + tyu * spread;

          d = `M ${startPt.x.toFixed(1)} ${startPt.y.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${endPt.x.toFixed(1)} ${endPt.y.toFixed(1)}`;
          // Cubic Bezier apex at t = 0.5
          anchorX = 0.125 * startPt.x + 0.375 * c1x + 0.375 * c2x + 0.125 * endPt.x;
          anchorY = 0.125 * startPt.y + 0.375 * c1y + 0.375 * c2y + 0.125 * endPt.y;
          initLblX = anchorX + ux * 28;
          initLblY = anchorY + uy * 26;
          expandBounds(anchorX - 30, anchorY - 30, anchorX + 30, anchorY + 30);
        } else {
          const sx0 = srcRect.x + srcRect.w / 2;
          const sy0 = srcRect.y + srcRect.h / 2;
          const dx0 = dstRect.x + dstRect.w / 2;
          const dy0 = dstRect.y + dstRect.h / 2;
          const vx = dx0 - sx0;
          const vy = dy0 - sy0;
          const dist = Math.max(1, Math.hypot(vx, vy));
          const nx = -vy / dist;
          const ny = vx / dist;

          const revExists = hasReverse.has(`${tr.to}->${tr.from}`);
          const baseCurve = revExists ? 48 : 0;
          const spread = total > 1 ? (idx - (total - 1) / 2) * 44 : 0;
          const bend = baseCurve + spread;

          const ctrlX = (sx0 + dx0) / 2 + nx * bend;
          const ctrlY = (sy0 + dy0) / 2 + ny * bend;

          const startPt = rectEdgePoint(srcRect, ctrlX, ctrlY, 2);
          const endPt = rectEdgePoint(dstRect, ctrlX, ctrlY, 4);
          d = `M ${startPt.x.toFixed(1)} ${startPt.y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${endPt.x.toFixed(1)} ${endPt.y.toFixed(1)}`;

          // Stagger label anchor along opposing bidirectional edges so they don't share the midpoint
          const t = revExists ? (tr.from < tr.to ? 0.38 : 0.62) : 0.5;
          const omt = 1 - t;
          anchorX = omt * omt * startPt.x + 2 * omt * t * ctrlX + t * t * endPt.x;
          anchorY = omt * omt * startPt.y + 2 * omt * t * ctrlY + t * t * endPt.y;
          const normalNudge = revExists ? 16 : (total > 1 ? 12 : 0);
          initLblX = anchorX + nx * normalNudge;
          initLblY = anchorY + ny * normalNudge;
        }

        edgeCentersById.set(tr.id, { x: anchorX, y: anchorY });

        const baseMarker = tr.isUnresolved ? 'url(#arrowUnresolved)' : 'url(#arrowDefault)';
        el('path', { class: 'fsm-edge-hit', d }, g);
        el('path', {
          class: 'fsm-edge-path' + (tr.isUnresolved ? ' dashed' : ''),
          d,
          'marker-end': baseMarker,
          'data-base-marker': baseMarker
        }, g);

        const labelItems = buildEdgeLabelLines(tr);
        if (labelItems.length > 0) {
          const { bw, bh } = measureLabelBox(labelItems);
          labelPlacements.push({
            tr,
            labelItems,
            anchorX,
            anchorY,
            x: initLblX,
            y: initLblY,
            bw,
            bh
          });
        }

        g.addEventListener('mouseenter', () => setEdgeHovered(tr.id, true));
        g.addEventListener('mouseleave', () => setEdgeHovered(tr.id, false));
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

    // Resolve 2D overlaps among all labels and state bubbles
    if (labelPlacements.length > 0) {
      resolveLabelCollisions(labelPlacements, stateRects);
    }

    // Render resolved labels into the top-most #fsmLabelsLayer
    for (const lp of labelPlacements) {
      const lg = el('g', {
        class: 'fsm-edge-label',
        'data-id': lp.tr.id
      }, labelsLayer);
      labelElsById.set(lp.tr.id, lg);

      const distMoved = Math.hypot(lp.x - lp.anchorX, lp.y - lp.anchorY);
      if (distMoved > 14) {
        const edgePt = rectEdgePoint(
          { x: lp.x - lp.bw / 2, y: lp.y - lp.bh / 2, w: lp.bw, h: lp.bh },
          lp.anchorX,
          lp.anchorY,
          0
        );
        el('line', {
          class: 'fsm-label-leader',
          x1: lp.anchorX.toFixed(1),
          y1: lp.anchorY.toFixed(1),
          x2: edgePt.x.toFixed(1),
          y2: edgePt.y.toFixed(1)
        }, lg);
      }

      const lineH = 12.5;
      el('rect', {
        class: 'fsm-edge-label-bg',
        x: (lp.x - lp.bw / 2).toFixed(1),
        y: (lp.y - lp.bh / 2).toFixed(1),
        width: lp.bw.toFixed(1),
        height: lp.bh.toFixed(1),
        rx: 4
      }, lg);

      lp.labelItems.forEach((it, idx) => {
        const t = el('text', {
          class: 'fsm-edge-label-text' + (it.isComment ? ' comment' : ''),
          x: lp.x.toFixed(1),
          y: (lp.y - lp.bh / 2 + 13 + idx * lineH).toFixed(1),
          'text-anchor': 'middle'
        }, lg);
        t.textContent = it.text;
      });

      expandBounds(lp.x - lp.bw / 2 - 12, lp.y - lp.bh / 2 - 12, lp.x + lp.bw / 2 + 12, lp.y + lp.bh / 2 + 12);

      lg.addEventListener('mouseenter', () => setEdgeHovered(lp.tr.id, true));
      lg.addEventListener('mouseleave', () => setEdgeHovered(lp.tr.id, false));
      lg.addEventListener('click', (e) => {
        e.stopPropagation();
        selectTransition(lp.tr.id);
      });
      lg.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        if (lp.tr.loc) vscode.postMessage({ type: 'goToSource', loc: lp.tr.loc, label: `${lp.tr.from} → ${lp.tr.to}` });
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
      stateElsById.set(st.id, g);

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

    if (Number.isFinite(minX) && Number.isFinite(maxX)) {
      contentBounds = {
        minX: minX - 24,
        minY: minY - 24,
        width: Math.max(200, maxX - minX + 48),
        height: Math.max(160, maxY - minY + 48)
      };
    } else {
      contentBounds = { minX: 0, minY: 0, width: layout.width, height: layout.height };
    }

    autoSizeTableDrawer(fsm);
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
    scheduleTransform({ interacting: true });
  });

  window.addEventListener('mouseup', () => {
    isDragging = false;
    canvasWrap.classList.remove('dragging');
  });

  svg.addEventListener('click', () => clearSelection());
  svg.addEventListener('mouseleave', () => clearHover());
  if (tableBody) tableBody.addEventListener('mouseleave', () => clearHover());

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
    scheduleTransform({ interacting: true });
  }, { passive: false });

  if (tableDrawer) {
    ['mousedown', 'wheel', 'click'].forEach(ev => {
      tableDrawer.addEventListener(ev, e => e.stopPropagation());
    });
  }

  if (tableResizer && tableDrawer) {
    tableResizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      isResizingTable = true;
      userResizedTable = true;
      tableDrawer.classList.add('resizing');
      document.body.style.cursor = 'ew-resize';
    });
    window.addEventListener('mousemove', (e) => {
      if (!isResizingTable) return;
      const wrapRect = canvasWrap.getBoundingClientRect();
      const newW = Math.round(wrapRect.right - e.clientX);
      const maxW = Math.max(420, Math.floor(wrapRect.width * 0.82));
      const clamped = Math.max(360, Math.min(maxW, newW));
      tableDrawer.style.width = `${clamped}px`;
    });
    window.addEventListener('mouseup', () => {
      if (!isResizingTable) return;
      isResizingTable = false;
      tableDrawer.classList.remove('resizing');
      document.body.style.cursor = '';
    });
  }

  if (tableFilter) {
    tableFilter.addEventListener('input', (e) => {
      filterQuery = e.target.value || '';
      renderTransitionsTable();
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
  if (btnHoverLabels) {
    btnHoverLabels.addEventListener('click', () => {
      hoverOnlyLabels = !hoverOnlyLabels;
      btnHoverLabels.classList.toggle('active-toggle', hoverOnlyLabels);
      svg.classList.toggle('hover-only-labels', hoverOnlyLabels);
    });
  }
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
    const cx = usableCanvasWidth() / 2, cy = rect.height / 2;
    const ns = Math.min(4, scale * 1.25);
    tx = cx - (cx - tx) * (ns / scale);
    ty = cy - (cy - ty) * (ns / scale);
    scale = ns;
    scheduleTransform();
  });
  document.getElementById('btnFsmZoomOut').addEventListener('click', () => {
    const rect = canvasWrap.getBoundingClientRect();
    const cx = usableCanvasWidth() / 2, cy = rect.height / 2;
    const ns = Math.max(0.08, scale / 1.25);
    tx = cx - (cx - tx) * (ns / scale);
    ty = cy - (cy - ty) * (ns / scale);
    scale = ns;
    scheduleTransform();
  });
  document.getElementById('btnFsmReload').addEventListener('click', () => {
    vscode.postMessage({ type: 'reloadFsm', rankdir });
  });
  document.getElementById('btnFsmExport').addEventListener('click', () => {
    if (!currentLayout) return;
    const b = contentBounds || { minX: 0, minY: 0, width: currentLayout.width, height: currentLayout.height };
    const clone = svg.cloneNode(true);
    clone.classList.remove('interacting');
    clone.setAttribute('viewBox', `${Math.floor(b.minX)} ${Math.floor(b.minY)} ${Math.ceil(b.width)} ${Math.ceil(b.height)}`);
    clone.setAttribute('width', String(Math.ceil(b.width)));
    clone.setAttribute('height', String(Math.ceil(b.height)));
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
