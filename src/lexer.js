// Anvil lexer: source text -> tokens, with indentation turned into INDENT and
// DEDENT tokens. Blocks have no opening colon; a line that starts with `|>` or
// `.` continues the line above it. Runs in Node and in the browser.

export class AnvilError extends Error {
  /** @param {string} message @param {{start:number,end:number}} span @param {string} [help] */
  constructor(message, span, help) {
    super(message);
    this.span = span || { start: 0, end: 0 };
    this.hint = help || null;
  }
}

export const KEYWORDS = new Set([
  'fn', 'let', 'var', 'type', 'enum', 'match', 'if', 'else', 'then', 'for', 'in', 'while', 'loop',
  'break', 'continue', 'return', 'and', 'or', 'not', 'true', 'false', 'none', 'self', 'as', 'by',
  'use', 'test', 'assert', 'is', 'extern',
]);

// longest first, so `..=` wins over `..` and `.`
const OPERATORS = [
  '..=', '//=', '**=', '**', '??', '|>', '..', '=>', '->', '==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '%=', '//', '&&', '||',
  '+', '-', '*', '/', '%', '=', '<', '>', '(', ')', '[', ']', '{', '}', ',', ':', '.', '|', '?', '!', '^', ';', '&', '@',
];

const OPEN = { '(': ')', '[': ']', '{': '}' };
const isDigit = (c) => c >= '0' && c <= '9';
const isIdentStart = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c > '\x7f';
const isIdent = (c) => isIdentStart(c) || isDigit(c);

