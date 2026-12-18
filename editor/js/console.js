// The Output panel: program output with terminal colours, inline input when
// the program reads a line, and runtime errors that link to their line.

import { h } from './dom.js';
import { icon } from './icons.js';

const MAX_KEPT = 300_000;
const COLORS = ['#3b3f47', '#f0646d', '#6cc48a', '#e2b468', '#6e9bff', '#c58be6', '#56b8c4', '#d6d9de'];
const BRIGHT = ['#6b717c', '#ff8b93', '#8fe0a9', '#f5cf86', '#97b5ff', '#dcaef2', '#86d6df', '#ffffff'];

function xterm256(n) {
  if (n < 8) return COLORS[n];
  if (n < 16) return BRIGHT[n - 8];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const i = n - 16;
  const steps = [0, 95, 135, 175, 215, 255];
  return `rgb(${steps[Math.floor(i / 36)]},${steps[Math.floor(i / 6) % 6]},${steps[i % 6]})`;
}

export class OutputConsole {
  constructor(host, { onInput, onLine }) {
    this.host = host;
    this.onInput = onInput;
    this.onLine = onLine;
    this.root = h('div.output');
    host.append(this.root);
    this.style = {};
    this.textEl = null;
    this.input = null;
    this.carry = '';
    this.queue = [];
    this.frame = null;
    this.size = 0; // characters of output kept on screen
    this.empty();
  }

  empty() {
    this.root.replaceChildren(h('div.out-empty', 'Run the program to see its output here.'));
    this.textEl = null;
  }

  clear() {
    this.root.replaceChildren();
    this.textEl = null;
    this.style = {};
  }

  atBottom() {
    return this.host.scrollHeight - this.host.scrollTop - this.host.clientHeight < 24;
  }

  scroll(stick) {
    if (stick) this.host.scrollTop = this.host.scrollHeight;
  }

  begin(fileName) {
    // without run details, only the latest run's output is shown
    if (this.root.querySelector('.out-empty') || this.quiet) this.root.replaceChildren();
    // keep the last few runs only
    const heads = this.root.querySelectorAll('.out-head');
    if (heads.length >= 4) {
      const keepFrom = heads[heads.length - 3];
      while (this.root.firstChild && this.root.firstChild !== keepFrom) this.root.firstChild.remove();
    }
    this.root.append(h('div.out-head', icon('play'), h('span', `Running ${fileName}`)));
    this.textEl = h('div.out-text');
    this.root.append(this.textEl);
    this.style = {};
    this.carry = '';
    this.size = 0;
    this.trimmedNote = null;
    this.scroll(true);
  }

  /** a compile error, shown in the output when the Problems tab is hidden */
  diagnostic(d, file, line) {
    this.root.append(h('div.out-diag', `${d.severity}: ${d.message} `, h('span.out-link', { onclick: () => this.onLine(line) }, `${file}:${line}`), d.hint ? h('div.help', `help: ${d.hint}`) : null));
    this.scroll(true);
  }

  note(text, cls = '') {
    this.flush();
    this.root.append(h('div.out-foot' + (cls ? '.' + cls : ''), text));
    this.scroll(true);
  }

  /**
   * Output arrives far faster than a page can lay it out (a loop that only
   * prints), so it is queued and drawn at most once per frame, and only the
   * newest MAX_KEPT characters stay on screen.
   */
  write(data, isErr = false) {
    const last = this.queue[this.queue.length - 1];
    if (last && last[1] === isErr) last[0] += data;
    else this.queue.push([data, isErr]);
    if (!this.frame) this.frame = requestAnimationFrame(() => this.flush());
  }

  flush() {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = null;
    if (!this.queue.length) return;
    const stick = this.atBottom();
    const queue = this.queue;
    this.queue = [];
    for (const [data, isErr] of queue) this.draw(data, isErr);
    this.trim();
    this.scroll(stick);
  }

  trim() {
    if (this.size <= MAX_KEPT) return;
    let excess = this.size - MAX_KEPT * 0.8;
    while (excess > 0 && this.textEl.firstChild) {
      const node = this.textEl.firstChild;
      const len = node.textContent.length;
      if (node.nodeType === 3 && len > excess) {
        node.deleteData(0, excess);
        this.size -= excess;
        break;
      }
      node.remove();
      this.size -= len;
      excess -= len;
    }
    if (!this.trimmedNote) {
      this.trimmedNote = h('div.out-foot', 'Earlier output is hidden: only the newest part of long output is kept.');
      this.textEl.before(this.trimmedNote);
    }
  }

