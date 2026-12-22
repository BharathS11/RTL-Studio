/**
 * Wire routing and label placement for the schematic viewer. Plain functions without
 * DOM access, so they can be unit-tested in Node.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ArchRouter = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const CLEARANCE = 8;   // free space kept around blocks
  const STUB = 18;       // straight run out of / into a pin; clears a stack's 8px offset
  const TRACK = 10;      // distance between parallel lines
  const SPACING = 18;    // lines of different signals keep this far apart where there is room
  // Places to try along a run, from the middle outwards.
  const LABEL_SPOTS = Array.from({ length: 33 }, (_, i) => 0.5 + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 0.03);
  const MAX_CELLS = 400000;

  /** Grid coordinates from min to max that include every value in `fixed`. */
  function gridLines(fixed, min, max, pitch) {
    const base = [...new Set([min, max, ...fixed].map(v => Math.round(v * 2) / 2))].sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < base.length; i++) {
      out.push(base[i]);
      if (i + 1 === base.length) break;
      const n = Math.floor((base[i + 1] - base[i]) / pitch);
      for (let k = 1; k < n; k++) out.push(base[i] + (k * (base[i + 1] - base[i])) / n);
    }
    return out;
  }

  function nearest(list, v) {
    let lo = 0, hi = list.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (list[mid] <= v) lo = mid; else hi = mid;
    }
    return Math.abs(list[lo] - v) <= Math.abs(list[hi] - v) ? lo : hi;
  }

  /** Binary min-heap of integers ordered by a parallel priority. */
  function makeHeap() {
    const ids = [], pri = [];
    return {
      get size() { return ids.length; },
      push(id, p) {
        let i = ids.length;
        while (i > 0) {
          const up = (i - 1) >> 1;
          if (pri[up] <= p) break;
          ids[i] = ids[up]; pri[i] = pri[up]; i = up;
        }
        ids[i] = id; pri[i] = p;
      },
      pop() {
        const top = ids[0], id = ids.pop(), p = pri.pop(), n = ids.length;
        if (n > 0) {
          let i = 0;
          for (;;) {
            let c = 2 * i + 1;
            if (c >= n) break;
            if (c + 1 < n && pri[c + 1] < pri[c]) c++;
            if (pri[c] >= p) break;
            ids[i] = ids[c]; pri[i] = pri[c]; i = c;
          }
          ids[i] = id; pri[i] = p;
        }
        return top;
      }
    };
  }

  /** Where a wire meets the grid: beside the pin, on the side the pin faces. */
  const stubX = (pin, usual) => pin.x + (pin.side === 'left' ? -STUB : pin.side === 'right' ? STUB : usual);

  /**
   * Route connections around blocks with right-angled lines.
   * @param {Array<{x,y,w,h}>} rects obstacles
   * @param {Array<{key:string, net:string, from:{x,y,side}, to:{x,y,side}}>} wires `side`
   *   is where the pin faces (default: right for `from`, left for `to`); wires of one `net` may share tracks
   * @returns {Map<string, Array<[number, number]>>|null} corner points by key; a wire that
   *   cannot be routed is left out, and null means the diagram is too large
   */
  function routeAll(rects, wires) {
    if (!wires.length) return new Map();
    const xsFixed = [], ysFixed = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of rects) {
      minX = Math.min(minX, r.x); maxX = Math.max(maxX, r.x + r.w);
      minY = Math.min(minY, r.y); maxY = Math.max(maxY, r.y + r.h);
    }
    for (const w of wires) {
      xsFixed.push(stubX(w.from, STUB), stubX(w.to, -STUB));
      ysFixed.push(w.from.y, w.to.y);
    }
    const pad = 80;
    let pitch = TRACK, xs, ys;
    for (;;) {
      xs = gridLines(xsFixed, minX - pad, maxX + pad, pitch);
      ys = gridLines(ysFixed, minY - pad, maxY + pad, pitch);
      if (xs.length * ys.length <= MAX_CELLS) break;
      pitch *= 1.5;
      if (pitch > 60) return null;
    }
    const W = xs.length, H = ys.length, N = W * H;

    const blocked = new Uint8Array(N);
    for (const r of rects) {
      for (let y = 0; y < H; y++) {
        if (ys[y] <= r.y - CLEARANCE || ys[y] >= r.y + r.h + CLEARANCE) continue;
        for (let x = 0; x < W; x++) {
          if (xs[x] > r.x - CLEARANCE && xs[x] < r.x + r.w + CLEARANCE) blocked[y * W + x] = 1;
        }
      }
    }

    // Net number + 1 using each grid point, per direction; -1 when several nets do.
    const used = [new Int32Array(N), new Int32Array(N)]; // 0 horizontal, 1 vertical
    const mark = (dir, i, net) => { used[dir][i] = used[dir][i] === 0 || used[dir][i] === net ? net : -1; };
    const netNo = new Map();
    const result = new Map();
    const dist = new Float64Array(N * 2);
    const prev = new Int32Array(N * 2);

    // Cost of running along `dir` through point i: stay off other nets' tracks and the
    // ones right beside them, and join the net's own.
    const trackCost = (dir, i, net) => {
      const own = used[dir][i];
      if (own === net) return -0.6;
      let c = own !== 0 ? 60 : 0;
      const list = dir === 0 ? ys : xs, step = dir === 0 ? W : 1;
      const k = dir === 0 ? Math.floor(i / W) : i % W;
      for (const way of [-1, 1]) {
        for (let n = 1; k + way * n >= 0 && k + way * n < list.length; n++) {
          const gap = Math.abs(list[k + way * n] - list[k]);
          if (gap >= SPACING - 0.5) break;
          const other = used[dir][i + way * n * step];
          if (other === 0 || other === net) continue;
          c += gap < 7 ? 15 : 6 * (1 - gap / SPACING) + 1;
          break;
        }
      }
      const cross = used[1 - dir][i];
      if (cross !== 0 && cross !== net) c += 1.5;
      return c;
    };

    // Short connections first: they have the fewest alternatives.
    const order = [...wires].sort((a, b) =>
      (Math.abs(a.to.x - a.from.x) + Math.abs(a.to.y - a.from.y)) - (Math.abs(b.to.x - b.from.x) + Math.abs(b.to.y - b.from.y)));

    for (const w of order) {
      if (!netNo.has(w.net)) netNo.set(w.net, netNo.size + 1);
      const net = netNo.get(w.net);
      const start = nearest(ys, w.from.y) * W + nearest(xs, stubX(w.from, STUB));
      const goal = nearest(ys, w.to.y) * W + nearest(xs, stubX(w.to, -STUB));
      if (blocked[start] || blocked[goal]) continue;
      const gx = xs[goal % W], gy = ys[Math.floor(goal / W)];

      dist.fill(Infinity);
      prev.fill(-1);
      const heap = makeHeap();
      dist[start * 2] = 0;
      heap.push(start * 2, 0);
      const BEND = 4;
      const done = new Uint8Array(N * 2);
      let end = -1;
      while (heap.size) {
        const s = heap.pop();
        if (done[s]) continue;
        done[s] = 1;
        const i = s >> 1, dir = s & 1;
        if (i === goal && dir === 0) { end = s; break; }
        const x = i % W, y = (i - x) / W;
        const go = (nx, ny, nd) => {
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
          const j = ny * W + nx;
          if (blocked[j]) return;
          const t = j * 2 + nd;
          if (done[t]) return;
          const len = (Math.abs(xs[nx] - xs[x]) + Math.abs(ys[ny] - ys[y])) / TRACK;
          const d = dist[s] + len * (1 + trackCost(nd, j, net)) + (nd !== dir ? BEND : 0);
          if (d < dist[t]) {
            dist[t] = d; prev[t] = s;
            heap.push(t, d + 0.4 * (Math.abs(xs[nx] - gx) + Math.abs(ys[ny] - gy)) / TRACK);
          }
        };
        go(x + 1, y, 0); go(x - 1, y, 0); go(x, y + 1, 1); go(x, y - 1, 1);
        // Turn on the spot, so the last run into a pin is always horizontal.
        const turned = s ^ 1;
        if (!done[turned] && dist[s] + BEND < dist[turned]) {
          dist[turned] = dist[s] + BEND; prev[turned] = s;
          heap.push(turned, dist[turned] + 0.4 * (Math.abs(xs[x] - gx) + Math.abs(ys[y] - gy)) / TRACK);
        }
      }
      if (end < 0) continue;

      const pts = [];
      for (let s = end; s >= 0; s = prev[s]) {
        const i = s >> 1;
        pts.push([xs[i % W], ys[Math.floor(i / W)]]);
        mark(s & 1, i, net);
        if (prev[s] >= 0) mark(s & 1, prev[s] >> 1, net);
      }
      pts.reverse();
      pts[0][1] = w.from.y;
      pts[pts.length - 1][1] = w.to.y;
      result.set(w.key, simplify([[w.from.x, w.from.y], ...pts, [w.to.x, w.to.y]]));
    }
    return result;
  }

  /** Drop repeated points and points in the middle of a straight run. */
  function simplify(pts) {
    const out = [];
    for (const p of pts) {
      const a = out[out.length - 1], b = out[out.length - 2];
      if (a && Math.abs(a[0] - p[0]) < 0.6 && Math.abs(a[1] - p[1]) < 0.6) continue;
      if (b && ((Math.abs(b[0] - a[0]) < 0.6 && Math.abs(a[0] - p[0]) < 0.6) || (Math.abs(b[1] - a[1]) < 0.6 && Math.abs(a[1] - p[1]) < 0.6))) out.pop();
      out.push(p);
    }
    return out;
  }

  /**
   * Give every net leaving or entering a port flag its own line. Fans the wire ends of
   * one port out over its height, in the order of their far ends.
   * @param {Array} wires as for routeAll, with `portH` on ends that are port flags
   */
  function fanOut(wires) {
    const ends = new Map();
    for (const w of wires) {
      for (const [end, far] of [[w.from, w.to], [w.to, w.from]]) {
        if (!end.portH) continue;
        const id = `${end.x}|${end.y}`;
        if (!ends.has(id)) ends.set(id, new Map());
        const nets = ends.get(id);
        if (!nets.has(w.net)) nets.set(w.net, { farY: far.y, list: [] });
        nets.get(w.net).list.push(end);
      }
    }
    for (const nets of ends.values()) {
      const groups = [...nets.values()].sort((a, b) => a.farY - b.farY);
      if (groups.length < 2) continue;
      groups.forEach(({ list }, i) => {
        for (const end of list) {
          const half = end.portH / 2;
          const off = (i / (groups.length - 1) - 0.5) * Math.min(end.portH - 6, (groups.length - 1) * 8);
          // The flag narrows to a 9px tip, so lines off its centre start further in.
          end.x += (end.side === 'left' ? 1 : -1) * (Math.abs(off) / half) * 9;
          end.y += off;
        }
      });
    }
  }

  /**
   * Route a full schematic, where blocks stand in columns. Vertical runs stay in the gaps
   * between columns and a wire crosses a column only between two blocks, so no wire passes
   * behind a block. Each net is one branching line. Near-linear, unlike routeAll.
   * @param {Map<string, {x,y,w,h}>} rects blocks by id
   * @param {Array<{id:string, from:{node,x,y,side}, sinks:Array<{node,x,y,side}>}>} nets
   * @returns {{wires: Map<string, {segments: Array<[[number, number], [number, number]]>, dots: Array<[number, number]>}>, shifts: Map<string, number>}}
   *   wires by net id, and how far each block has to move right to make room for them
   */
  function routeColumns(rects, nets) {
    // Columns are the groups of blocks whose horizontal extents overlap.
    const columns = [];
    const columnOf = new Map();
    for (const [id, r] of [...rects].sort((p, q) => p[1].x - q[1].x)) {
      let c = columns[columns.length - 1];
      if (!c || r.x >= c.right) columns.push(c = { left: r.x, right: r.x + r.w, blocks: [], taken: new Set() });
      c.right = Math.max(c.right, r.x + r.w);
      c.blocks.push([r.y - 5, r.y + r.h + 5]);
      columnOf.set(id, columns.length - 1);
    }
    for (const c of columns) {
      // Merge into the stretches a wire cannot cross.
      c.walls = [];
      for (const [top, bottom] of c.blocks.sort((p, q) => p[0] - q[0])) {
        const last = c.walls[c.walls.length - 1];
        if (last && top <= last[1]) last[1] = Math.max(last[1], bottom);
        else c.walls.push([top, bottom]);
      }
    }

    const PASS = 6; // distance between wires crossing a column side by side
    const wallAt = (c, y) => {
      let lo = 0, hi = c.walls.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (y < c.walls[mid][0]) hi = mid - 1;
        else if (y > c.walls[mid][1]) lo = mid + 1;
        else return mid;
      }
      return -1;
    };
    /** Free height nearest to `y` for crossing column `c`. */
    const crossing = (c, y) => {
      const isTaken = v => { const k = Math.round(v / PASS); return c.taken.has(k); };
      const search = (dir) => {
        let v = y;
        for (;;) {
          const wall = wallAt(c, v);
          if (wall >= 0) v = dir < 0 ? c.walls[wall][0] - 0.5 : c.walls[wall][1] + 0.5;
          else if (isTaken(v)) v += dir * PASS;
          else return v;
        }
      };
      const up = search(-1), down = search(1);
      const best = y - up <= down - y ? up : down;
      c.taken.add(Math.round(best / PASS));
      return best;
    };

    // Gap g lies left of column g; pins on the left of a block open into it.
    const gapOf = pin => columnOf.get(pin.node) + (pin.side === 'right' ? 1 : 0);
    const gaps = Array.from({ length: columns.length + 1 }, () => []);
    const plans = [];
    const span = n => { const g = [n.from, ...n.sinks].map(gapOf); return Math.max(...g.slice(0, 2)) - Math.min(...g.slice(0, 2)) + n.sinks.length; };
    for (const net of [...nets].sort((p, q) => span(p) - span(q))) {
      const arms = new Map(); // gap -> [{ y, side, x }], x null where the wire crosses a column
      const add = (g, arm) => { if (!arms.has(g)) arms.set(g, []); arms.get(g).push(arm); };
      const start = gapOf(net.from);
      add(start, { y: net.from.y, side: net.from.side === 'right' ? 'left' : 'right', x: net.from.x, node: net.from.node });
      const byGap = new Map();
      for (const s of net.sinks) {
        const g = gapOf(s);
        const y = s.side === 'bottom' ? s.y + 14 : s.y;
        add(g, { y, side: s.side === 'right' ? 'left' : 'right', x: s.x, node: s.node, tip: s.side === 'bottom' ? s.y : null });
        const e = byGap.get(g) || { min: Infinity, max: -Infinity };
        byGap.set(g, { min: Math.min(e.min, y), max: Math.max(e.max, y) });
      }
      const walk = (dir) => {
        const ahead = [...byGap.keys()].filter(g => (g - start) * dir > 0).sort((p, q) => (p - q) * dir);
        if (!ahead.length) return;
        const last = ahead[ahead.length - 1];
        let y = net.from.y, next = 0;
        for (let g = start; g !== last; g += dir) {
          while ((ahead[next] - g) * dir <= 0) next++;
          // Head straight on, or to the nearest height where the next sinks are.
          const want = byGap.get(ahead[next]);
          const c = dir > 0 ? g : g - 1;
          y = crossing(columns[c], Math.max(want.min, Math.min(want.max, y)));
          add(g, { y, side: dir > 0 ? 'right' : 'left', cross: c });
          add(g + dir, { y, side: dir > 0 ? 'left' : 'right', cross: c });
        }
      };
      walk(1);
      walk(-1);
      const plan = { id: net.id, arms, lanes: new Map() };
      plans.push(plan);
      for (const [g, list] of arms) {
        const ys = list.map(v => v.y);
        const min = Math.min(...ys), max = Math.max(...ys);
        gaps[g].push({ plan, g, min, max, list });
      }
    }

    // Share out the width of each gap; wires that do not meet vertically can use one lane.
    // A gap too narrow for its lanes pushes everything right of it further along.
    const LANE = 8;
    const moved = [];
    let push = 0;
    gaps.forEach((runs, g) => {
      const lanes = [];
      for (const run of runs.filter(r => r.max - r.min > 0.6).sort((p, q) => p.min - q.min)) {
        let k = lanes.findIndex(bottom => bottom + 8 < run.min);
        if (k < 0) k = lanes.push(0) - 1;
        lanes[k] = run.max;
        run.lane = k;
      }
      const needed = lanes.length * LANE + 24;
      const left = g > 0 ? columns[g - 1].right + push : columns[0].left - Math.max(110, needed);
      if (g > 0 && g < columns.length) push += Math.max(0, needed - (columns[g].left - columns[g - 1].right));
      const right = g < columns.length ? columns[g].left + push : left + Math.max(110, needed);
      moved.push(push);
      const step = Math.min(10, (right - left - 20) / Math.max(1, lanes.length));
      const first = (left + right) / 2 - (step * (lanes.length - 1)) / 2;
      for (const run of runs) run.plan.lanes.set(run.g, run.lane === undefined ? (left + right) / 2 : first + run.lane * step);
    });

    const shiftOf = node => moved[columnOf.get(node)];
    const wires = new Map();
    for (const { id, arms, lanes } of plans) {
      const segments = [], dots = [];
      const crossings = new Map();
      for (const [g, list] of arms) {
        const x = lanes.get(g);
        const at = new Map(); // height -> sides with a wire
        for (const v of list) {
          const k = Math.round(v.y * 2);
          if (!at.has(k)) at.set(k, { y: v.y, sides: new Set() });
          at.get(k).sides.add(v.side);
          if (v.cross !== undefined) {
            const other = crossings.get(v.cross);
            if (other) segments.push([[other.x, other.y], [x, v.y]]);
            else crossings.set(v.cross, { x, y: v.y });
            continue;
          }
          const px = v.x + shiftOf(v.node);
          segments.push([[px, v.y], [x, v.y]]);
          if (v.tip !== null && v.tip !== undefined) segments.push([[px, v.y], [px, v.tip]]);
        }
        const ys = [...at.values()].sort((p, q) => p.y - q.y);
        const min = ys[0].y, max = ys[ys.length - 1].y;
        if (max - min > 0.6) segments.push([[x, min], [x, max]]);
        for (const { y, sides } of ys) {
          if (sides.size + (y - min > 0.6 ? 1 : 0) + (max - y > 0.6 ? 1 : 0) > 2) dots.push([x, y]);
        }
      }
      wires.set(id, { segments, dots });
    }
    return { wires, shifts: new Map([...rects.keys()].map(id => [id, shiftOf(id)])) };
  }

  /** SVG path through `pts` with rounded corners. */
  function pathOf(pts, radius = 6) {
    let d = `M ${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [px, py] = pts[i - 1], [x, y] = pts[i], [nx, ny] = pts[i + 1];
      const a = Math.hypot(x - px, y - py) || 1, b = Math.hypot(nx - x, ny - y) || 1;
      const r = Math.min(radius, a / 2, b / 2);
      d += ` L ${x - ((x - px) / a) * r} ${y - ((y - py) / a) * r} Q ${x} ${y} ${x + ((nx - x) / b) * r} ${y + ((ny - y) / b) * r}`;
    }
    const end = pts[pts.length - 1];
    return `${d} L ${end[0]} ${end[1]}`;
  }

  /**
   * The part of `pts` left after the run it shares, from its start, with a line already
   * drawn for the same net. Returns `pts` itself when nothing is shared.
   */
  function branchOf(pts, drawn) {
    let best = pts, bestLen = 0;
    for (const other of drawn) {
      if (Math.abs(other[0][0] - pts[0][0]) > 0.6 || Math.abs(other[0][1] - pts[0][1]) > 0.6) continue;
      let len = 0;
      for (let i = 1; i < Math.min(pts.length, other.length); i++) {
        const [x, y] = pts[i - 1], a = pts[i], b = other[i];
        const la = Math.hypot(a[0] - x, a[1] - y), lb = Math.hypot(b[0] - x, b[1] - y);
        const sameWay = (a[0] - x) * (b[0] - x) + (a[1] - y) * (b[1] - y) > 0.99 * la * lb;
        if (!sameWay) {
          if (len > bestLen) { bestLen = len; best = pts.slice(i - 1); }
          break;
        }
        const run = Math.min(la, lb);
        len += run;
        if (Math.abs(la - lb) > 0.6) {
          const split = [x + ((a[0] - x) / la) * run, y + ((a[1] - y) / la) * run];
          if (len > bestLen) {
            bestLen = len;
            best = la > lb ? [split, ...pts.slice(i)] : pts.slice(i);
          }
          break;
        }
      }
    }
    return best.length > 1 ? best : pts;
  }

  const overlaps = (a, b, gap) =>
    a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;

  /**
   * Find a spot on the wire where a label covers no block, no other label and, if
   * possible, no other wire.
   * @param {Array<Array<[number, number]>>} [others] corner points of the other wires
   * @returns {{x,y,w,h}|null} null when the wire has no free spot
   */
  function placeLabel(pts, w, h, rects, labels, others = []) {
    const segs = [];
    for (let i = 1; i < pts.length; i++) {
      const [x1, y1] = pts[i - 1], [x2, y2] = pts[i];
      segs.push({ x1, y1, x2, y2, len: Math.abs(x2 - x1) + Math.abs(y2 - y1), flat: Math.abs(y2 - y1) < 1 });
    }
    // Horizontal runs long enough to show wire on both sides read best.
    segs.sort((a, b) => Number(b.flat && b.len > w + 12) - Number(a.flat && a.len > w + 12) || b.len - a.len);
    const lines = [];
    for (const o of others) {
      for (let i = 1; i < o.length; i++) {
        const [x1, y1] = o[i - 1], [x2, y2] = o[i];
        lines.push({ x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) });
      }
    }
    let best = null, bestHits = Infinity;
    for (const s of segs) {
      for (const t of LABEL_SPOTS) {
        const box = { x: s.x1 + (s.x2 - s.x1) * t - w / 2, y: s.y1 + (s.y2 - s.y1) * t - h / 2, w, h };
        if (rects.some(r => overlaps(box, r, 3)) || labels.some(l => overlaps(box, l, 3))) continue;
        const hits = lines.filter(l => overlaps(box, l, 1)).length;
        if (hits === 0) return box;
        if (hits < bestHits) { best = box; bestHits = hits; }
      }
    }
    return best;
  }

  return { routeAll, routeColumns, fanOut, branchOf, pathOf, placeLabel };
});
