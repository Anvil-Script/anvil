// The code view: a plain textarea over a highlighted layer, with a line
// gutter, squiggles for diagnostics and the indentation rules of Anvil.

import { h, textWidth, richText } from './dom.js';
import { highlight, escapeHTML } from './highlight.js';
import { SuggestBar } from './suggest.js';

const LINE = 20;
const PAD_TOP = 8;
const PAD_LEFT = 14;
const INDENT = '    ';
const OPENERS = /^(fn|if|else|for|while|loop|match|type|enum|test)\b/;

export class CodeEditor {
  constructor(host, { onChange, onCursor, onUndo, onRedo, onGutter, suggest = null } = {}) {
    this.suggest = suggest; // { enabled(), provider(textBeforeCursor) }
    this.bar = new SuggestBar((it) => this.acceptSuggestion(it));
    this.onChange = onChange || (() => {});
    this.onCursor = onCursor || (() => {});
    this.onUndo = onUndo;
    this.onRedo = onRedo;
    this.diagnostics = [];
    this.lineCount = 0;
    this.language = 'anvil'; // or 'text': no colours, suggestions or Anvil indentation
    this.decorations = []; // [{line, cls}] in the gutter: changes, breakpoints, the paused line
    this.extraMarks = new Map(); // name -> [{start, end, cls}]: search hits, references
    this.gutterInner = h('div.gutter-inner');
    this.gutter = h('div.code-gutter', this.gutterInner);
    this.layer = h('pre.code-layer');
    this.current = h('div.code-current');
    this.input = h('textarea.code-input', { spellcheck: false, autocapitalize: 'off', autocomplete: 'off', wrap: 'off', 'aria-label': 'Source code' });
    this.band = h('div.code-band', { hidden: true }); // a whole line marked: where the debugger stopped
    this.bandLine = 0;
    this.scroll = h('div.code-scroll', this.band, this.current, this.layer, this.input);
    this.root = h('div.code-editor', this.gutter, this.scroll);
    this.hover = null;
    host.append(this.root);
    this.root.classList.add('lang-anvil');

    this.input.addEventListener('input', () => {
      this.changed('typing');
      this.updateSuggestions();
    });
    this.input.addEventListener('blur', () => this.bar.hide());
    this.input.addEventListener('mousedown', () => this.bar.hide());
    this.input.addEventListener('scroll', () => this.syncScroll());
    this.input.addEventListener('keydown', (e) => this.keydown(e));
    for (const ev of ['keyup', 'mouseup', 'focus']) this.input.addEventListener(ev, () => this.cursorMoved());
    document.addEventListener('selectionchange', () => {
      if (document.activeElement === this.input) this.cursorMoved();
    });
    this.gutter.addEventListener('mousedown', (e) => {
      const ln = e.target.closest('.ln');
      if (!ln || !onGutter || e.button !== 0) return;
      e.preventDefault();
      onGutter(Number(ln.dataset.line));
    });
    this.input.addEventListener('mousemove', (e) => this.hoverAt(e));
    this.input.addEventListener('mouseleave', () => this.hideHover());
    this.render();
  }

  get value() {
    return this.input.value;
  }

  /** replace the whole text (from outside), keeping the view where it was */
  setValue(text) {
    if (text === this.input.value) return;
    const { selectionStart, selectionEnd, scrollTop, scrollLeft } = this.input;
    this.input.value = text;
    this.input.selectionStart = Math.min(selectionStart, text.length);
    this.input.selectionEnd = Math.min(selectionEnd, text.length);
    this.input.scrollTop = scrollTop;
    this.input.scrollLeft = scrollLeft;
    this.render();
  }

  setDiagnostics(list) {
    this.diagnostics = list || [];
    this.render();
  }

  /** text marks under a name, replacing that name's earlier marks */
  setMarks(name, list) {
    if (!list || !list.length) this.extraMarks.delete(name);
    else this.extraMarks.set(name, list);
    this.render();
  }

  setLanguage(language) {
    this.root.classList.toggle('lang-anvil', language === 'anvil');
    if (language === this.language) return;
    this.language = language;
    this.bar.hide();
    this.lineCount = -1; // repaint the gutter
    this.render();
  }

  /** gutter marks: [{line, cls, title}]; a click on a line number calls onGutter(line) */
  setDecorations(list) {
    this.decorations = list || [];
    this.lineCount = -1;
    this.render();
  }

  focus() {
    this.input.focus({ preventScroll: true });
  }