export function lex(src) {
  const tokens = [];
  const indents = [0];
  const brackets = [];
  let i = 0;
  let depth = 0;
  let atLineStart = true;
  let blankBefore = false;
  let pendingComments = [];
  let lineFirst = false;
  let lineBlank = false;

  const push = (t, v, s, e, extra) => {
    const tok = { t, v, s, e };
    if (extra) Object.assign(tok, extra);
    tokens.push(tok);
    return tok;
  };
  const fail = (message, s, e, help) => {
    throw new AnvilError(message, { start: s, end: e ?? s + 1 }, help);
  };
  const last = () => tokens[tokens.length - 1];

  while (i <= src.length) {
    if (atLineStart && depth === 0) {
      let col = 0;
      let j = i;
      while (j < src.length && (src[j] === ' ' || src[j] === '\t')) {
        if (src[j] === '\t') fail('tabs are not allowed for indentation', j, j + 1, 'indent with spaces (4 per level)');
        col++;
        j++;
      }
      if (j >= src.length) {
        i = j;
        break;
      }
      const c = src[j];
      if (c === '\n' || c === '\r') {
        blankBefore = true;
        i = j + (c === '\r' && src[j + 1] === '\n' ? 2 : 1);
        continue;
      }
      if (c === '-' && src[j + 1] === '-') {
        let k = j;
        while (k < src.length && src[k] !== '\n') k++;
        pendingComments.push({ col, s: j, e: k, text: src.slice(j + 2, k).replace(/\r$/, ''), blank: blankBefore });
        blankBefore = false;
        i = k < src.length ? k + 1 : k;
        continue;
      }
      // a line starting with `|>` or `.name` carries on the expression above it
      const continues = (src.startsWith('|>', j) || (c === '.' && isIdentStart(src[j + 1] || ''))) && tokens.length && last().t === 'newline';
      if (continues) {
        tokens.pop();
        pendingComments = [];
        atLineStart = false;
        lineFirst = false;
        i = j;
        continue;
      }
      const top = () => indents[indents.length - 1];
      if (col > top()) {
        indents.push(col);
        push('indent', null, j, j);
        for (const cm of pendingComments) {
          push('comment', cm.text, cm.s, cm.e, { own: true, blank: cm.blank });
          push('newline', null, cm.e, cm.e);
        }
      } else {
        for (const cm of pendingComments) {
          while (top() > cm.col && top() > col) {
            indents.pop();
            push('dedent', null, j, j);
          }
          // a comment indented deeper than the code around it opens a block of its own:
          // the body of a block that holds only comments (the parser lets stray ones through)
          if (cm.col > top() && cm.col > col) {
            indents.push(cm.col);
            push('indent', null, cm.s, cm.s);
          }
          push('comment', cm.text, cm.s, cm.e, { own: true, blank: cm.blank });
          push('newline', null, cm.e, cm.e);
        }
        while (top() > col) {
          indents.pop();
          push('dedent', null, j, j);
        }
        if (top() !== col) fail("this line's indentation doesn't match any enclosing block", j, j + 1, 'blocks are indented by 4 spaces per level');
      }
      pendingComments = [];
      atLineStart = false;
      i = j;
      lineFirst = true;
      lineBlank = blankBefore;
      blankBefore = false;
    }
    if (i >= src.length) break;
    const c = src[i];

    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    if (c === '\n') {
      if (depth === 0) {
        const t = last();
        if (t && t.t !== 'newline' && t.t !== 'indent' && t.t !== 'dedent') push('newline', null, i, i + 1);
        atLineStart = true;
      }
      i++;
      continue;
    }
    if (c === '-' && src[i + 1] === '-') {
      let k = i;
      while (k < src.length && src[k] !== '\n') k++;
      if (depth === 0) push('comment', src.slice(i + 2, k).replace(/\r$/, ''), i, k, { own: false });
      i = k;
      continue;
    }
    if (c === '#') fail('comments start with `--`', i, i + 1, 'write `-- note` instead of `# note`');

    const start = i;
    const mark = (tok) => {
      if (lineFirst) {
        tok.first = true;
        if (lineBlank) tok.blank = true;
        lineFirst = false;
      }
      return tok;
    };

    if (isDigit(c)) {
      let j = i;
      let isFloat = false;
      let value;
      if (c === '0' && /[xXbB]/.test(src[j + 1] || '')) {
        const base = src[j + 1].toLowerCase() === 'x' ? 16 : 2;
        j += 2;
        const from = j;
        while (j < src.length && /[0-9a-fA-F_]/.test(src[j])) j++;
        const digits = src.slice(from, j).replace(/_/g, '');
        if (!digits || (base === 2 && /[^01]/.test(digits))) fail('malformed number literal', start, j);
        value = BigInt((base === 16 ? '0x' : '0b') + digits);
      } else {
        while (j < src.length && (isDigit(src[j]) || src[j] === '_')) j++;
        if (src[j] === '.' && isDigit(src[j + 1] || '')) {
          isFloat = true;
          j++;
          while (j < src.length && (isDigit(src[j]) || src[j] === '_')) j++;
        }
        if ((src[j] === 'e' || src[j] === 'E') && (isDigit(src[j + 1] || '') || (/[+-]/.test(src[j + 1] || '') && isDigit(src[j + 2] || '')))) {
          isFloat = true;
          j += 2;
          while (j < src.length && isDigit(src[j])) j++;
        }
        const text = src.slice(start, j).replace(/_/g, '');
        value = isFloat ? parseFloat(text) : BigInt(text);
      }
      if (isIdentStart(src[j] || '')) {
        let k = j;
        while (k < src.length && isIdent(src[k])) k++;
        fail('a number cannot be followed directly by a name', start, k, `write \`${src.slice(start, j)} * ${src.slice(j, k)}\` for a product`);
      }
      if (!isFloat && value > 9223372036854775807n) fail('integer literal is too large for `int`', start, j, 'the largest `int` is 9223372036854775807; use a float literal like `1.0e20`');
      mark(push(isFloat ? 'float' : 'int', value, start, j, { raw: src.slice(start, j) }));
      i = j;
      continue;
    }

    if (isIdentStart(c)) {
      let j = i;
      while (j < src.length && isIdent(src[j])) j++;
      const word = src.slice(i, j);
      mark(push('name', word, i, j, KEYWORDS.has(word) ? { kw: true } : null));
      i = j;
      continue;
    }

    if (c === '"') {
      const tok = lexString(src, i, fail);
      mark(push('string', tok.parts, i, tok.end, { triple: tok.triple }));
      i = tok.end;
      continue;
    }
    if (c === "'") fail('strings use double quotes', i, i + 1, 'write "text" instead of \'text\'');

    let op = null;
    for (const candidate of OPERATORS) {
      if (src.startsWith(candidate, i)) {
        op = candidate;
        break;
      }
    }
    if (!op) fail(`unexpected character \`${c}\``, i, i + 1);
    if (OPEN[op]) {
      depth++;
      brackets.push({ op, s: i });
    } else if (op === ')' || op === ']' || op === '}') {
      const open = brackets.pop();
      if (!open) fail(`unmatched \`${op}\``, i, i + 1);
      if (OPEN[open.op] !== op) fail(`mismatched \`${op}\`: expected \`${OPEN[open.op]}\` to close the \`${open.op}\` opened earlier`, i, i + 1);
      depth--;
    }
    mark(push('op', op, i, i + op.length));
    i += op.length;
  }

  if (brackets.length) {
    const open = brackets[brackets.length - 1];
    fail(`unclosed \`${open.op}\``, open.s, open.s + 1, `add a matching \`${OPEN[open.op]}\``);
  }
  const end = src.length;
  if (tokens.length && !['newline', 'dedent', 'indent'].includes(last().t)) push('newline', null, end, end);
  for (const cm of pendingComments) {
    while (indents.length > 1 && indents[indents.length - 1] > cm.col) {
      indents.pop();
      push('dedent', null, end, end);
    }
    if (cm.col > indents[indents.length - 1]) {
      indents.push(cm.col);
      push('indent', null, cm.s, cm.s);
    }
    push('comment', cm.text, cm.s, cm.e, { own: true, blank: cm.blank });
    push('newline', null, cm.e, cm.e);
  }
  while (indents.length > 1) {
    indents.pop();
    push('dedent', null, end, end);
  }
  push('eof', null, end, end);
  return tokens;
}

