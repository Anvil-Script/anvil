// The runtime for Anvil programs compiled to JavaScript (src/jsgen.js). It
// does what runtime/anvil.c does for native programs, with the same results:
// the same text for every value, the same errors with the same messages, the
// same random numbers for a seed. Ints are BigInts checked against the 64-bit
// range; text is a JavaScript string measured in Unicode characters.
//
// Everything outside the program goes through `io`, so the same runtime serves
// the playground in a browser and Node (the debugger, `anvil run --js`):
//   out(text), err(text)            program output and error output
//   readLine() -> string | null     a line of input; null at the end
//   args: string[]                  command-line arguments
//   readFile(path), writeFile(path, text, append), fileExists(path)
//   shell(command) -> string, env(name) -> string | null
//   now() -> seconds since 1970, mono() -> seconds, sleep(seconds)
//   keyPressed() -> string, size -> {width, height}
//   color, editor: booleans; source: {file, lines, files}

export const INT_MIN = -(1n << 63n);
export const INT_MAX = (1n << 63n) - 1n;
const U64 = (1n << 64n) - 1n;

/** a runtime error: the program stops with this message at this line */
export class AnvCrash extends Error {
  constructor(line, message) {
    super(message);
    this.line = line;
  }
}

/** exit(code) */
export class AnvExit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

const ASCII = /^[\x00-\x7f]*$/;
const SPACE = new Set([' ', '\t', '\n', '\r', '\v', '\f']);

/** the number of Unicode characters */
export function textLen(s) {
  if (ASCII.test(s)) return s.length;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xdc00 || c > 0xdfff) n++;
  }
  return n;
}

/** the characters of s, for indexing by character */
const chars = (s) => (ASCII.test(s) ? s.split('') : Array.from(s));

// ---- floats -----------------------------------------------------------------

/** a float the way Anvil prints it: Python's repr */
export function fmtFloat(v) {
  if (Number.isNaN(v)) return 'nan';
  if (v === Infinity) return 'inf';
  if (v === -Infinity) return '-inf';
  if (v === 0) return Object.is(v, -0) ? '-0.0' : '0.0';
  const [mant, ex] = Math.abs(v).toExponential().split('e');
  const digits = mant.replace('.', '').replace(/0+$/, '') || '0';
  const e = Number(ex);
  const n = digits.length;
  let out = v < 0 ? '-' : '';
  if (e >= -4 && e < 16) {
    if (e >= 0) {
      for (let i = 0; i <= e; i++) out += i < n ? digits[i] : '0';
      out += '.' + (n > e + 1 ? digits.slice(e + 1) : '0');
    } else {
      out += '0.' + '0'.repeat(-e - 1) + digits;
    }
  } else {
    out += digits[0] + (n > 1 ? '.' + digits.slice(1) : '');
    out += 'e' + (e < 0 ? '-' : '+') + String(Math.abs(e)).padStart(2, '0');
  }
  return out;
}

/** v with `p` decimals, rounded like C's printf("%.*f"): exact value, ties to even */
export function fixed(v, p) {
  if (Number.isNaN(v)) return v < 0 ? '-nan' : 'nan';
  if (!Number.isFinite(v)) return v < 0 ? '-inf' : 'inf';
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, v);
  const bits = view.getBigUint64(0);
  const neg = bits >> 63n === 1n;
  const expBits = Number((bits >> 52n) & 0x7ffn);
  let mant = bits & ((1n << 52n) - 1n);
  let exp;
  if (expBits === 0) exp = -1074;
  else {
    mant |= 1n << 52n;
    exp = expBits - 1075;
  }
  // |v| = mant * 2^exp; scaled = |v| * 10^p, rounded half to even
  let q;
  const scale = 10n ** BigInt(p);
  if (exp >= 0) q = (mant << BigInt(exp)) * scale;
  else {
    const num = mant * scale;
    const den = 1n << BigInt(-exp);
    q = num / den;
    const r2 = (num % den) * 2n;
    if (r2 > den || (r2 === den && q % 2n === 1n)) q += 1n;
  }
  let s = q.toString();
  if (p > 0) {
    s = s.padStart(p + 1, '0');
    s = s.slice(0, s.length - p) + '.' + s.slice(s.length - p);
  }
  return (neg ? '-' : '') + s;
}

// ---- format specs: {x:.2}, {x:>8}, {x:08,} -----------------------------------

function parseSpec(s) {
  const spec = { align: '', width: 0, commas: false, precision: -1, percent: false, zero: false };
  let i = 0;
  if ('<>^'.includes(s[i]) && s[i]) spec.align = s[i++];
  if (s[i] === '0' && !spec.align) spec.zero = true;
  while (s[i] >= '0' && s[i] <= '9') spec.width = spec.width * 10 + (s.charCodeAt(i++) - 48);
  if (s[i] === ',') {
    spec.commas = true;
    i++;
  }
  if (s[i] === '.') {
    i++;
    spec.precision = 0;
    while (s[i] >= '0' && s[i] <= '9') spec.precision = spec.precision * 10 + (s.charCodeAt(i++) - 48);
  }
  if (s[i] === '%') spec.percent = true;
  return spec;
}

