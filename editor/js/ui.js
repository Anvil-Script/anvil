// Overlays: the searchable palette, context menus, dialogs, toasts, tooltips.

import { h, keyLabel } from './dom.js';
import { icon } from './icons.js';

let closeCurrent = null;

export function closeOverlays() {
  if (closeCurrent) closeCurrent();
}

function overlay(el, onClose) {
  closeOverlays();
  document.body.append(el);
  const close = () => {
    if (closeCurrent !== close) return;
    closeCurrent = null;
    el.remove();
    document.removeEventListener('mousedown', outside, true);
    if (onClose) onClose();
  };
  const outside = (e) => {
    if (!el.contains(e.target)) close();
  };
  setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
  closeCurrent = close;
  return close;
}

/** subsequence match; returns a score (higher is better) and matched positions, or null */
function fuzzy(query, text) {
  if (!query) return { score: 0, hits: [] };
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return { score: 100 - direct - (t.length - q.length) * 0.1 + (direct === 0 ? 50 : 0), hits: Array.from({ length: q.length }, (_, i) => direct + i) };
  const hits = [];
  let j = 0;
  for (let i = 0; i < t.length && j < q.length; i++) {
    if (t[i] === q[j]) {
      hits.push(i);
      j++;
    }
  }
  if (j < q.length) return null;
  const spread = hits[hits.length - 1] - hits[0];
  return { score: 40 - spread - hits[0] * 0.5, hits };
}

/** text with the matched characters wrapped in <mark> */
function marked(text, hits) {
  if (!hits.length) return [text];
  const set = new Set(hits);
  const out = [];
  let i = 0;
  while (i < text.length) {
    const on = set.has(i);
    let j = i;
    while (j < text.length && set.has(j) === on) j++;
    out.push(on ? h('mark', text.slice(i, j)) : text.slice(i, j));
    i = j;
  }
  return out;
}

/**
 * items: [{group, label, detail, icon, keywords, run}]
 */
/** onEnter(text): for palettes that take typed text (Go to line); return true to close */
export function openPalette({ placeholder, context, items, emptyText = 'Nothing matches', onEnter = null }) {
  const input = h('input', { placeholder, spellcheck: false, autocomplete: 'off', 'aria-label': placeholder });
  const list = h('div.palette-list', { role: 'listbox' });
  const box = h('div.palette', input, context ? h('div.palette-context', ...context) : null, list);
  let shown = [];
  let active = 0;
  const close = overlay(box);

  const render = () => {
    const q = input.value.trim();
    shown = [];
    for (const item of items) {
      const m = fuzzy(q, item.label) || (item.keywords && fuzzy(q, item.keywords) && { score: -10, hits: [] });
      if (m) shown.push({ item, m });
    }
    if (q) shown.sort((a, b) => b.m.score - a.m.score);
    list.replaceChildren();
    if (!shown.length) list.append(h('div.palette-empty', emptyText));
    let group = null;
    shown.forEach(({ item, m }, i) => {
      if (!q && item.group !== group) {
        group = item.group;
        if (group) list.append(h('div.palette-group', group));
      }
      const el = h('button.palette-item' + (i === active ? '.active' : ''), { role: 'option', onmousemove: () => setActive(i), onclick: () => pick(i) },
        h('span.p-icon', item.icon ? icon(item.icon) : null),
        h('span.p-label', ...marked(item.label, m.hits)),
        item.detail ? h('span.p-detail', item.detail) : null,
      );
      item.el = el;
      list.append(el);
    });
  };
  const setActive = (i) => {
    if (!shown.length) return;
    active = (i + shown.length) % shown.length;
    for (const el of list.querySelectorAll('.palette-item.active')) el.classList.remove('active');
    const el = shown[active].item.el;
    el.classList.add('active');
    el.scrollIntoView({ block: 'nearest' });
  };
  const pick = (i) => {
    const entry = shown[i];
    if (!entry) return;
    close();
    entry.item.run();
  };
  input.addEventListener('input', () => {
    active = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(active + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(active - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (onEnter && !shown.length) {
        if (onEnter(input.value.trim())) close();
        return;
      }
      pick(active);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });
  render();
  input.focus();
  return close;
}

/** items: [{label, icon, keys, run, disabled, danger}] or 'sep' */
export function openMenu(x, y, items) {
  const box = h('div.menu', { role: 'menu' });
  let close;
  for (const item of items) {
    if (item === 'sep') {
      if (box.lastChild && !box.lastChild.classList.contains('menu-sep')) box.append(h('div.menu-sep'));
      continue;
    }
    box.append(h('button.menu-item' + (item.danger ? '.danger' : ''), {
      role: 'menuitem',
      disabled: item.disabled,
      onclick: () => {
        close();
        item.run();
      },
    }, item.icon ? icon(item.icon) : h('span', { style: { width: '16px' } }), h('span', item.label), item.keys ? h('kbd', keyLabel(item.keys)) : null));
  }
  if (box.lastChild && box.lastChild.classList.contains('menu-sep')) box.lastChild.remove();
  close = overlay(box);
  const r = box.getBoundingClientRect();
  box.style.left = `${Math.min(x, window.innerWidth - r.width - 8)}px`;
  box.style.top = `${Math.min(y, window.innerHeight - r.height - 8)}px`;
  const keys = (e) => {
    if (!box.isConnected) return document.removeEventListener('keydown', keys, true);
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener('keydown', keys, true);
  return close;
}

/** a modal dialog; build(body, close) fills it */
export function openDialog(title, build, { width } = {}) {
  const body = h('div.dialog-body');
  const foot = h('div.dialog-foot');
  const closeBtn = h('button.icon-btn', { 'aria-label': 'Close' }, icon('x'));
  const dialog = h('div.dialog', { role: 'dialog', 'aria-label': title }, h('div.dialog-head', h('span', title), closeBtn), body, foot);
  if (width) dialog.style.width = width;
  const backdrop = h('div.backdrop', dialog);
  closeOverlays();
  document.body.append(backdrop);
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', keys, true);
  };
  const keys = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  document.addEventListener('keydown', keys, true);
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close();
  });
  build(body, foot, close);
  if (!foot.children.length) foot.remove();
  return close;
}