  changed(kind) {
    this.render();
    this.onChange(this.input.value, kind);
  }

  render() {
    if (this.pending) return;
    this.pending = requestAnimationFrame(() => {
      this.pending = null;
      this.paint();
    });
  }

  paint() {
    const text = this.input.value;
    const marks = this.diagnostics.map((d) => {
      let end = d.end > d.start ? d.end : d.start + 1;
      if (end > text.length) end = text.length;
      // a mark at the very end of a line has nothing to underline: widen it backwards
      let start = d.start;
      if (start >= end && start > 0) start = end - 1;
      return { start, end, cls: d.severity === 'warning' ? 'sq-warning' : 'sq-error' };
    });
    for (const list of this.extraMarks.values()) marks.push(...list);
    this.layer.innerHTML = (this.language === 'anvil' ? highlight(text, marks) : escapeHTML(text)) + '\n';
    const lines = text.split('\n').length;
    const bad = new Map();
    for (const d of this.diagnostics) {
      const line = this.lineOf(d.start);
      if (d.severity === 'error' || !bad.has(line)) bad.set(line, d.severity);
    }
    if (lines !== this.lineCount || this.badLines !== bad) {
      const frag = document.createDocumentFragment();
      const marks = new Map();
      for (const d of this.decorations) {
        const m = marks.get(d.line) || { cls: [], title: [] };
        m.cls.push(d.cls);
        if (d.title) m.title.push(d.title);
        marks.set(d.line, m);
      }
      for (let i = 1; i <= lines; i++) {
        const sev = bad.get(i);
        const m = marks.get(i);
        const el = h('div.ln' + (sev ? (sev === 'error' ? '.err' : '.warn') : '') + (m ? '.' + m.cls.join('.') : ''), String(i));
        if (m && m.title.length) el.title = m.title.join('\n');
        el.dataset.line = String(i);
        frag.append(el);
      }
      this.gutterInner.replaceChildren(frag);
      this.lineCount = lines;
      this.badLines = bad;
      this.gutter.style.width = `${Math.max(3, String(lines).length) * 8 + 34}px`;
    }
    this.cursorMoved(true);
    this.syncScroll();
  }

  /** the word bar under the cursor (only while typing, never in leading spaces) */
  updateSuggestions() {
    if (!this.suggest || !this.suggest.enabled() || this.language !== 'anvil') return this.bar.hide();
    const { selectionStart: a, selectionEnd: b, value } = this.input;
    if (a !== b) return this.bar.hide();
    const items = this.suggest.provider(value.slice(0, a));
    if (!items.length) return this.bar.hide();
    const before = value.slice(0, a);
    const line = before.split('\n').length - 1;
    const col = a - (before.lastIndexOf('\n') + 1);
    const rect = this.input.getBoundingClientRect();
    const x = rect.left + PAD_LEFT + col * this.charWidth() - this.input.scrollLeft - 6;
    const caretTop = rect.top + PAD_TOP + line * LINE - this.input.scrollTop;
    if (caretTop < rect.top - 2 || caretTop > rect.bottom - LINE + 2) return this.bar.hide();
    // below the line, or above it when there is no room below
    let y = caretTop + LINE + 3;
    if (y + 32 > rect.bottom) y = caretTop - 33;
    this.bar.show(items, x, y);
  }

  acceptSuggestion(it) {
    const a = this.input.selectionStart;
    const start = a - it.replace;
    // a next word (nothing typed yet) gets a space after it
    let text = it.insert + (it.replace === 0 && !it.insert.endsWith('()') ? ' ' : '');
    let caret = start + text.length;
    if (it.insert.endsWith('()')) caret -= 1;
    this.focus();
    this.edit(start, a, text, caret);
  }

  syncScroll() {
    const { scrollTop, scrollLeft } = this.input;
    this.layer.style.transform = `translate(${-scrollLeft}px, ${-scrollTop}px)`;
    this.gutterInner.style.transform = `translateY(${-scrollTop}px)`;
    this.placeCurrent();
    this.hideHover();
  }

  lineOf(offset) {
    let line = 1;
    const text = this.input.value;
    for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
    return line;
  }

  cursorMoved(quiet) {
    const pos = this.input.selectionStart;
    const before = this.input.value.slice(0, pos);
    const line = before.split('\n').length;
    const col = pos - before.lastIndexOf('\n');
    if (line !== this.cursorLine || col !== this.cursorCol) {
      this.cursorLine = line;
      this.cursorCol = col;
      this.placeCurrent();
      const cur = this.gutterInner.querySelector('.ln.current');
      if (cur) cur.classList.remove('current');
      const ln = this.gutterInner.children[line - 1];
      if (ln) ln.classList.add('current');
      if (!quiet || document.activeElement === this.input) this.onCursor({ line, col, offset: pos });
    }
  }

