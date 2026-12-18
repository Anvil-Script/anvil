// Syntax colouring for Anvil. Tolerant: it never fails on half-typed code.

const KEYWORDS = new Set(['fn', 'let', 'var', 'type', 'enum', 'match', 'if', 'else', 'then', 'for', 'in', 'while', 'loop', 'break', 'continue', 'return', 'and', 'or', 'not', 'as', 'by', 'use', 'test', 'assert', 'is']);
const LITERALS = new Set(['true', 'false', 'none']);
const PRIMS = new Set(['int', 'float', 'bool', 'str']);
const OPS = ['..=', '//=', '**=', '**', '|>', '..', '=>', '->', '==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '%=', '//'];

const isIdStart = (c) => /[A-Za-z_\u00C0-\uFFFF]/.test(c);
const isId = (c) => /[A-Za-z0-9_\u00C0-\uFFFF]/.test(c);

/** [{s, e, cls}] in source order, non-overlapping */
export function tokenize(src, from = 0, to = src.length, out = []) {
  let i = from;
  while (i < to) {
    const c = src[i];
    if (c === '-' && src[i + 1] === '-') {
      let j = src.indexOf('\n', i);
      if (j < 0 || j > to) j = to;
      out.push({ s: i, e: j, cls: 'tk-comment' });
      i = j;
      continue;
    }
    if (c === '"') {
      i = string(src, i, to, out);
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      if (c === '0' && /[xXbB]/.test(src[j] || '')) {
        j++;
        while (j < to && /[0-9a-fA-F_]/.test(src[j])) j++;
      } else {
        while (j < to && /[0-9_]/.test(src[j])) j++;
        if (src[j] === '.' && /[0-9]/.test(src[j + 1] || '')) {
          j++;
          while (j < to && /[0-9_]/.test(src[j])) j++;
        }
        if (/[eE]/.test(src[j] || '') && /[0-9+-]/.test(src[j + 1] || '')) {
          j += 2;
          while (j < to && /[0-9_]/.test(src[j])) j++;
        }
      }
      out.push({ s: i, e: j, cls: 'tk-num' });
      i = j;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < to && isId(src[j])) j++;
      const word = src.slice(i, j);
      let k = j;
      while (src[k] === ' ') k++;
      let cls = null;
      if (KEYWORDS.has(word)) cls = 'tk-kw';
      else if (LITERALS.has(word)) cls = 'tk-lit';
      else if (word === 'self') cls = 'tk-self';
      else if (PRIMS.has(word)) cls = 'tk-prim';
      else if (src[k] === '(') cls = /^[A-Z]/.test(word) ? 'tk-ty' : 'tk-fn';
      else if (/^[A-Z]/.test(word)) cls = 'tk-ty';
      else if (src[i - 1] === '.' && src[i - 2] !== '.') cls = 'tk-field';
      if (cls) out.push({ s: i, e: j, cls });
      i = j;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) {
      out.push({ s: i, e: i + op.length, cls: 'tk-op' });
      i += op.length;
      continue;
    }
    if ('+-*/%=<>|!?'.includes(c)) out.push({ s: i, e: i + 1, cls: 'tk-op' });
    i++;
  }
  return out;
}

function string(src, start, to, out) {
  const triple = src.startsWith('"""', start);
  let i = start + (triple ? 3 : 1);
  let segStart = start;
  const flush = (end) => {
    if (end > segStart) out.push({ s: segStart, e: end, cls: 'tk-str' });
  };
  while (i < to) {
    const c = src[i];
    if (!triple && c === '\n') break;
    if (triple ? src.startsWith('"""', i) : c === '"') {
      i += triple ? 3 : 1;
      flush(i);
      return i;
    }
    if (c === '\\') {
      flush(i);
      const end = src[i + 1] === 'u' && src[i + 2] === '{' ? Math.min(to, (src.indexOf('}', i) + 1) || i + 2) : i + 2;
      out.push({ s: i, e: end, cls: 'tk-esc' });
      i = end;
      segStart = i;
      continue;
    }
    if ((c === '{' && src[i + 1] === '{') || (c === '}' && src[i + 1] === '}')) {
      flush(i);
      out.push({ s: i, e: i + 2, cls: 'tk-esc' });
      i += 2;
      segStart = i;
      continue;
    }
    if (c === '{') {
      flush(i);
      out.push({ s: i, e: i + 1, cls: 'tk-interp' });
      // the expression inside, up to the matching brace (a `:spec` stays code-coloured)
      let depth = 1;
      let j = i + 1;
      while (j < to && depth > 0 && (triple || src[j] !== '\n')) {
        if (src[j] === '"') {
          j = skipString(src, j, to);
          continue;
        }
        if (src[j] === '{') depth++;
        else if (src[j] === '}') depth--;
        if (depth > 0) j++;
      }
      tokenize(src, i + 1, j, out);
      if (src[j] === '}') {
        out.push({ s: j, e: j + 1, cls: 'tk-interp' });
        j++;
      }
      i = j;
      segStart = i;
      continue;
    }
    i++;
  }
  flush(i);
  return i;
}

function skipString(src, i, to) {
  i++;
  while (i < to && src[i] !== '"' && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
  return i + 1;
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
export const escapeHTML = (s) => s.replace(/[&<>"]/g, (c) => ESC[c]);

/**
 * HTML for `src` with token colours and extra marks ([{start, end, cls}],
 * e.g. squiggles). Marks may overlap tokens; they nest as spans.
 */
export function highlight(src, marks = []) {
  const toks = tokenize(src);
  const points = new Set([0, src.length]);
  for (const t of toks) points.add(t.s).add(t.e);
  const ms = marks.filter((m) => m.end > m.start).map((m) => ({ s: Math.max(0, m.start), e: Math.min(src.length, m.end), cls: m.cls }));
  for (const m of ms) points.add(m.s).add(m.e);
  const sorted = [...points].filter((p) => p >= 0 && p <= src.length).sort((a, b) => a - b);
  let out = '';
  let ti = 0;
  for (let k = 0; k < sorted.length - 1; k++) {
    const a = sorted[k];
    const b = sorted[k + 1];
    if (a === b) continue;
    while (ti < toks.length && toks[ti].e <= a) ti++;
    const tok = ti < toks.length && toks[ti].s <= a && toks[ti].e >= b ? toks[ti].cls : null;
    const extra = ms.filter((m) => m.s <= a && m.e >= b).map((m) => m.cls);
    const classes = [tok, ...extra].filter(Boolean).join(' ');
    const text = escapeHTML(src.slice(a, b));
    out += classes ? `<span class="${classes}">${text}</span>` : text;
  }
  return out;
}