/** a question with buttons; resolves to the chosen button's value */
export function ask(title, text, buttons) {
  return new Promise((resolve) => {
    openDialog(title, (body, foot, close) => {
      body.append(h('div', { style: { padding: '14px 16px', color: 'var(--fg-1)' } }, text));
      foot.append(h('div.grow'));
      for (const b of buttons) {
        foot.append(h('button.btn' + (b.primary ? '.btn-primary' : ''), {
          onclick: () => {
            close();
            resolve(b.value);
          },
        }, b.label));
      }
      setTimeout(() => foot.querySelector('.btn-primary')?.focus(), 0);
    }, { width: '440px' });
  });
}

let toastTimer = null;
export function toast(text, kind = '') {
  document.querySelector('.toast')?.remove();
  const el = h('div.toast' + (kind ? '.' + kind : ''), { role: 'status' }, text);
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 2600);
}

/** tooltips for elements with data-tip (and data-keys) */
export function installTooltips() {
  const tip = document.getElementById('tooltip');
  let timer = null;
  let current = null;
  const hide = () => {
    clearTimeout(timer);
    tip.hidden = true;
    current = null;
  };
  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest && e.target.closest('[data-tip]');
    if (el === current) return;
    hide();
    if (!el) return;
    current = el;
    timer = setTimeout(() => {
      tip.replaceChildren(el.dataset.tip, el.dataset.keys ? h('kbd', keyLabel(el.dataset.keys)) : '');
      tip.hidden = false;
      const r = el.getBoundingClientRect();
      const t = tip.getBoundingClientRect();
      let left = r.left + r.width / 2 - t.width / 2;
      left = Math.max(6, Math.min(left, window.innerWidth - t.width - 6));
      let top = r.bottom + 6;
      if (top + t.height > window.innerHeight - 4) top = r.top - t.height - 6;
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    }, 450);
  });
  document.addEventListener('mousedown', hide, true);
  document.addEventListener('keydown', hide, true);
}