function padOut(text, spec, defaultAlign) {
  const pad = Math.max(0, spec.width - textLen(text));
  if (spec.zero && pad > 0) {
    const sign = text[0] === '-' || text[0] === '+' ? 1 : 0;
    return text.slice(0, sign) + '0'.repeat(pad) + text.slice(sign);
  }
  const align = spec.align || defaultAlign;
  const left = align === '>' ? pad : align === '^' ? Math.floor(pad / 2) : 0;
  return ' '.repeat(left) + text + ' '.repeat(pad - left);
}

function addCommas(text) {
  const neg = text[0] === '-';
  const body = neg ? text.slice(1) : text;
  const dot = body.indexOf('.');
  const int = dot < 0 ? body : body.slice(0, dot);
  let out = '';
  for (let i = 0; i < int.length; i++) {
    out += int[i];
    const left = int.length - i - 1;
    if (left > 0 && left % 3 === 0) out += ',';
  }
  return (neg ? '-' : '') + out + (dot < 0 ? '' : body.slice(dot));
}

export function fmtFloatSpec(v, specText) {
  const spec = parseSpec(specText);
  if (spec.percent) {
    v *= 100;
    if (spec.precision < 0) spec.precision = 0;
  }
  let text = spec.precision >= 0 ? fixed(v, Math.min(spec.precision, 60)) : fmtFloat(v);
  if (spec.percent) text += '%';
  if (spec.commas && Number.isFinite(v)) text = addCommas(text);
  return padOut(text, spec, '>');
}

export function fmtIntSpec(v, specText) {
  const spec = parseSpec(specText);
  if (spec.precision >= 0 || spec.percent) return fmtFloatSpec(Number(v), specText);
  let text = v.toString();
  if (spec.commas) text = addCommas(text);
  return padOut(text, spec, '>');
}

export const fmtTextSpec = (t, specText) => padOut(t, parseSpec(specText), '<');

// ---- values: text, equality, order ------------------------------------------

/** text in quotes with escapes, as values inside lists and records print */
export function quote(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else if (c === 0x1b) out += '\\e';
    else if (c < 0x20) out += `\\u{${c.toString(16)}}`;
    else out += ch;
  }
  return out + '"';
}

