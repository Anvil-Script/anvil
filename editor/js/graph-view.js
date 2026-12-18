// The graph canvas: draws nodes and wires, pans and zooms, selects, drags
// nodes, and edits inputs in place. It never changes the program itself; it
// reports what the user did and the app turns that into a source edit.

import { h, clamp, richText } from './dom.js';
import { icon } from './icons.js';
import { typeColor, pathKey } from './graph-model.js';
import { layoutGraph, bounds } from './graph-layout.js';
import { highlight } from './highlight.js';
import { SuggestBar } from './suggest.js';

const SVG = 'http://www.w3.org/2000/svg';
const EXEC_X = 20; // execution ports sit this far from a node's left edge
const MIN_K = 0.25;
const MAX_K = 2;

export class GraphView {
  constructor(host, handlers) {
    this.host = host;
    this.on = handlers;
    this.view = { x: 40, y: 40, k: 1 };
    this.offsets = new Map(); // node id -> manual {dx, dy}
    this.selection = null;
    this.graph = null;
    this.byId = new Map();

    this.world = h('div.graph-world');
    this.svg = document.createElementNS(SVG, 'svg');
    this.svg.setAttribute('class', 'wires');
    this.world.append(this.svg);
    this.empty = h('div.graph-empty', { hidden: true });
    this.banner = h('div.graph-banner', { hidden: true });
    this.zoomLabel = h('button.zoom-value', { title: 'Reset zoom', onclick: () => this.zoomTo(1) }, '100%');
    this.zoomBar = h('div.zoom-controls',
      h('button.icon-btn.small', { 'aria-label': 'Zoom out', onclick: () => this.zoomBy(1 / 1.2) }, icon('minus')),
      this.zoomLabel,
      h('button.icon-btn.small', { 'aria-label': 'Zoom in', onclick: () => this.zoomBy(1.2) }, icon('plus')),
    );
    host.tabIndex = 0;
    host.append(this.world, this.empty, this.banner, this.zoomBar);
    this.bind();
  }

  // ---- rendering ----

  setGraph(graph, { refit = false, message = null } = {}) {
    this.graph = graph;
    this.byId = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const el of [...this.world.children]) if (el !== this.svg) el.remove();
    this.world.classList.remove('stale');
    this.banner.hidden = true;

