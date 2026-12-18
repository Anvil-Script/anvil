// A small DOM helper: h('div.row.active', {onclick}, child, 'text', ...)

export function h(spec, props, ...children) {
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;
      if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else if (key === 'dataset') Object.assign(el.dataset, value);
      // properties take false too (spellcheck: false, disabled: false)
      else if (key in el && key !== 'list' && key !== 'type') el[key] = value;
      else if (value !== false) el.setAttribute(key, value === true ? '' : value);
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** text with `code` spans, for diagnostics written in markdown-ish style */
export function richText(text) {
  const out = [];
  const parts = String(text).split('`');
  parts.forEach((part, i) => {
    if (!part) return;
    out.push(i % 2 ? h('code', part) : document.createTextNode(part));
  });
  return out;
}

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

let measureCtx = null;
/** width in px of text in a CSS font */
export function textWidth(text, font) {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

export function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform);
}

export function keyLabel(keys) {
  return isMac() ? keys.replace(/Ctrl\+/g, '⌘').replace(/Shift\+/g, '⇧').replace(/Alt\+/g, '⌥') : keys;
}