/** compares by Unicode code point, which is the byte order of UTF-8 */
export function cmpText(a, b) {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    // surrogates (code points from U+10000) come after every other code unit
    const hx = x >= 0xd800 && x <= 0xdfff;
    const hy = y >= 0xd800 && y <= 0xdfff;
    if (hx !== hy) return hx ? 1 : -1;
    return x < y ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

/** a map whose keys compare by value, kept in the order they were added */
export class AMap {
  constructor(keyD) {
    this.keyD = keyD;
    this.m = new Map();
  }
  key(k) {
    const d = this.keyD;
    return d.k === 'int' || d.k === 'text' || d.k === 'bool' || d.k === 'float' ? k : keyString(d, k);
  }
  get size() {
    return this.m.size;
  }
  set(k, v) {
    const key = this.key(k);
    const e = this.m.get(key);
    if (e) e.v = v;
    else this.m.set(key, { k, v });
  }
  entry(k) {
    return this.m.get(this.key(k));
  }
  has(k) {
    return this.m.has(this.key(k));
  }
  delete(k) {
    return this.m.delete(this.key(k));
  }
  clear() {
    this.m.clear();
  }
  values() {
    return this.m.values();
  }
}

function keyString(d, v) {
  switch (d.k) {
    case 'int': return 'i' + v;
    case 'float': return 'f' + (Object.is(v, -0) ? 0 : v);
    case 'bool': return v ? 'T' : 'F';
    case 'text': return JSON.stringify(v);
    case 'tuple': return '(' + d.items.map((x, i) => keyString(x, v[i])).join(',') + ')';
    case 'opt': return v === null ? 'N' : 'S' + keyString(d.of, v);
    case 'enum': {
      const variant = d.variants[v.tag];
      return `E${v.tag}(` + variant.fields.map((f) => keyString(f.d, v[f.c])).join(',') + ')';
    }
    case 'list': return '[' + v.map((x) => keyString(d.of, x)).join(',') + ']';
    default: return JSON.stringify(show(d, v, true));
  }
}

let depth = 0;

/** a value as text; nested text is quoted */
export function show(d, v, quoted) {
  switch (d.k) {
    case 'int': return v.toString();
    case 'float': return fmtFloat(v);
    case 'bool': return v ? 'true' : 'false';
    case 'text': return quoted ? quote(v) : v;
    case 'nil': return 'none';
    case 'nothing': return '';
    case 'fn': return '<function>';
    case 'cptr': return '<cptr>';
    case 'opt':
      if (v === null) return 'none';
      return d.of.k === 'text' ? (quoted ? quote(v) : v) : show(d.of, v, true);
    case 'tuple': return '(' + d.items.map((x, i) => show(x, v[i], true)).join(', ') + ')';
    case 'set': {
      const parts = [];
      for (const e of v.values()) parts.push(show(d.of, e.k, true));
      return '{' + parts.join(', ') + '}';
    }
    case 'list': {
      if (depth > 6) return '[...]';
      depth++;
      try {
        return '[' + v.map((x) => show(d.of, x, true)).join(', ') + ']';
      } finally {
        depth--;
      }
    }
    case 'map': {
      if (depth > 6) return '{...}';
      depth++;
      try {
        const parts = [];
        for (const e of v.values()) parts.push(show(d.key, e.k, true) + ': ' + show(d.val, e.v, true));
        return '{' + parts.join(', ') + '}';
      } finally {
        depth--;
      }
    }
    case 'thing': {
      if (v === null) return 'none';
      if (depth > 6) return d.name + '(...)';
      depth++;
      try {
        return d.name + '(' + d.fields.map((f) => f.name + ': ' + show(f.d, v[f.c], true)).join(', ') + ')';
      } finally {
        depth--;
      }
    }
    case 'enum': {
      if (depth > 6) return '...';
      depth++;
      try {
        const variant = d.variants[v.tag];
        if (!variant.fields.length) return variant.name;
        return variant.name + '(' + variant.fields.map((f) => f.name + ': ' + show(f.d, v[f.c], true)).join(', ') + ')';
      } finally {
        depth--;
      }
    }
  }
  return String(v);
}

export function eq(d, a, b) {
  switch (d.k) {
    case 'int': case 'float': case 'bool': case 'text': case 'fn': case 'cptr': return a === b;
    case 'nil': return true;
    case 'opt': return a === null || b === null ? a === b : eq(d.of, a, b);
    case 'tuple': return d.items.every((x, i) => eq(x, a[i], b[i]));
    case 'list':
      if (a === b) return true;
      if (!a || !b || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!eq(d.of, a[i], b[i])) return false;
      return true;
    case 'map':
    case 'set': {
      if (a === b) return true;
      if (!a || !b || a.size !== b.size) return false;
      for (const e of a.values()) {
        const f = b.entry(e.k);
        if (!f) return false;
        if (d.k === 'map' && !eq(d.val, e.v, f.v)) return false;
      }
      return true;
    }
    case 'thing':
      if (a === b) return true;
      if (!a || !b) return false;
      return d.fields.every((f) => eq(f.d, a[f.c], b[f.c]));
    case 'enum': {
      if (a === b) return true;
      if (!a || !b || a.tag !== b.tag) return false;
      return d.variants[a.tag].fields.every((f) => eq(f.d, a[f.c], b[f.c]));
    }
  }
  return a === b;
}

export function cmp(d, a, b) {
  switch (d.k) {
    case 'int': case 'float': case 'bool': return a < b ? -1 : a > b ? 1 : 0;
    case 'text': return cmpText(a, b);
    case 'tuple':
      for (let i = 0; i < d.items.length; i++) {
        const c = cmp(d.items[i], a[i], b[i]);
        if (c) return c;
      }
      return 0;
    case 'list': {
      const n = Math.min(a.length, b.length);
      for (let i = 0; i < n; i++) {
        const c = cmp(d.of, a[i], b[i]);
        if (c) return c;
      }
      return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
    }
  }
  return 0;
}

export const less = (d, a, b) => (d.k === 'int' || d.k === 'float' || d.k === 'bool' ? a < b : cmp(d, a, b) < 0);

// ---- the runtime a program runs with ------------------------------------------

export function createRuntime(io) {
  const R = {};
  let outBuf = '';
  const lineBuffered = io.lineBuffered !== false;
  const flush = () => {
    if (outBuf) {
      io.out(outBuf);
      outBuf = '';
    }
  };
  const write = (s) => {
    outBuf += s;
    if (outBuf.length > 32768) flush();
  };
  const lineEnd = () => {
    outBuf += '\n';
    if (lineBuffered || outBuf.length > 32768) flush();
  };
  const crash = (line, message) => {
    // the debugger stops here, with the program's variables still there
    if (io.onCrash) io.onCrash(line, message);
    throw new AnvCrash(line, message);
  };
  R.flush = flush;
  R.crash = crash;
  R.AnvCrash = AnvCrash;
  R.AnvExit = AnvExit;
  R.textLen = textLen;
  R.show = show;
  R.eq = eq;
  R.cmp = cmp;
  R.cmpText = cmpText;
  R.less = less;
  R.fmtFloat = fmtFloat;
  R.fmtFloatSpec = fmtFloatSpec;
  R.fmtIntSpec = fmtIntSpec;
  R.fmtTextSpec = fmtTextSpec;

  /** the report written to error output, as native programs write it */
  R.report = (line, message) => {
    flush();
    const color = !!io.colorErr;
    const red = color ? '\x1b[1;31m' : '';
    const blue = color ? '\x1b[1;34m' : '';
    const bold = color ? '\x1b[1m' : '';
    const reset = color ? '\x1b[0m' : '';
    let text = '';
    if (io.editor) text += `\x1b]anvil;crash;${line}\x07`;
    text += `${red}runtime error${reset}${bold}: ${message}${reset}\n`;
    const src = io.source || {};
    if (line >= 1) {
      let file = src.file || 'program.anvil';
      let local = line;
      const files = src.files || [];
      for (let i = files.length - 1; i >= 0; i--) {
        if (line >= files[i].startLine) {
          file = files[i].name;
          local = line - files[i].startLine + 1;
          break;
        }
      }
      const width = String(local).length;
      text += `${' '.repeat(width + 1)}${blue}-->${reset} ${file}:${local}\n`;
      if (src.lines && line <= src.lines.length) {
        text += `${' '.repeat(width)} ${blue}|${reset}\n`;
        text += `${blue}${local} |${reset} ${src.lines[line - 1]}\n`;
        text += `${' '.repeat(width)} ${blue}|${reset}\n`;
      }
    }
    io.err(text);
  };

  // -- whole numbers: 64-bit, with overflow checks
  const range = (r, line, what) => {
    if (r > INT_MAX || r < INT_MIN) crash(line, `integer overflow: attempt to ${what} past the range of \`int\``);
    return r;
  };
  R.add = (a, b, line) => range(a + b, line, 'add');
  R.sub = (a, b, line) => range(a - b, line, 'subtract');
  R.mul = (a, b, line) => range(a * b, line, 'multiply');
  R.neg = (a, line) => range(-a, line, 'negate');
  R.idiv = (a, b, line) => {
    if (b === 0n) crash(line, 'division by zero');
    if (b === -1n) return R.neg(a, line);
    let q = a / b;
    if (a % b !== 0n && a < 0n !== b < 0n) q -= 1n;
    return q;
  };
  R.mod = (a, b, line) => {
    if (b === 0n) crash(line, 'modulo by zero');
    if (b === -1n) return 0n;
    let r = a % b;
    if (r !== 0n && r < 0n !== b < 0n) r += b;
    return r;
  };
  R.ipow = (base, exp, line) => {
    if (exp < 0n) crash(line, 'negative exponent in an `int` power; use a `float` base, like `2.0 ** -1`');
    let result = 1n;
    while (exp > 0n) {
      if (exp & 1n) result = R.mul(result, base, line);
      exp >>= 1n;
      if (exp) base = R.mul(base, base, line);
    }
    return result;
  };
  R.fmod = (a, b) => {
    let r = a % b;
    if (r !== 0 && r < 0 !== b < 0) r += b;
    return r;
  };
  R.absI = (a, line) => (a < 0n ? R.neg(a, line) : a);
  R.toInt = (v, line, what) => {
    if (Number.isNaN(v) || v >= 9223372036854775807 || v < -9223372036854775808) crash(line, `cannot ${what} ${fmtFloat(v)} to \`int\`: out of range`);
    return BigInt(Math.trunc(v));
  };
  /** C's round(): halfway cases away from zero */
  const roundAway = (x) => (x < 0 ? -Math.round(-x) : Math.round(x));
  R.round = (v, line) => R.toInt(roundAway(v), line, 'round');
  R.roundDigits = (v, digits) => {
    if (digits > 300n) return v;
    const scale = Math.pow(10, Number(digits));
    const r = roundAway(v * scale) / scale;
    return Number.isFinite(r) ? r : v;
  };
  R.minI = (a, b) => (b < a ? b : a);
  R.maxI = (a, b) => (b > a ? b : a);
  R.clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  R.rangeCount = (from, to, step, incl) => {
    if (step > 0n) return incl ? (to >= from ? (to - from) / step + 1n : 0n) : to > from ? (to - from - 1n) / step + 1n : 0n;
    return incl ? (from >= to ? (from - to) / -step + 1n : 0n) : from > to ? (from - to - 1n) / -step + 1n : 0n;
  };
  R.frangeCount = (from, to, step, incl) => {
    if (step > 0) return incl ? (to >= from ? Math.floor((to - from) / step + 1e-9) + 1 : 0) : to > from ? Math.ceil((to - from) / step - 1e-9) : 0;
    return incl ? (from >= to ? Math.floor((from - to) / -step + 1e-9) + 1 : 0) : from > to ? Math.ceil((from - to) / -step - 1e-9) : 0;
  };
  R.inRange = (x, lo, hi, incl, step, isInt) => {
    const up = x >= lo && (incl ? x <= hi : x < hi);
    if (step === null) return up;
    const down = x <= lo && (incl ? x >= hi : x > hi);
    if (isInt) {
      if (step > 0n) return up && (x - lo) % step === 0n;
      return step < 0n && down && (lo - x) % -step === 0n;
    }
    return step > 0 ? up : step < 0 && down;
  };

  // -- conversions
  const showForError = (t) => (t.length > 72 ? `"${t.slice(0, 68)}..."` : `"${t}"`);
  const trimText = (t) => {
    let a = 0;
    let b = t.length;
    while (a < b && SPACE.has(t[a])) a++;
    while (b > a && SPACE.has(t[b - 1])) b--;
    return t.slice(a, b);
  };
  R.parseInt = (t) => {
    const s = trimText(t);
    let i = 0;
    let neg = false;
    if (!s.length) return null;
    if (s[0] === '-' || s[0] === '+') {
      neg = s[0] === '-';
      i++;
    }
    if (i >= s.length) return null;
    let v = 0n;
    let digit = false;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === '_' && digit) continue;
      if (c < '0' || c > '9') return null;
      digit = true;
      v = v * 10n + BigInt(c.charCodeAt(0) - 48);
      if (v > U64) return null;
    }
    if (!digit) return null;
    if (neg) return v > INT_MAX + 1n ? null : -v;
    return v > INT_MAX ? null : v;
  };
  R.parseFloat = (t) => {
    const s0 = trimText(t);
    if (!s0.length || s0.length > 400) return null;
    const s = s0.replace(/_/g, '');
    if (/^0[xX]/.test(s)) return null;
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return Number(s);
    if (/^[+-]?(inf|infinity)$/i.test(s)) return s[0] === '-' ? -Infinity : Infinity;
    if (/^[+-]?nan(\([0-9A-Za-z_]*\))?$/i.test(s)) return NaN;
    return null;
  };
  R.intOfText = (t, line) => {
    const v = R.parseInt(t);
    if (v !== null) return v;
    if (R.parseFloat(t) !== null) crash(line, `cannot convert ${showForError(t)} to \`int\`: it has a fractional part; convert to \`float\` first`);
    return crash(line, `cannot convert ${showForError(t)} to \`int\``);
  };
  R.floatOfText = (t, line) => {
    const v = R.parseFloat(t);
    return v !== null ? v : crash(line, `cannot convert ${showForError(t)} to \`float\``);
  };
  R.boolOfText = (t, line) => {
    const s = R.lower(trimText(t));
    if (['true', 'yes', 'y', '1', 'on'].includes(s)) return true;
    if (['false', 'no', 'n', '0', 'off'].includes(s)) return false;
    return crash(line, `cannot convert ${showForError(t)} to \`bool\`: expected "true" or "false"`);
  };
  R.char = (code, line) => {
    if (code < 0n || code > 0x10ffffn || (code >= 0xd800n && code <= 0xdfffn)) crash(line, `${code} is not a valid Unicode code point`);
    return String.fromCodePoint(Number(code));
  };
  R.code = (t, line) => {
    const n = textLen(t);
    if (n !== 1) crash(line, `code() expects a single character, found a string of length ${n}`);
    return BigInt(t.codePointAt(0));
  };
  const inBase = (v, base, prefix) => (v < 0n ? '-' + prefix + (-v).toString(base) : prefix + v.toString(base));
  R.hex = (v) => inBase(v, 16, '0x');
  R.bin = (v) => inBase(v, 2, '0b');

  // -- text
  R.trim = trimText;
  R.upper = (t) => t.replace(/[a-z]+/g, (s) => s.toUpperCase());
  R.lower = (t) => t.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  R.capitalize = (t) => {
    const l = R.lower(t);
    return l.length && l.charCodeAt(0) < 0x80 ? R.upper(l[0]) + l.slice(1) : l;
  };
  R.reversed = (t) => chars(t).reverse().join('');
  R.textAt = (t, i, line) => {
    const cs = chars(t);
    const j = i < 0n ? i + BigInt(cs.length) : i;
    if (j < 0n || j >= BigInt(cs.length)) crash(line, `index ${i} is out of bounds for a string of length ${cs.length}`);
    return cs[Number(j)];
  };
  R.textSlice = (t, from, to, incl, step) => {
    const cs = chars(t);
    const n = BigInt(cs.length);
    if (from < 0n) from += n;
    if (to < 0n) to += n;
    if (incl) to += 1n;
    if (from < 0n) from = 0n;
    if (to > n) to = n;
    if (from >= to) return '';
    if (step <= 1n) return cs.slice(Number(from), Number(to)).join('');
    let out = '';
    for (let i = from; i < to; i += step) out += cs[Number(i)];
    return out;
  };
  R.find = (t, sub) => {
    const at = t.indexOf(sub);
    return at < 0 ? -1n : BigInt(textLen(t.slice(0, at)));
  };
  R.count = (t, sub) => {
    if (!sub.length) return BigInt(textLen(t)) + 1n;
    let n = 0n;
    let at = 0;
    while ((at = t.indexOf(sub, at)) >= 0) {
      n++;
      at += sub.length;
    }
    return n;
  };
  R.replace = (t, a, b) => (a.length ? t.split(a).join(b) : t);
  R.repeat = (t, n, line) => {
    if (n <= 0n || !t.length) return '';
    if (BigInt(new TextEncoder().encode(t).length) > (1n << 40n) / n) crash(line, `repeated string is too large (${n} copies)`);
    return t.repeat(Number(n));
  };
  R.split = (t, sep, line) => {
    if (!sep.length) crash(line, 'cannot split on an empty separator; use `.chars()` to get the characters');
    return t.split(sep);
  };
  R.words = (t) => {
    const out = [];
    let i = 0;
    while (i < t.length) {
      while (i < t.length && SPACE.has(t[i])) i++;
      const start = i;
      while (i < t.length && !SPACE.has(t[i])) i++;
      if (i > start) out.push(t.slice(start, i));
    }
    return out;
  };
  R.lines = (t) => {
    const out = [];
    let start = 0;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '\n') {
        const end = i > start && t[i - 1] === '\r' ? i - 1 : i;
        out.push(t.slice(start, end));
        start = i + 1;
      }
    }
    if (start < t.length) out.push(t.slice(start));
    return out;
  };
  R.chars = (t) => chars(t);
  R.isNumber = (t) => R.parseFloat(t) !== null;
  R.ansi = (t, code, reset) => (io.color ? `\x1b[${code}m${t}\x1b[${reset}m` : t);

  // -- lists
  R.lidx = (l, i, line) => {
    const n = BigInt(l.length);
    if (i >= 0n && i < n) return Number(i);
    const j = i + n;
    if (i >= 0n || j < 0n) crash(line, `index ${i} is out of bounds for a list of length ${l.length}`);
    return Number(j);
  };
  R.lget = (l, i, line) => l[R.lidx(l, i, line)];
  R.lset = (l, i, v, line) => {
    l[R.lidx(l, i, line)] = v;
  };
  R.insert = (l, i, v) => {
    const n = BigInt(l.length);
    if (i < 0n) i += n;
    if (i < 0n) i = 0n;
    if (i > n) i = n;
    l.splice(Number(i), 0, v);
  };
  R.pop = (l, line) => (l.length ? l.pop() : crash(line, 'pop from an empty list'));
  R.popAt = (l, i, line) => l.splice(R.lidx(l, i, line), 1)[0];
  R.indexOf = (d, l, v) => {
    for (let i = 0; i < l.length; i++) if (eq(d, l[i], v)) return i;
    return -1;
  };
  R.lcount = (d, l, v) => {
    let n = 0n;
    for (const x of l) if (eq(d, x, v)) n++;
    return n;
  };
  R.lremove = (d, l, v) => {
    const i = R.indexOf(d, l, v);
    if (i < 0) return false;
    l.splice(i, 1);
    return true;
  };
  R.repeatList = (l, n, line) => {
    if (n <= 0n || !l.length) return [];
    if (BigInt(l.length) > (1n << 36n) / n) crash(line, 'repeated list is too large');
    const out = [];
    for (let i = 0n; i < n; i++) out.push(...l);
    return out;
  };
  R.lslice = (l, from, to, incl, step) => {
    const n = BigInt(l.length);
    if (from < 0n) from += n;
    if (to < 0n) to += n;
    if (incl) to += 1n;
    if (from < 0n) from = 0n;
    if (to > n) to = n;
    if (step < 1n) step = 1n;
    const out = [];
    for (let i = from; i < to; i += step) out.push(l[Number(i)]);
    return out;
  };
  R.first = (l, line) => (l.length ? l[0] : crash(line, 'first element of an empty list'));
  R.last = (l, line) => (l.length ? l[l.length - 1] : crash(line, 'last element of an empty list'));
  R.sort = (d, l) => {
    l.sort((a, b) => (less(d, a, b) ? -1 : less(d, b, a) ? 1 : 0));
  };
  R.lmin = (d, l, line) => {
    if (!l.length) crash(line, 'min() of an empty list');
    let best = l[0];
    for (let i = 1; i < l.length; i++) if (less(d, l[i], best)) best = l[i];
    return best;
  };
  R.lmax = (d, l, line) => {
    if (!l.length) crash(line, 'max() of an empty list');
    let best = l[0];
    for (let i = 1; i < l.length; i++) if (less(d, best, l[i])) best = l[i];
    return best;
  };
  R.sumI = (l, line) => {
    let total = 0n;
    for (const x of l) total = R.add(total, x, line);
    return total;
  };
  R.sumF = (l) => {
    let total = 0;
    for (const x of l) total += x;
    return total;
  };
  R.unique = (d, l) => {
    const out = [];
    for (const x of l) if (R.indexOf(d, out, x) < 0) out.push(x);
    return out;
  };
  /** indexes of keys in key order; equal keys keep their order */
  R.argsort = (d, keys) => keys.map((_, i) => i).sort((i, j) => (less(d, keys[i], keys[j]) ? -1 : less(d, keys[j], keys[i]) ? 1 : 0));

  // -- maps and sets
  R.newMap = (keyD) => new AMap(keyD);
  R.mapOf = (keyD, pairs) => {
    const m = new AMap(keyD);
    for (const [k, v] of pairs) m.set(k, v);
    return m;
  };
  R.setOf = (keyD, items) => {
    const m = new AMap(keyD);
    for (const k of items) m.set(k, true);
    return m;
  };
  R.mget = (keyD, m, k, line) => {
    const e = m.entry(k);
    if (!e) crash(line, `key not found in map: ${show(keyD, k, true)}`);
    return e.v;
  };
  R.mgetOr = (m, k, d) => {
    const e = m.entry(k);
    return e ? e.v : d;
  };
  R.mgetOpt = (m, k) => {
    const e = m.entry(k);
    return e ? e.v : null;
  };
  R.keys = (m) => Array.from(m.values(), (e) => e.k);
  R.vals = (m) => Array.from(m.values(), (e) => e.v);
  R.mcopy = (m) => {
    const r = new AMap(m.keyD);
    for (const e of m.values()) r.set(e.k, e.v);
    return r;
  };
  R.union = (a, b) => {
    const r = R.mcopy(a);
    for (const e of b.values()) r.set(e.k, true);
    return r;
  };
  R.intersect = (a, b) => {
    const r = new AMap(a.keyD);
    for (const e of a.values()) if (b.has(e.k)) r.set(e.k, true);
    return r;
  };
  R.minus = (a, b) => {
    const r = new AMap(a.keyD);
    for (const e of a.values()) if (!b.has(e.k)) r.set(e.k, true);
    return r;
  };

  // -- none
  R.nn = (v, line, message) => (v === null ? crash(line, message) : v);

  // -- random numbers: xoshiro256** seeded through splitmix64, as in the C runtime
  const state = [0n, 0n, 0n, 0n];
  R.seedRandom = (seed) => {
    let x = BigInt.asUintN(64, seed);
    for (let i = 0; i < 4; i++) {
      x = (x + 0x9e3779b97f4a7c15n) & U64;
      let z = x;
      z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & U64;
      z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & U64;
      state[i] = z ^ (z >> 31n);
    }
  };
  const rotl = (x, k) => ((x << BigInt(k)) | (x >> BigInt(64 - k))) & U64;
  const next = () => {
    const result = (rotl((state[1] * 5n) & U64, 7) * 9n) & U64;
    const t = (state[1] << 17n) & U64;
    state[2] ^= state[0];
    state[3] ^= state[1];
    state[1] ^= state[2];
    state[0] ^= state[3];
    state[2] ^= t;
    state[3] = rotl(state[3], 45);
    return result;
  };
  R.randInt = (lo, hi, line) => {
    if (lo > hi) crash(line, `random_int() with an empty range: ${lo} > ${hi}`);
    const range = BigInt.asUintN(64, hi - lo + 1n);
    if (range === 0n) return BigInt.asIntN(64, next());
    let m = next() * range;
    let l = m & U64;
    if (l < range) {
      const floor = BigInt.asUintN(64, -range) % range;
      while (l < floor) {
        m = next() * range;
        l = m & U64;
      }
    }
    return lo + (m >> 64n);
  };
  R.randFloat = (lo, hi) => lo + (hi - lo) * (Number(next() >> 11n) * 2 ** -53);
  R.lrandom = (l, line) => (l.length ? l[Number(R.randInt(0n, BigInt(l.length - 1), line))] : crash(line, 'pick from an empty list'));
  R.randChar = (t, line) => {
    const cs = chars(t);
    if (!cs.length) crash(line, "random can't pick from empty text");
    return cs[Number(R.randInt(0n, BigInt(cs.length - 1), line))];
  };
  R.shuffle = (l) => {
    for (let i = l.length - 1; i > 0; i--) {
      const j = Number(R.randInt(0n, BigInt(i), 0));
      const t = l[i];
      l[i] = l[j];
      l[j] = t;
    }
  };
  {
    // like the C runtime, a program starts from an unpredictable seed
    const words = new Uint32Array(2);
    if (globalThis.crypto && globalThis.crypto.getRandomValues) globalThis.crypto.getRandomValues(words);
    else words[0] = Date.now() >>> 0;
    R.seedRandom((BigInt(words[0]) << 32n) | BigInt(words[1]));
  }

  // -- output, input and the outside world
  R.print = (texts, end) => {
    write(texts.join(' '));
    if (end === null) lineEnd();
    else {
      write(end);
      if (lineBuffered) flush();
    }
  };
  R.write = write;
  R.lineEnd = lineEnd;
  let stdinDone = false;
  const readLine = () => {
    flush();
    const line = io.readLine();
    if (line === null) {
      stdinDone = true;
      return '';
    }
    return line.replace(/\r+$/, '');
  };
  R.prompt = (prompt, has, line) => {
    if (has) write(prompt);
    flush();
    if (io.editor) io.err('\x1b]anvil;ask\x07');
    const answer = readLine();
    if (stdinDone && !answer.length) crash(line, 'unexpected end of input');
    return answer;
  };
  R.inputLines = () => {
    const out = [];
    for (;;) {
      const l = readLine();
      if (stdinDone && !l.length) break;
      out.push(l);
    }
    return out;
  };
  const start = io.mono();
  R.time = () => io.mono() - start;
  R.now = () => io.now();
  R.sleep = (s) => {
    flush();
    if (s > 0) io.sleep(Math.min(s, 1e9));
  };
  R.args = () => [...(io.args || [])];
  R.env = (name) => io.env(name);
  R.shell = (cmd, line) => {
    flush();
    try {
      return io.shell(cmd);
    } catch (error) {
      return crash(line, `cannot run the command: ${error.message}`);
    }
  };
  R.readFile = (path, line) => {
    try {
      return io.readFile(path);
    } catch (error) {
      return crash(line, `cannot open "${path}": ${error.message}`);
    }
  };
  R.writeFile = (path, text, append, line) => {
    try {
      io.writeFile(path, text, append);
    } catch (error) {
      crash(line, `cannot write "${path}": ${error.message}`);
    }
  };
  R.fileExists = (path) => {
    try {
      return io.fileExists(path);
    } catch {
      return false;
    }
  };
  R.clearScreen = () => {
    write('\x1b[2J\x1b[H');
    if (lineBuffered) flush();
  };
  R.cursor = (show) => {
    write(show ? '\x1b[?25h' : '\x1b[?25l');
    if (lineBuffered) flush();
  };
  R.moveCursor = (row, col) => write(`\x1b[${row < 1n ? 1n : row};${col < 1n ? 1n : col}H`);
  R.terminalSize = (width) => BigInt((io.size && (width ? io.size.width : io.size.height)) || (width ? 80 : 24));
  R.keyPressed = () => {
    flush();
    return (io.keyPressed && io.keyPressed()) || '';
  };
  R.exit = (code) => {
    flush();
    throw new AnvExit(Number(code));
  };
  R.formatTime = (t, fmt) => strftime(new Date(t * 1000), fmt);
  R.check = (ok, line, cond, msg, hasMsg) => {
    if (!ok) crash(line, `assertion failed: ${hasMsg ? msg : cond}`);
  };
  return R;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** C's strftime for the common conversions, in local time */