  placeCurrent() {
    const line = this.cursorLine || 1;
    this.current.style.top = `${PAD_TOP + (line - 1) * LINE - this.input.scrollTop}px`;
    this.current.hidden = document.activeElement !== this.input && !this.keepCurrent;
    if (this.bandLine) this.band.style.top = `${PAD_TOP + (this.bandLine - 1) * LINE - this.input.scrollTop}px`;
  }

  /** marks a whole line (0 for none) with a class, like `paused` or `paused-error` */
  setBand(line, cls = '') {
    this.bandLine = line;
    this.band.hidden = !line;
    this.band.className = 'code-band' + (cls ? ' ' + cls : '');
    this.placeCurrent();
  }

  /** select a range and bring it into view */
  reveal(start, end = start, { focus = true, flash = true } = {}) {
    const text = this.input.value;
    start = Math.max(0, Math.min(start, text.length));
    end = Math.max(start, Math.min(end, text.length));
    if (focus) this.focus();
    this.input.setSelectionRange(start, end);
    const line = this.lineOf(start);
    const lastLine = this.lineOf(end);
    const viewH = this.input.clientHeight;
    const top = PAD_TOP + (line - 1) * LINE;
    if (top < this.input.scrollTop + LINE || top > this.input.scrollTop + viewH - 2 * LINE) {
      this.input.scrollTop = Math.max(0, top - viewH / 3);
    }
    const col = start - text.lastIndexOf('\n', start - 1) - 1;
    const x = PAD_LEFT + col * this.charWidth();
    if (x < this.input.scrollLeft || x > this.input.scrollLeft + this.input.clientWidth - 40) this.input.scrollLeft = Math.max(0, x - 80);
    this.keepCurrent = true;
    this.cursorMoved(true);
    this.syncScroll();
    if (flash) this.flash(line, lastLine);
  }

  flash(from, to) {
    const band = h('div.code-flash', { style: { top: `${PAD_TOP + (from - 1) * LINE - this.input.scrollTop}px`, height: `${(to - from + 1) * LINE}px` } });
    this.scroll.insertBefore(band, this.layer);
    setTimeout(() => (band.style.opacity = '0'), 500);
    setTimeout(() => band.remove(), 1200);
  }

  charWidth() {
    if (!this.cw) this.cw = textWidth('MMMMMMMMMM', '13px "JetBrains Mono"') / 10 || 7.8;
    return this.cw;
  }

  // ---- editing ----

  /** replace [from, to) with text and put the selection at [selStart, selEnd] */
  edit(from, to, text, selStart, selEnd = selStart) {
    const v = this.input.value;
    this.input.value = v.slice(0, from) + text + v.slice(to);
    this.input.setSelectionRange(selStart, selEnd);
    this.changed('edit');
  }

  lineRange() {
    const v = this.input.value;
    const { selectionStart: a, selectionEnd: b } = this.input;
    const start = v.lastIndexOf('\n', a - 1) + 1;
    let endPos = b > a && v[b - 1] === '\n' ? b - 1 : b;
    let end = v.indexOf('\n', endPos);
    if (end < 0) end = v.length;
    return { start, end };
  }