  draw(data, isErr) {
    if (!this.textEl) this.begin('program');
    data = this.carry + data;
    this.carry = '';
    // keep an incomplete escape sequence for the next chunk
    const cut = data.lastIndexOf('\x1b');
    if (cut >= 0 && !/^\x1b(\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*\x07|[^[\]])/.test(data.slice(cut))) {
      this.carry = data.slice(cut);
      data = data.slice(0, cut);
    }
    const re = /\x1b\[([0-9;?]*)([ -/]*)([@-~])|\x1b\][^\x07]*\x07|\x1b[^[\]]/g;
    let last = 0;
    let m;
    while ((m = re.exec(data))) {
      this.text(data.slice(last, m.index), isErr);
      last = re.lastIndex;
      if (m[3] === 'm') this.sgr(m[1]);
      else if (m[3] === 'J' && (m[1] === '2' || m[1] === '3')) this.clearScreen();
    }
    this.text(data.slice(last), isErr);
  }

  clearScreen() {
    if (this.textEl) this.textEl.replaceChildren();
    this.size = 0;
  }

  sgr(params) {
    const p = params === '' ? [0] : params.split(';').map(Number);
    for (let i = 0; i < p.length; i++) {
      const n = p[i];
      if (n === 0) this.style = {};
      else if (n === 1) this.style.bold = true;
      else if (n === 2) this.style.dim = true;
      else if (n === 3) this.style.italic = true;
      else if (n === 4) this.style.underline = true;
      else if (n === 22) this.style.bold = this.style.dim = false;
      else if (n === 23) this.style.italic = false;
      else if (n === 24) this.style.underline = false;
      else if (n >= 30 && n <= 37) this.style.fg = COLORS[n - 30];
      else if (n >= 90 && n <= 97) this.style.fg = BRIGHT[n - 90];
      else if (n === 39) this.style.fg = null;
      else if (n >= 40 && n <= 47) this.style.bg = COLORS[n - 40];
      else if (n === 49) this.style.bg = null;
      else if ((n === 38 || n === 48) && p[i + 1] === 5) {
        this.style[n === 38 ? 'fg' : 'bg'] = xterm256(p[i + 2]);
        i += 2;
      } else if ((n === 38 || n === 48) && p[i + 1] === 2) {
        this.style[n === 38 ? 'fg' : 'bg'] = `rgb(${p[i + 2]},${p[i + 3]},${p[i + 4]})`;
        i += 4;
      }
    }
  }

  text(t, isErr) {
    if (!t) return;
    this.size += t.length;
    const s = this.style;
    const styled = s.fg || s.bg || s.bold || s.dim || s.italic || s.underline;
    if (isErr) {
      this.errorText(t);
      return;
    }
    if (!styled) {
      const last = this.textEl.lastChild;
      if (last && last.nodeType === 3) last.appendData(t);
      else this.textEl.append(t);
      return;
    }
    const span = h('span', t);
    if (s.fg) span.style.color = s.fg;
    if (s.bg) span.style.background = s.bg;
    if (s.bold) span.style.fontWeight = '700';
    if (s.dim) span.style.opacity = '0.65';
    if (s.italic) span.style.fontStyle = 'italic';
    if (s.underline) span.style.textDecoration = 'underline';
    this.textEl.append(span);
  }

  /** stderr: red, with `--> file:line` turned into a link */
  errorText(t) {
    const re = /-->\s*([^\s:]+):(\d+)/g;
    let last = 0;
    let m;
    const span = h('span.err');
    while ((m = re.exec(t))) {
      span.append(t.slice(last, m.index), '--> ');
      const line = Number(m[2]);
      span.append(h('span.out-link', { onclick: () => this.onLine(line) }, `${m[1]}:${m[2]}`));
      last = re.lastIndex;
    }
    span.append(t.slice(last));
    this.textEl.append(span);
  }

  ask() {
    this.flush();
    if (!this.textEl) this.begin('program');
    if (this.input) return this.input.focus();
    const input = h('input.inline-input', { 'aria-label': 'Program input', spellcheck: false, autocomplete: 'off' });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const text = input.value;
      input.remove();
      this.input = null;
      this.textEl.append(h('span.echo', text), '\n');
      this.onInput(text + '\n');
    });
    this.textEl.append(input);
    this.input = input;
    this.scroll(true);
    input.focus({ preventScroll: true });
  }

  /** the program ended: the input box (if any) goes away */
  end() {
    this.flush();
    if (this.input) {
      this.input.remove();
      this.input = null;
    }
    if (this.carry) this.write('');
  }
}