function strftime(d, fmt) {
  const two = (n) => String(n).padStart(2, '0');
  const dayOfYear = Math.floor((d - new Date(d.getFullYear(), 0, 1)) / 86400000) + 1;
  const h12 = d.getHours() % 12 || 12;
  const map = {
    Y: () => String(d.getFullYear()),
    y: () => two(d.getFullYear() % 100),
    m: () => two(d.getMonth() + 1),
    d: () => two(d.getDate()),
    e: () => String(d.getDate()).padStart(2, ' '),
    H: () => two(d.getHours()),
    I: () => two(h12),
    M: () => two(d.getMinutes()),
    S: () => two(d.getSeconds()),
    p: () => (d.getHours() < 12 ? 'AM' : 'PM'),
    j: () => String(dayOfYear).padStart(3, '0'),
    a: () => DAYS[d.getDay()].slice(0, 3),
    A: () => DAYS[d.getDay()],
    b: () => MONTHS[d.getMonth()].slice(0, 3),
    h: () => MONTHS[d.getMonth()].slice(0, 3),
    B: () => MONTHS[d.getMonth()],
    u: () => String(d.getDay() || 7),
    w: () => String(d.getDay()),
    F: () => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`,
    T: () => `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`,
    R: () => `${two(d.getHours())}:${two(d.getMinutes())}`,
    D: () => `${two(d.getMonth() + 1)}/${two(d.getDate())}/${two(d.getFullYear() % 100)}`,
    s: () => String(Math.floor(d.getTime() / 1000)),
    z: () => {
      const off = -d.getTimezoneOffset();
      return (off >= 0 ? '+' : '-') + two(Math.floor(Math.abs(off) / 60)) + two(Math.abs(off) % 60);
    },
    n: () => '\n',
    t: () => '\t',
    '%': () => '%',
  };
  return fmt.replace(/%([A-Za-z%])/g, (all, c) => (map[c] ? map[c]() : all));
}
