// The playground's output: a small terminal. It understands what Anvil
// programs write: lines, \r, clear_screen(), move_cursor(), text styles
// (SGR) and the cursor show/hide codes. Only changed rows are redrawn.

const MAX_ROWS = 4000;
const PLAIN = '';

export class Term {
  constructor(el) {
    this.el = el;
    this.reset();
  }

  reset() {
    this.rows = [[]];
    this.nodes = [];
    this.r = 0;
    this.c = 0;
    this.style = { fg: null, bg: null, bold: false, dim: false, italic: false, under: false, inverse: false };
    this.key = PLAIN;
    this.kind = '';
    this.rest = '';
    this.blank = true;
    this.dirty = new Set([0]);
    this.full = true;
    this.el.replaceChildren();
    this.schedule();
  }

  get text() {
    return this.rows.map((row) => row.map((cell) => cell[0]).join('')).join('\n').replace(/\s+$/, '');
  }

  /** shown until something is written */
  placeholder(text) {
    this.reset();
    const el = document.createElement('div');
    el.className = 'empty';
    el.textContent = text;
    this.el.append(el);
  }

  /** text written by the program; `kind` marks the error stream, echoed input and notes */
  write(text, kind = '') {
    if (this.blank) {
      this.blank = false;
      this.el.replaceChildren();
    }
    this.kind = kind;
    text = this.rest + text;
    this.rest = '';
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\x1b') {
        const used = this.escape(text, i);
        if (used < 0) {
          this.rest = text.slice(i);
          break;
        }
        i += used;
        continue;
      }
      if (ch === '\n') this.newline();
      else if (ch === '\r') this.c = 0;
      else if (ch === '\t') {
        const to = (Math.floor(this.c / 8) + 1) * 8;
        while (this.c < to) this.put(' ');
      } else if (ch === '\b') this.c = Math.max(0, this.c - 1);
      else if (ch >= ' ' || ch > '\x7f') {
        const code = text.codePointAt(i);
        const s = String.fromCodePoint(code);
        this.put(s);
        i += s.length;
        continue;
      }
      i++;
    }
    this.kind = '';
    this.schedule();
  }

  put(s) {
    const row = this.row(this.r);
    while (row.length < this.c) row.push([' ', PLAIN]);
    row[this.c] = [s, this.kind ? (this.key ? `${this.key} ${this.kind}` : this.kind) : this.key];
    this.c++;
    this.dirty.add(this.r);
  }

  row(r) {
    while (this.rows.length <= r) {
      this.rows.push([]);
      this.dirty.add(this.rows.length - 1);
    }
    return this.rows[r];
  }

  newline() {
    this.r++;
    this.c = 0;
    this.row(this.r);
    if (this.rows.length > MAX_ROWS) {
      const drop = this.rows.length - MAX_ROWS;
      this.rows.splice(0, drop);
      for (const node of this.nodes.splice(0, drop)) node && node.remove();
      this.r -= drop;
      const moved = new Set();
      for (const d of this.dirty) if (d - drop >= 0) moved.add(d - drop);
      this.dirty = moved;
    }
  }

  /** an escape sequence at text[i]: the number of characters it takes, or -1 if it is cut off */
  escape(text, i) {
    const next = text[i + 1];
    if (next === undefined) return -1;
    if (next === ']') {
      // operating system command, up to BEL or ESC \
      const bel = text.indexOf('\x07', i);
      const st = text.indexOf('\x1b\\', i + 2);
      if (bel < 0 && st < 0) return -1;
      const end = bel >= 0 && (st < 0 || bel < st) ? bel + 1 : st + 2;
      return end - i;
    }
    if (next !== '[') return 2;
    let j = i + 2;
    while (j < text.length && /[0-9;?]/.test(text[j])) j++;
    if (j >= text.length) return -1;
    const params = text.slice(i + 2, j);
    this.csi(params, text[j]);
    return j + 1 - i;
  }

  csi(params, final) {
    const nums = params.replace('?', '').split(';').map((n) => (n === '' ? NaN : Number(n)));
    const n = (k, d) => (Number.isFinite(nums[k]) ? nums[k] : d);
    switch (final) {
      case 'm':
        this.sgr(params === '' ? [0] : nums.map((x) => (Number.isFinite(x) ? x : 0)));
        break;
      case 'H':
      case 'f':
        this.r = Math.max(0, n(0, 1) - 1);
        this.c = Math.max(0, n(1, 1) - 1);
        this.row(this.r);
        break;
      case 'A': this.r = Math.max(0, this.r - n(0, 1)); break;
      case 'B': this.r += n(0, 1); this.row(this.r); break;
      case 'C': this.c += n(0, 1); break;
      case 'D': this.c = Math.max(0, this.c - n(0, 1)); break;
      case 'G': this.c = Math.max(0, n(0, 1) - 1); break;
      case 'J':
        if (n(0, 0) === 2 || n(0, 0) === 3) {
          // a cleared screen starts the output again
          this.rows = [[]];
          for (const node of this.nodes) node && node.remove();
          this.nodes = [];
          this.dirty = new Set([0]);
        } else if (n(0, 0) === 0) {
          this.rows[this.r] = this.row(this.r).slice(0, this.c);
          this.rows.length = this.r + 1;
          for (const node of this.nodes.splice(this.r + 1)) node && node.remove();
          this.dirty.add(this.r);
        }
        break;
      case 'K': {
        const row = this.row(this.r);
        const mode = n(0, 0);
        if (mode === 0) row.length = Math.min(row.length, this.c);
        else if (mode === 1) for (let k = 0; k <= this.c && k < row.length; k++) row[k] = [' ', PLAIN];
        else row.length = 0;
        this.dirty.add(this.r);
        break;
      }
    }
  }

  sgr(codes) {
    const s = this.style;
    for (let k = 0; k < codes.length; k++) {
      const c = codes[k];
      if (c === 0) Object.assign(s, { fg: null, bg: null, bold: false, dim: false, italic: false, under: false, inverse: false });
      else if (c === 1) s.bold = true;
      else if (c === 2) s.dim = true;
      else if (c === 3) s.italic = true;
      else if (c === 4) s.under = true;
      else if (c === 7) s.inverse = true;
      else if (c === 22) s.bold = s.dim = false;
      else if (c === 23) s.italic = false;
      else if (c === 24) s.under = false;
      else if (c === 27) s.inverse = false;
      else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) s.fg = 'c' + c;
      else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) s.bg = 'b' + c;
      else if (c === 39) s.fg = null;
      else if (c === 49) s.bg = null;
      else if ((c === 38 || c === 48) && codes[k + 1] === 5) {
        const v = `x${codes[k + 2] ?? 0}`;
        if (c === 38) s.fg = v;
        else s.bg = v;
        k += 2;
      } else if ((c === 38 || c === 48) && codes[k + 1] === 2) {
        const v = `rgb(${codes[k + 2] ?? 0},${codes[k + 3] ?? 0},${codes[k + 4] ?? 0})`;
        if (c === 38) s.fg = v;
        else s.bg = v;
        k += 4;
      }
    }
    const parts = [];
    if (s.fg) parts.push('f:' + s.fg);
    if (s.bg) parts.push('g:' + s.bg);
    for (const f of ['bold', 'dim', 'italic', 'under', 'inverse']) if (s[f]) parts.push(f);
    this.key = parts.join(' ');
  }

  /** draws now instead of on the next frame */
  flush() {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.paint();
  }

  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.paint();
    });
  }

  paint() {
    if (this.blank) return;
    const atBottom = this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 24;
    const add = document.createDocumentFragment();
    for (let r = this.nodes.length; r < this.rows.length; r++) {
      const node = document.createElement('div');
      node.className = 'tl';
      this.nodes.push(node);
      add.append(node);
      this.dirty.add(r);
    }
    for (const r of this.dirty) {
      const node = this.nodes[r];
      if (node && this.rows[r]) node.replaceChildren(...this.cells(this.rows[r]));
    }
    this.dirty.clear();
    if (add.childNodes.length) this.el.append(add);
    if (atBottom || this.full) this.el.scrollTop = this.el.scrollHeight;
    this.full = false;
  }

  cells(row) {
    const out = [];
    let i = 0;
    while (i < row.length) {
      const key = row[i][1];
      let text = '';
      while (i < row.length && row[i][1] === key) text += row[i++][0];
      out.push(key ? span(key, text) : document.createTextNode(text));
    }
    return out;
  }
}

const PALETTE256 = (n) => {
  if (n < 16) return null;
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const k = n - 16;
  const level = (x) => (x ? 55 + x * 40 : 0);
  return `rgb(${level(Math.floor(k / 36))},${level(Math.floor(k / 6) % 6)},${level(k % 6)})`;
};

function span(key, text) {
  const el = document.createElement('span');
  const classes = [];
  for (const part of key.split(' ')) {
    if (part.startsWith('f:') || part.startsWith('g:')) {
      const v = part.slice(2);
      const prop = part[0] === 'f' ? 'color' : 'backgroundColor';
      if (v.startsWith('rgb(')) el.style[prop] = v;
      else if (v.startsWith('x')) {
        const n = Number(v.slice(1));
        const rgb = PALETTE256(n);
        if (rgb) el.style[prop] = rgb;
        else classes.push((part[0] === 'f' ? 'c' : 'b') + (n < 8 ? (part[0] === 'f' ? 30 : 40) + n : (part[0] === 'f' ? 82 : 92) + n));
      } else classes.push(v);
    } else classes.push('s-' + part);
  }
  el.className = classes.join(' ');
  el.textContent = text;
  return el;
}