const ESCAPES = { n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', '"': '"', '{': '{', '}': '}', e: '\x1b' };

/** a string literal; `{expr}` and `{expr:spec}` interpolate, `{{` and `}}` are braces */
function lexString(src, start, fail) {
  const triple = src.startsWith('"""', start);
  let i = start + (triple ? 3 : 1);
  const leadingNewline = triple && src[i] === '\n';
  if (leadingNewline) i++;
  const parts = [];
  let buf = '';
  const flush = () => {
    if (buf) parts.push({ lit: buf });
    buf = '';
  };
  for (;;) {
    if (i >= src.length) fail('unterminated string', start, start + 1, triple ? 'close it with """' : 'close it with "');
    const c = src[i];
    if (!triple && c === '\n') fail('unterminated string', start, i, 'close it on the same line, or use """ for multi-line text');
    if (triple ? src.startsWith('"""', i) : c === '"') {
      i += triple ? 3 : 1;
      break;
    }
    if (c === '\\') {
      const n = src[i + 1];
      if (n in ESCAPES) {
        buf += ESCAPES[n];
        i += 2;
        continue;
      }
      if (n === 'u' && src[i + 2] === '{') {
        const close = src.indexOf('}', i + 3);
        const hex = close > 0 ? src.slice(i + 3, close) : '';
        if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) fail('malformed unicode escape', i, close > 0 ? close + 1 : i + 2, 'write it like \\u{2764}');
        buf += String.fromCodePoint(parseInt(hex, 16));
        i = close + 1;
        continue;
      }
      fail(`unknown escape \`\\${n ?? ''}\``, i, i + 2, 'valid escapes: \\n \\t \\r \\0 \\\\ \\" \\{ \\} \\e \\u{...}');
    }
    if (c === '{') {
      if (src[i + 1] === '{') {
        buf += '{';
        i += 2;
        continue;
      }
      let j = i + 1;
      let d = 0;
      let specAt = -1;
      while (j < src.length) {
        const ch = src[j];
        if (ch === '\n' && !triple) break;
        if (ch === '"') {
          j++;
          while (j < src.length && src[j] !== '"' && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
          j++;
          continue;
        }
        if (ch === '(' || ch === '[' || ch === '{') d++;
        else if (ch === ')' || ch === ']') d--;
        else if (ch === '}') {
          if (d === 0) break;
          d--;
        } else if (ch === ':' && d === 0 && specAt < 0) specAt = j;
        j++;
      }
      if (src[j] !== '}') fail('unclosed `{` in string', i, i + 1, 'close the interpolation with `}`, or write `{{` for a literal brace');
      const exprEnd = specAt >= 0 ? specAt : j;
      const exprSrc = src.slice(i + 1, exprEnd);
      if (!exprSrc.trim()) fail('empty interpolation', i, j + 1, 'put an expression inside, like {name}');
      const spec = specAt >= 0 ? src.slice(specAt + 1, j) : null;
      if (spec !== null && !/^(<|>|\^)?\d*(,)?(\.\d+)?%?$/.test(spec)) {
        fail(`invalid format spec \`:${spec}\``, specAt, j, 'formats: `:.2` decimals, `:8` width, `:<8` `:>8` `:^8` alignment, `:,` grouping, `:.1%` percent');
      }
      flush();
      parts.push({ src: exprSrc, offset: i + 1, spec });
      i = j + 1;
      continue;
    }
    if (c === '}') {
      if (src[i + 1] === '}') {
        buf += '}';
        i += 2;
        continue;
      }
      fail('unmatched `}` in string', i, i + 1, 'write `}}` for a literal brace');
    }
    buf += c;
    i++;
  }
  flush();
  return { parts, end: i, triple: triple ? (leadingNewline ? 'block' : true) : false };
}