    // 1. build every node, unplaced, so the browser can measure it
    for (const n of graph.nodes) {
      n.el = this.nodeEl(n);
      n.el.style.visibility = 'hidden';
      this.world.append(n.el);
    }
    // 2. measure
    for (const n of graph.nodes) {
      n.w = Math.ceil(n.el.offsetWidth);
      n.h = Math.ceil(n.el.offsetHeight);
      const head = n.el.querySelector('.gnode-head');
      n.headY = head ? head.offsetHeight / 2 : n.h / 2;
      for (const r of n.rows) if (r.el) r.y = r.el.offsetTop + r.el.offsetHeight / 2;
    }
    // 3. place
    layoutGraph(graph);
    for (const n of graph.nodes) {
      const o = this.offsets.get(n.id);
      if (o) {
        n.x += o.dx;
        n.y += o.dy;
      }
      n.el.style.transform = `translate(${n.x}px, ${n.y}px)`;
      n.el.style.visibility = '';
    }
    this.drawWires();
    if (this.selection && !this.byId.has(this.selection.id)) this.selection = null;
    this.paintSelection();
    const only = graph.nodes.length === 1;
    this.empty.hidden = !only;
    if (only) this.empty.textContent = message || 'No statements yet. Press Space to add one.';
    if (refit) this.home();
    else this.applyView();
  }

  /** the source can't be parsed: keep the last graph, dimmed, with the error on top */
  setStale(message) {
    this.world.classList.add('stale');
    this.banner.replaceChildren(icon('error'), h('span', ...richText(message)));
    this.banner.hidden = false;
  }

  nodeEl(n) {
    if (n.kind === 'note') {
      const el = h('div.gnode.note', { dataset: { id: n.id }, title: n.text.length > 60 ? n.text : null }, n.text);
      return el;
    }
    const cls = ['gnode', n.kind, n.compact ? 'compact' : '', n.errors.length ? 'has-error' : ''].filter(Boolean).join('.');
    const head = h('div.gnode-head');
    if (n.glyph && n.kind !== 'expr') head.append(h('span.g-glyph', icon(n.glyph)));
    for (const part of n.title || []) head.append(h('span.' + part.cls.split(' ').join('.'), part.text));
    if (n.typeLabel) head.append(h('span.g-type', n.typeLabel));
    if (n.kind === 'expr') {
      head.style.position = 'relative';
      head.append(h('span.port.out.linked', { style: { '--pc': typeColor(n.outType) } }));
      if (n.outType && !n.title.some((p) => p.cls.includes('g-op'))) {
        // a quiet hint of what comes out
      }
    }
    const body = h('div.gnode-body');
    for (const r of n.rows) {
      r.el = this.rowEl(n, r);
      body.append(r.el);
    }
    const el = h('div.' + cls, { dataset: { id: n.id } }, head);
    if (n.rows.length) el.append(body);
    else if (n.kind !== 'expr') head.style.borderBottom = '0';
    if (n.errors.length) {
      const first = n.errors[0];
      const more = n.errors.length > 1 ? ` (+${n.errors.length - 1} more)` : '';
      el.append(h('div.gnode-error', { title: n.errors.map((d) => d.message + (d.hint ? `\nhelp: ${d.hint}` : '')).join('\n\n') }, icon(first.severity === 'warning' ? 'warning' : 'error'), h('span', ...richText(first.message + more))));
      el.style.maxWidth = '380px';
    }
    if (n.execIn) el.append(h('span.xport.in.linked', { style: { left: `${EXEC_X - 6}px`, marginLeft: '0' } }));
    if (n.execNext) el.append(h('span.xport.next' + (this.hasNext(n) ? '.linked' : ''), { style: { left: `${EXEC_X - 6}px`, marginLeft: '0' } }));
    return el;
  }

  hasNext(n) {
    return this.graph.edges.some((e) => e.kind === 'exec' && e.from === n.id && e.port === 'next');
  }

  rowEl(n, r) {
    if (r.kind === 'sig') {
      return h('div.gnode-row', h('span.r-sig', r.name + ' ', h('span.r-ty', r.type)));
    }
    if (r.kind === 'branch') {
      const linked = r.block && r.block.some((b) => b.kind !== 'note');
      return h('div.gnode-row.out.branch', { dataset: { row: r.id } }, h('span.r-label', { title: r.label }, r.label.length > 28 ? r.label.slice(0, 27) + '…' : r.label), h('span.bport' + (linked ? '.linked' : '')));
    }
    const color = typeColor(r.type);
    const row = h('div.gnode-row.in', { dataset: { row: r.id } }, h('span.port.in' + (r.link || (r.chip && !r.chip.empty) ? '.linked' : ''), { style: { '--pc': color } }));
    if (r.label) row.append(h('span.r-label', r.label));
    if (r.chip) {
      const chip = h('span.chip' + (r.chip.empty ? '.empty' : '') + (r.chip.err ? '.err' : ''), { dataset: { row: r.id }, title: r.chip.err ? r.chip.err.message : r.chip.text.length > 30 ? r.chip.text : '' });
      if (r.chip.empty) chip.textContent = 'value';
      else {
        const inner = h('span');
        inner.innerHTML = highlight(r.chip.text);
        chip.append(inner);
      }
      row.append(chip);
    }
    return row;
  }

  drawWires() {
    const g = this.graph;
    const frag = document.createDocumentFragment();
    for (const e of g.edges) {
      const from = this.byId.get(e.from);
      const to = this.byId.get(e.to);
      if (!from || !to) continue;
      const path = document.createElementNS(SVG, 'path');
      if (e.kind === 'exec') {
        let x1;
        let y1;
        if (e.port === 'next') {
          x1 = from.x + EXEC_X;
          y1 = from.y + from.h;
        } else {
          const row = from.rows.find((r) => r.id === e.port);
          x1 = from.x + from.w;
          y1 = from.y + (row ? row.y : from.headY);
        }
        const x2 = to.x + EXEC_X;
        const y2 = to.y;
        let d;
        if (e.port === 'next' && Math.abs(x1 - x2) < 1) d = `M${x1},${y1 + 4}L${x2},${y2 - 4}`;
        else if (e.port === 'next') {
          const dy = Math.max(24, (y2 - y1) / 2);
          d = `M${x1},${y1 + 4}C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2 - 4}`;
        } else {
          // a branch: out of its port, down a channel beside the node, then into the branch from above,
          // through the gaps the layout leaves free, so it never crosses another node
          const lane = from.rows.filter((r) => r.kind === 'branch').findIndex((r) => r.id === e.port);
          const cx = x1 + 18 + Math.min(lane, 6) * 7;
          d = orthogonal([[x1 + 6, y1], [cx, y1], [cx, y2 - 14], [x2, y2 - 14], [x2, y2 - 4]]);
        }
        path.setAttribute('d', d);
        path.setAttribute('class', 'wire exec');
        path.dataset.from = e.from;
        path.dataset.to = e.to;
      } else {
        const row = to.rows.find((r) => r.id === e.toPort);
        const x1 = from.x + from.w + 6;
        const y1 = from.y + from.headY;
        const x2 = to.x - 6;
        const y2 = to.y + (row ? row.y : to.headY);
        const dx = Math.max(24, Math.abs(x2 - x1) * 0.5);
        path.setAttribute('d', `M${x1},${y1}C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`);
        path.setAttribute('class', 'wire data');
        path.setAttribute('stroke', typeColor(e.type));
        path.dataset.from = e.from;
        path.dataset.to = e.to;
      }
      frag.append(path);
    }
    this.svg.replaceChildren(frag);
  }

  // ---- view transform ----

  applyView() {
    const { x, y, k } = this.view;
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
    const s = 22 * k;
    this.host.style.backgroundSize = `${s}px ${s}px`;
    this.host.style.backgroundPosition = `${x}px ${y}px`;
    this.zoomLabel.textContent = `${Math.round(k * 100)}%`;
  }

  zoomTo(k, cx = this.host.clientWidth / 2, cy = this.host.clientHeight / 2) {
    k = clamp(k, MIN_K, MAX_K);
    const v = this.view;
    v.x = cx - ((cx - v.x) * k) / v.k;
    v.y = cy - ((cy - v.y) * k) / v.k;
    v.k = k;
    this.applyView();
  }

  zoomBy(f, cx, cy) {
    this.zoomTo(this.view.k * f, cx, cy);
  }

  /** show the whole graph if it fits at a readable size, otherwise its top */
  home() {
    if (!this.graph) return;
    const b = bounds(this.graph.nodes);
    const W = this.host.clientWidth || 800;
    const H = this.host.clientHeight || 600;
    const pad = 48;
    const fitK = Math.min((W - pad * 2) / Math.max(1, b.x1 - b.x0), (H - pad * 2) / Math.max(1, b.y1 - b.y0));
    const k = clamp(fitK, 0.85, 1);
    const w = (b.x1 - b.x0) * k;
    this.view = { k, x: w < W - pad * 2 ? (W - w) / 2 - b.x0 * k : pad - b.x0 * k, y: pad - b.y0 * k };
    if ((b.y1 - b.y0) * k < H - pad * 2) this.view.y = (H - (b.y1 - b.y0) * k) / 2 - b.y0 * k;
    this.applyView();
  }

  fit() {
    if (!this.graph) return;
    const b = bounds(this.graph.nodes);
    const W = this.host.clientWidth;
    const H = this.host.clientHeight;
    const pad = 40;
    const k = clamp(Math.min((W - pad * 2) / Math.max(1, b.x1 - b.x0), (H - pad * 2) / Math.max(1, b.y1 - b.y0)), MIN_K, 1.2);
    this.view = { k, x: (W - (b.x1 - b.x0) * k) / 2 - b.x0 * k, y: (H - (b.y1 - b.y0) * k) / 2 - b.y0 * k };
    this.applyView();
  }

  /** pan so a node is in view (used when following the code cursor or a diagnostic) */
  reveal(id) {
    const n = this.byId.get(id);
    if (!n) return;
    const { x, y, k } = this.view;
    const W = this.host.clientWidth;
    const H = this.host.clientHeight;
    const sx = n.x * k + x;
    const sy = n.y * k + y;
    const margin = 40;
    const bottom = 64; // the zoom controls sit in the bottom corner
    let dx = 0;
    let dy = 0;
    if (sx < margin) dx = margin - sx;
    else if (sx + n.w * k > W - margin) dx = Math.max(margin - sx, W - margin - (sx + n.w * k));
    if (sy < margin) dy = margin - sy;
    else if (sy + n.h * k > H - bottom) dy = Math.max(margin - sy, H - bottom - (sy + n.h * k));
    if (dx || dy) {
      this.view.x += dx;
      this.view.y += dy;
      this.applyView();
    }
  }

  resetLayout() {
    this.offsets.clear();
    if (this.graph) this.setGraph(this.graph, { refit: true });
  }

  // ---- selection ----

  select(sel, quiet = false) {
    this.selection = sel;
    this.paintSelection();
    if (!quiet) this.on.select(sel);
  }

  paintSelection() {
    for (const el of this.world.querySelectorAll('.selected, .selected-pin')) el.classList.remove('selected', 'selected-pin');
    for (const p of this.svg.querySelectorAll('.hot')) p.classList.remove('hot');
    const sel = this.selection;
    if (!sel || !this.graph) return;
    const n = this.byId.get(sel.id);
    if (!n || !n.el) return;
    if (sel.row) {
      const r = n.rows.find((x) => x.id === sel.row);
      if (r && r.el) r.el.classList.add('selected-pin');
    } else n.el.classList.add('selected');
    for (const p of this.svg.querySelectorAll(`[data-from="${CSS.escape(n.id)}"], [data-to="${CSS.escape(n.id)}"]`)) p.classList.add('hot');
  }

  // ---- input ----

  toWorld(clientX, clientY) {
    const r = this.host.getBoundingClientRect();
    return { x: (clientX - r.left - this.view.x) / this.view.k, y: (clientY - r.top - this.view.y) / this.view.k };
  }

  bind() {
    const host = this.host;
    host.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = host.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        this.zoomBy(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0022)), e.clientX - r.left, e.clientY - r.top);
      } else {
        const scale = e.deltaMode === 1 ? 20 : 1;
        this.view.x -= (e.shiftKey ? e.deltaY : e.deltaX) * scale;
        this.view.y -= (e.shiftKey ? 0 : e.deltaY) * scale;
        this.applyView();
      }
    }, { passive: false });

    host.addEventListener('mousedown', (e) => {
      if (e.button === 2) return;
      const nodeEl = e.target.closest('.gnode');
      const chip = e.target.closest('.chip');
      if (e.target.closest('.zoom-controls, .chip-input, .graph-banner')) return;
      host.focus({ preventScroll: true });
      if (e.button === 1 || !nodeEl) return this.startPan(e, !nodeEl && e.button === 0);
      const n = this.byId.get(nodeEl.dataset.id);
      if (!n) return;
      if (chip) {
        e.preventDefault();
        const row = n.rows.find((r) => r.id === chip.dataset.row);
        this.select({ id: n.id, row: row.id });
        this.editChip(n, row);
        return;
      }
      const rowEl = e.target.closest('.gnode-row.in');
      if (rowEl) {
        this.select({ id: n.id, row: rowEl.dataset.row });
        return;
      }
      this.select({ id: n.id });
      if (e.target.closest('.gnode-head') || n.kind === 'note') this.startDrag(e, n);
    });

    host.addEventListener('dblclick', (e) => {
      if (e.target.closest('.gnode, .zoom-controls, .graph-banner')) {
        const nodeEl = e.target.closest('.gnode');
        if (nodeEl && e.target.closest('.gnode-head')) this.on.open(this.byId.get(nodeEl.dataset.id));
        return;
      }
      this.on.palette();
    });

    host.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const nodeEl = e.target.closest('.gnode');
      if (nodeEl) {
        const n = this.byId.get(nodeEl.dataset.id);
        const rowEl = e.target.closest('.gnode-row.in');
        this.select(rowEl ? { id: n.id, row: rowEl.dataset.row } : { id: n.id });
      } else this.select(null);
      this.on.context(this.selection, e.clientX, e.clientY);
    });

    host.addEventListener('keydown', (e) => {
      if (e.target !== host) return;
      const sel = this.selection;
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel) {
        e.preventDefault();
        this.on.remove(sel);
      } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && sel) {
        e.preventDefault();
        this.on.move(sel, e.key === 'ArrowUp' ? -1 : 1);
      } else if ((e.key === ' ' || e.key === 'Tab') && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        this.on.palette();
      } else if (e.key === 'Enter' && sel && sel.row) {
        e.preventDefault();
        const n = this.byId.get(sel.id);
        const r = n && n.rows.find((x) => x.id === sel.row);
        if (r && r.chip) this.editChip(n, r);
      } else if (e.key === 'Escape') this.select(null);
      else if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey) this.fit();
      else if ((e.key === '=' || e.key === '+') && !e.ctrlKey) this.zoomBy(1.2);
      else if (e.key === '-' && !e.ctrlKey) this.zoomBy(1 / 1.2);
      else if (e.key === '0' && !e.ctrlKey) this.zoomTo(1);
    });

    host.addEventListener('mousemove', (e) => {
      const chip = e.target.closest && e.target.closest('.chip.err');
      if (chip && !this.dragging) this.showChipError(chip);
      else this.hideChipError();
    });
    host.addEventListener('mouseleave', () => this.hideChipError());
    new ResizeObserver(() => this.applyView()).observe(host);
  }

  startPan(e, clearSelection) {
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY, vx: this.view.x, vy: this.view.y };
    let moved = false;
    this.host.classList.add('panning');
    const move = (ev) => {
      const dx = ev.clientX - start.x;
      const dy = ev.clientY - start.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
      this.view.x = start.vx + dx;
      this.view.y = start.vy + dy;
      this.applyView();
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      this.host.classList.remove('panning');
      if (!moved && clearSelection) this.select(null);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  startDrag(e, n) {
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY, nx: n.x, ny: n.y };
    let moved = false;
    const move = (ev) => {
      const dx = (ev.clientX - start.x) / this.view.k;
      const dy = (ev.clientY - start.y) / this.view.k;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
      if (!moved) {
        moved = true;
        this.dragging = true;
        n.el.classList.add('dragging');
      }
      n.x = start.nx + dx;
      n.y = start.ny + dy;
      n.el.style.transform = `translate(${n.x}px, ${n.y}px)`;
      this.drawWires();
      this.paintSelection();
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      if (!moved) return;
      this.dragging = false;
      n.el.classList.remove('dragging');
      const o = this.offsets.get(n.id) || { dx: 0, dy: 0 };
      this.offsets.set(n.id, { dx: o.dx + (n.x - start.nx), dy: o.dy + (n.y - start.ny) });
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  /** replace a chip with a text box; Enter keeps the edit, Escape drops it */
  editChip(n, r) {
    if (!r.chip || this.editing) return;
    const chipEl = r.el.querySelector('.chip');
    const input = h('input.chip-input', { value: r.chip.text, spellcheck: false, autocomplete: 'off', 'aria-label': r.label || 'value' });
    const size = () => (input.style.width = `${Math.min(420, Math.max(120, input.value.length * 7.4 + 20))}px`);
    size();
    chipEl.replaceWith(input);
    this.editing = { input, n, r };
    input.focus();
    input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      const text = input.value.trim();
      if (commit && text !== r.chip.text) {
        const result = this.on.editChip(r.path, text, { id: n.id, row: r.id });
        if (!result.ok) {
          input.classList.add('invalid');
          this.showTip(input, result.error);
          input.focus();
          return;
        }
      }
      done = true;
      this.editing = null;
      this.hideChipError();
      if (input.isConnected) {
        input.replaceWith(chipEl);
        this.host.focus({ preventScroll: true });
      }
    };
    const bar = this.bar || (this.bar = new SuggestBar((it) => {
      const ed = this.editing;
      if (!ed) return;
      const at = ed.input.selectionStart;
      const start = at - it.replace;
      const text = it.insert + (it.replace === 0 && !it.insert.endsWith('()') ? ' ' : '');
      ed.input.setRangeText(text, start, at, 'end');
      if (it.insert.endsWith('()')) ed.input.setSelectionRange(start + text.length - 1, start + text.length - 1);
      ed.input.dispatchEvent(new Event('input'));
      ed.input.focus();
    }));
    const suggestNow = () => {
      if (!this.on.suggest) return;
      const items = this.on.suggest(input.value.slice(0, input.selectionStart));
      const r = input.getBoundingClientRect();
      bar.show(items, r.left, r.bottom + 4);
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (bar.visible && e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        bar.pick(0);
        return;
      }
      if (bar.visible && e.key === 'Escape') {
        e.preventDefault();
        bar.hide();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        input.value = r.chip.text;
        finish(false);
      }
    });
    input.addEventListener('input', () => {
      size();
      input.classList.remove('invalid');
      this.hideChipError();
      suggestNow();
    });
    input.addEventListener('blur', () => {
      bar.hide();
      setTimeout(() => finish(true), 0);
    });
  }

  showTip(anchor, text) {
    this.hideChipError();
    const r = anchor.getBoundingClientRect();
    const tip = h('div.chip-tip', ...richText(text));
    document.body.append(tip);
    tip.style.left = `${Math.min(r.left, window.innerWidth - tip.offsetWidth - 8)}px`;
    tip.style.top = `${r.bottom + 6}px`;
    this.tip = tip;
  }

  showChipError(chip) {
    if (this.tip && this.tip.anchor === chip) return;
    const nodeEl = chip.closest('.gnode');
    const n = nodeEl && this.byId.get(nodeEl.dataset.id);
    const r = n && n.rows.find((x) => x.id === chip.dataset.row);
    if (!r || !r.chip.err) return;
    this.showTip(chip, r.chip.err.message);
    this.tip.anchor = chip;
  }

  hideChipError() {
    if (this.tip) {
      this.tip.remove();
      this.tip = null;
    }
  }

  /** the node that a source offset falls in (smallest wins) */
  nodeAt(offset) {
    if (!this.graph) return null;
    let best = null;
    for (const n of this.graph.nodes) {
      if (!n.span || n.kind === 'entry') continue;
      if (offset >= n.span.start && offset <= n.span.end && (!best || n.span.end - n.span.start < best.span.end - best.span.start)) best = n;
    }
    return best;
  }
}

/** a path through the given points with rounded corners */
function orthogonal(points, radius = 7) {
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i - 1];
    const [x, y] = points[i];
    const [nx, ny] = points[i + 1];
    const r = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2);
    const ax = x - Math.sign(x - px) * r;
    const ay = y - Math.sign(y - py) * r;
    const bx = x + Math.sign(nx - x) * r;
    const by = y + Math.sign(ny - y) * r;
    d += `L${ax},${ay}Q${x},${y} ${bx},${by}`;
  }
  const last = points[points.length - 1];
  return d + `L${last[0]},${last[1]}`;
}

export { pathKey };
