// The row of open documents above the editors. Click to switch, middle-click
// or × to close, drag to reorder, right-click for more.

import { h } from './dom.js';
import { icon } from './icons.js';

export class TabBar {
  constructor(host, { select, close, menu, move }) {
    this.on = { select, close, menu, move };
    this.strip = h('div.tab-strip', { role: 'tablist', 'aria-label': 'Open files' });
    this.root = h('div.tabs-bar', this.strip);
    host.append(this.root);
    this.dragging = null;
    // a wheel over the tabs scrolls them sideways
    this.strip.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        this.strip.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });
  }

  /** docs: [{id, name, path, dirty, kind}] */
  render(docs, activeId) {
    // two files with the same name show their folder too
    const counts = new Map();
    for (const d of docs) counts.set(d.name, (counts.get(d.name) || 0) + 1);
    const parent = (p) => {
      if (!p) return '';
      const parts = String(p).split(/[\\/]/);
      return parts.length > 1 ? parts[parts.length - 2] : '';
    };
    this.strip.replaceChildren(...docs.map((d, i) => {
      const active = d.id === activeId;
      const closeBtn = h('button.tab-close', {
        'aria-label': `Close ${d.name}`,
        tabindex: -1,
        onmousedown: (e) => e.stopPropagation(),
        onclick: (e) => {
          e.stopPropagation();
          this.on.close(d);
        },
      }, icon('x'));
      const tab = h('div.tab' + (active ? '.active' : '') + (d.dirty ? '.dirty' : '') + (d.missing ? '.missing' : ''), {
        role: 'tab',
        'aria-selected': String(active),
        tabindex: active ? 0 : -1,
        title: d.path || `${d.name} (not saved yet)`,
        draggable: 'true',
        onmousedown: (e) => {
          if (e.button === 1) {
            e.preventDefault();
            this.on.close(d);
          } else if (e.button === 0) this.on.select(d);
        },
        oncontextmenu: (e) => {
          e.preventDefault();
          this.on.menu(d, e.clientX, e.clientY);
        },
        onkeydown: (e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            const next = docs[(i + (e.key === 'ArrowRight' ? 1 : -1) + docs.length) % docs.length];
            this.on.select(next);
            e.preventDefault();
          }
        },
        ondragstart: (e) => {
          this.dragging = d;
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', d.path || d.name);
        },
        ondragend: () => {
          this.dragging = null;
          for (const t of this.strip.querySelectorAll('.drop-before, .drop-after')) t.classList.remove('drop-before', 'drop-after');
        },
        ondragover: (e) => {
          if (!this.dragging || this.dragging === d) return;
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          const after = e.clientX > r.left + r.width / 2;
          e.currentTarget.classList.toggle('drop-after', after);
          e.currentTarget.classList.toggle('drop-before', !after);
        },
        ondragleave: (e) => e.currentTarget.classList.remove('drop-before', 'drop-after'),
        ondrop: (e) => {
          e.preventDefault();
          if (!this.dragging || this.dragging === d) return;
          const r = e.currentTarget.getBoundingClientRect();
          const after = e.clientX > r.left + r.width / 2;
          this.on.move(this.dragging, i + (after ? 1 : 0));
        },
      },
      icon(d.kind === 'anvil' ? 'code' : 'file', 'tab-icon'),
      h('span.tab-name', d.name),
      counts.get(d.name) > 1 && parent(d.path) ? h('span.tab-dir', parent(d.path)) : null,
      closeBtn);
      return tab;
    }));
    const activeTab = this.strip.querySelector('.tab.active');
    if (activeTab) activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.root.hidden = docs.length === 0;
  }

  focusActive() {
    const t = this.strip.querySelector('.tab.active');
    if (t) t.focus();
  }
}