  keydown(e) {
    const ta = this.input;
    const v = ta.value;
    const mod = e.ctrlKey || e.metaKey;
    const { selectionStart: a, selectionEnd: b } = ta;
    if (this.bar.visible) {
      if (e.key === 'Tab' && !e.shiftKey && !mod) {
        e.preventDefault();
        this.bar.pick(0);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        this.bar.hide();
        return;
      }
      if (!/^.$/.test(e.key) && e.key !== 'Backspace' && e.key !== 'Shift') this.bar.hide();
    }
    if (mod && !e.altKey && (e.key === 'z' || e.key === 'Z' || e.key === 'y')) {
      const redo = e.key === 'y' || e.shiftKey;
      if (redo ? this.onRedo : this.onUndo) {
        e.preventDefault();
        (redo ? this.onRedo : this.onUndo)();
      }
      return;
    }
    if (e.key === 'Tab' && !mod) {
      e.preventDefault();
      const multi = v.slice(a, b).includes('\n');
      if (e.shiftKey || multi) {
        const { start, end } = this.lineRange();
        const lines = v.slice(start, end).split('\n');
        const changed = lines.map((l) => (e.shiftKey ? l.replace(/^ {1,4}/, '') : l.length ? INDENT + l : l));
        const text = changed.join('\n');
        const first = changed[0].length - lines[0].length;
        this.edit(start, end, text, multi ? start : Math.max(start, a + first), multi ? start + text.length : Math.max(start, b + first));
      } else {
        const col = a - (v.lastIndexOf('\n', a - 1) + 1);
        const pad = 4 - (col % 4);
        this.edit(a, b, ' '.repeat(pad), a + pad);
      }
      return;
    }
    if (e.key === 'Enter' && !mod && !e.altKey) {
      e.preventDefault();
      const lineStart = v.lastIndexOf('\n', a - 1) + 1;
      const line = v.slice(lineStart, a);
      let indent = line.match(/^ */)[0];
      const code = line.replace(/--.*$/, '').trim();
      const oneLiner = /^fn\b.*\)\s*(->\s*[^=]+)?=\s*\S/.test(code);
      if (this.language === 'anvil' && !oneLiner && (OPENERS.test(code) || /=>$/.test(code) || /\bmatch\s+\S.*$/.test(code) && !code.includes('=>'))) {
        if (!/^(if|for|while|match)\b.*\bthen\b/.test(code)) indent += INDENT;
      }
      if (this.language === 'anvil' && /^(return|break|continue)\b/.test(code) && indent.length >= 4) indent = indent.slice(4);
      this.edit(a, b, '\n' + indent, a + 1 + indent.length);
      return;
    }
    if (e.key === 'Backspace' && a === b && a > 0 && !mod) {
      const lineStart = v.lastIndexOf('\n', a - 1) + 1;
      const before = v.slice(lineStart, a);
      if (before.length && /^ +$/.test(before)) {
        e.preventDefault();
        const n = before.length % 4 || 4;
        this.edit(a - n, a, '', a - n);
      }
      return;
    }
    if (mod && e.key === '/') {
      e.preventDefault();
      const { start, end } = this.lineRange();
      const lines = v.slice(start, end).split('\n');
      const commented = lines.filter((l) => l.trim()).every((l) => /^\s*--/.test(l));
      const minIndent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
      const changed = lines.map((l) => {
        if (!l.trim()) return l;
        if (commented) return l.replace(/^(\s*)-- ?/, '$1');
        return l.slice(0, minIndent) + '-- ' + l.slice(minIndent);
      });
      const text = changed.join('\n');
      this.edit(start, end, text, start, start + text.length);
      return;
    }
  }

  // ---- hover ----

  hoverAt(e) {
    if (!this.diagnostics.length || e.buttons) return this.hideHover();
    const rect = this.input.getBoundingClientRect();
    const y = e.clientY - rect.top + this.input.scrollTop - PAD_TOP;
    const x = e.clientX - rect.left + this.input.scrollLeft - PAD_LEFT;
    const line = Math.floor(y / LINE);
    const col = Math.floor(x / this.charWidth());
    if (line < 0 || col < 0) return this.hideHover();
    const lines = this.input.value.split('\n');
    if (line >= lines.length || col > lines[line].length) return this.hideHover();
    let offset = 0;
    for (let i = 0; i < line; i++) offset += lines[i].length + 1;
    offset += col;
    const hit = this.diagnostics.find((d) => offset >= d.start && offset < Math.max(d.end, d.start + 1));
    if (!hit) return this.hideHover();
    if (this.hover && this.hover.diag === hit) return;
    this.hideHover();
    const box = h('div.code-hover', h('div', h('span.h-sev.' + hit.severity, hit.severity === 'warning' ? 'warning: ' : 'error: '), ...richText(hit.message)), hit.hint ? h('div.h-help', 'help: ', ...richText(hit.hint)) : null);
    document.body.append(box);
    const lineTop = rect.top + PAD_TOP + line * LINE - this.input.scrollTop;
    const left = Math.min(e.clientX, window.innerWidth - box.offsetWidth - 12);
    let top = lineTop + LINE + 4;
    if (top + box.offsetHeight > window.innerHeight - 8) top = lineTop - box.offsetHeight - 4;
    box.style.left = `${Math.max(8, left)}px`;
    box.style.top = `${top}px`;
    this.hover = { el: box, diag: hit };
  }

  hideHover() {
    if (this.hover) {
      this.hover.el.remove();
      this.hover = null;
    }
  }
}
