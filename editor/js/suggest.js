// Suggestions while typing, like a phone keyboard's word bar: a few likely
// next words near the cursor. Nothing is inserted unless one is picked.

import { KEYWORDS } from '/src/lexer.js';
import { BUILTINS } from '/src/checker.js';
import { h } from './dom.js';

export const MEMBERS = {
  list: ['len', 'push', 'pop', 'first', 'last', 'contains', 'sort', 'insert', 'remove', 'remove_at', 'index_of', 'is_empty', 'reverse', 'extend', 'copy', 'clear', 'shuffle', 'pick'],
  text: ['len', 'split', 'trim', 'upper', 'lower', 'contains', 'replace', 'starts_with', 'ends_with', 'find', 'parse_int', 'parse_float', 'lines', 'chars', 'count', 'repeat', 'reversed', 'is_number', 'is_empty'],
  map: ['get', 'has', 'keys', 'values', 'remove', 'len', 'is_empty', 'copy', 'clear'],
  set: ['add', 'has', 'remove', 'len', 'union', 'intersect', 'minus', 'to_list', 'is_empty', 'copy', 'clear'],
};
const PROPERTIES = new Set(['len', 'is_empty', 'first', 'last']);
const STATEMENT_START = ['let', 'var', 'print', 'if', 'for', 'return', 'fn', 'while', 'match', 'type', 'enum', 'loop', 'else'];
const PIPE_STAGES = ['map', 'filter', 'sum', 'sort', 'join', 'count', 'first', 'take', 'sort_by', 'fold', 'any', 'all', 'each'];

/**
 * Up to `max` suggestions for the text before the cursor.
 * `names`: identifiers in the program with how often they appear;
 * `members(chain)`: the fields and methods of a value like `cart` or `self.items`.
 */
export function suggestions(before, { names = new Map(), members = () => null, max = 3 } = {}) {
  const line = before.slice(before.lastIndexOf('\n') + 1);
  if (/^\s*--/.test(line) || inString(line)) return [];
  const word = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(line);
  const prefix = word ? word[1] : '';
  const head = line.slice(0, line.length - prefix.length);
  const out = [];
  const add = (label, insert = label) => {
    if (out.length < max && label !== prefix && !out.some((x) => x.label === label)) out.push({ label, insert, replace: prefix.length });
  };

  // after a dot: what that value has
  const dot = /([A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)*)\.$/.exec(head);
  if (dot) {
    const list = members(dot[1].split('.')) || [];
    for (const m of list) if (m.name.startsWith(prefix)) add(m.name, m.call ? m.name + '()' : m.name);
    return out;
  }
  if (/\.$/.test(head)) return out;

  if (prefix) {
    const atStart = /^\s*$/.test(head);
    const pool = [];
    const ranked = [...names].filter(([n]) => n.startsWith(prefix) && n !== prefix).sort((a, b) => b[1] - a[1]).map(([n]) => n);
    if (atStart) pool.push(...STATEMENT_START.filter((k) => k.startsWith(prefix)));
    pool.push(...ranked);
    pool.push(...[...KEYWORDS].filter((k) => k.startsWith(prefix)));
    pool.push(...[...BUILTINS].filter((k) => k.startsWith(prefix)).sort((a, b) => a.length - b.length));
    for (const t of ['int', 'float', 'bool', 'str']) if (t.startsWith(prefix)) pool.push(t);
    for (const p of pool) add(p);
    return out;
  }

  // a finished word and a space: the word that usually comes next
  if (!/ $/.test(line)) return out;
  const code = line.trim();
  if (/^for\s+(\(?[A-Za-z_]\w*(,\s*[A-Za-z_]\w*)*\)?)$/.test(code) || /^for\s+\w+\s*,\s*\(.*\)$/.test(code)) add('in');
  else if (/^(let|var)\s+[A-Za-z_]\w*$/.test(code)) {
    add('=');
    if (code.startsWith('var')) add(':');
  } else if (/^fn\s+\w+\(.*\)$/.test(code)) {
    add('->');
    add('=');
  } else if (/\|>$/.test(code)) for (const s of PIPE_STAGES) add(s);
  else if (/\bis$/.test(code)) {
    add('none');
    add('not');
  } else if (/^else$/.test(code)) add('if');
  else if (/^(if|while)\s+.+[^=!<>]$/.test(code) && !/\b(and|or|not)$/.test(code)) {
    add('and');
    add('or');
    add('==');
  }
  return out;
}

function inString(line) {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === '"') n++;
  }
  return n % 2 === 1;
}

/** identifiers in a source text, counted */
export function identifiers(text) {
  const names = new Map();
  for (const m of text.replace(/--.*$/gm, '').matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
    if (KEYWORDS.has(m[0])) continue;
    names.set(m[0], (names.get(m[0]) || 0) + 1);
  }
  return names;
}

export { PROPERTIES };

/** the strip itself: shown at a screen position, Tab or a click picks */
export class SuggestBar {
  constructor(onPick) {
    this.onPick = onPick;
    this.el = h('div.suggest', { role: 'listbox', 'aria-label': 'Suggestions' });
    this.el.hidden = true;
    this.items = [];
    document.body.append(this.el);
  }

  show(items, x, y) {
    this.items = items;
    if (!items.length) return this.hide();
    this.el.replaceChildren(...items.map((it, i) => h('button.suggest-item' + (i === 0 ? '.first' : ''), {
      role: 'option',
      onmousedown: (e) => {
        e.preventDefault();
        this.pick(i);
      },
    }, it.label)), h('span.suggest-hint', 'Tab'));
    this.el.hidden = false;
    const w = this.el.offsetWidth;
    this.el.style.left = `${Math.max(4, Math.min(x, window.innerWidth - w - 8))}px`;
    this.el.style.top = `${y}px`;
  }

  hide() {
    this.el.hidden = true;
    this.items = [];
  }

  get visible() {
    return !this.el.hidden && this.items.length > 0;
  }

  pick(i = 0) {
    const it = this.items[i];
    this.hide();
    if (it) this.onPick(it);
  }
}
