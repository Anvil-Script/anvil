// Find and replace in the open document (Ctrl+F, Ctrl+H), over the code view.

import { h } from './dom.js';
import { icon } from './icons.js';
import { searchPattern, findIn, replaceIn } from './search.js';

export class FindBar {
  /** ide: apply(text, selStart, selEnd) replaces the document with undo; prefs, savePrefs */
  constructor(host, code, ide) {
    this.code = code;
    this.ide = ide;
    const saved = ide.prefs.find || {};
    this.opts = { caseSensitive: !!saved.caseSensitive, wholeWord: !!saved.wholeWord, regex: !!saved.regex };
    this.matches = [];
    this.current = -1;

    const toggle = (key, name, label) => {
      const b = h('button.find-toggle', { 'aria-pressed': String(this.opts[key]), title: label, 'aria-label': label, onclick: () => {
        this.opts[key] = !this.opts[key];
        b.setAttribute('aria-pressed', String(this.opts[key]));
        this.remember();
        this.update(true);
        this.input.focus();
      } }, icon(name));
      return b;
    };
    this.input = h('input.find-input', { placeholder: 'Find', spellcheck: false, 'aria-label': 'Find' });
    this.replacement = h('input.find-input', { placeholder: 'Replace', spellcheck: false, 'aria-label': 'Replace with' });
    this.count = h('span.find-count', { 'aria-live': 'polite' });
    this.replaceRow = h('div.find-row', this.replacement,
      h('button.icon-btn.small', { title: 'Replace (Enter)', 'aria-label': 'Replace', onclick: () => this.replaceOne() }, icon('replace')),
      h('button.icon-btn.small', { title: 'Replace all (Ctrl+Alt+Enter)', 'aria-label': 'Replace all', onclick: () => this.replaceAll() }, icon('replace-all')));
    this.expander = h('button.icon-btn.small', { 'aria-label': 'Toggle replace', title: 'Toggle replace (Ctrl+H)', onclick: () => this.open({ replace: this.replaceRow.hidden }) }, icon('chevron-right'));
    this.root = h('div.find-bar', { hidden: true, role: 'search' },
      this.expander,
      h('div.find-fields',
        h('div.find-row', this.input, toggle('caseSensitive', 'case', 'Match case'), toggle('wholeWord', 'word', 'Whole word'), toggle('regex', 'regex', 'Regular expression'), this.count,
          h('button.icon-btn.small', { title: 'Previous match (Shift+Enter)', 'aria-label': 'Previous match', onclick: () => this.step(-1) }, icon('arrow-up')),
          h('button.icon-btn.small', { title: 'Next match (Enter)', 'aria-label': 'Next match', onclick: () => this.step(1) }, icon('arrow-down')),
          h('button.icon-btn.small', { title: 'Close (Escape)', 'aria-label': 'Close', onclick: () => this.close() }, icon('x'))),
        this.replaceRow));
    host.append(this.root);

    this.input.addEventListener('input', () => this.update(true));
    this.input.addEventListener('keydown', (e) => this.keys(e, false));
    this.replacement.addEventListener('keydown', (e) => this.keys(e, true));
  }

  get visible() {
    return !this.root.hidden;
  }

  remember() {
    this.ide.prefs.find = { ...this.opts };
    this.ide.savePrefs();
  }

  open({ replace = false } = {}) {
    const ta = this.code.input;
    const selected = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    if (selected && !selected.includes('\n') && selected.length < 200) this.input.value = this.opts.regex ? selected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : selected;
    this.root.hidden = false;
    this.replaceRow.hidden = !replace;
    this.expander.replaceChildren(icon(replace ? 'chevron-down' : 'chevron-right'));
    (replace && this.input.value ? this.replacement : this.input).focus();
    this.input.select();
    this.update(true);
  }

  close() {
    this.root.hidden = true;
    this.matches = [];
    this.code.setMarks('find', null);
    this.code.focus();
  }

  keys(e, inReplace) {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.altKey) {
      e.preventDefault();
      this.replaceAll();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (inReplace) this.replaceOne();
      else this.step(e.shiftKey ? -1 : 1);
    } else if (e.key === 'F3') {
      e.preventDefault();
      this.step(e.shiftKey ? -1 : 1);
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'h' || e.key === 'H')) {
      e.preventDefault();
      this.open({ replace: this.replaceRow.hidden });
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F') && !e.shiftKey) {
      e.preventDefault();
      this.input.focus();
      this.input.select();
    }
  }

  pattern() {
    if (!this.input.value) return null;
    try {
      this.bad = false;
      return searchPattern({ query: this.input.value, ...this.opts });
    } catch {
      this.bad = true;
      return null;
    }
  }

  /** finds again (after typing or a change to the document); `jump` moves to the nearest match */
  update(jump = false) {
    if (!this.visible) return;
    const re = this.pattern();
    const text = this.code.value;
    this.matches = re ? findIn(text, re, 10000).map((m) => ({ start: m.offset, end: m.offset + m.length })) : [];
    if (jump) {
      const from = this.code.input.selectionStart;
      this.current = this.matches.findIndex((m) => m.end > from - (this.input === document.activeElement ? this.input.value.length : 0));
      if (this.current < 0 && this.matches.length) this.current = 0;
      this.show(false);
    } else {
      if (this.current >= this.matches.length) this.current = this.matches.length - 1;
      this.paint();
    }
  }

  paint() {
    const n = this.matches.length;
    this.count.textContent = this.bad ? 'not valid' : !this.input.value ? '' : n ? `${this.current + 1} of ${n}${n >= 10000 ? '+' : ''}` : 'No results';
    this.count.classList.toggle('none', !!this.input.value && !n);
    this.code.setMarks('find', this.matches.map((m, i) => ({ start: m.start, end: m.end, cls: i === this.current ? 'find-current' : 'find-hit' })));
  }

  show(select = true) {
    this.paint();
    const m = this.matches[this.current];
    if (!m) return;
    this.code.reveal(m.start, m.end, { focus: false, flash: false });
    if (!select) this.code.input.setSelectionRange(m.start, m.end);
  }

  step(dir) {
    if (!this.matches.length) return;
    this.current = (this.current + dir + this.matches.length) % this.matches.length;
    this.show();
  }

  replaceOne() {
    const m = this.matches[this.current];
    const re = this.pattern();
    if (!m || !re) return;
    const text = this.code.value;
    const piece = text.slice(m.start, m.end);
    // the replacement for this match, with its groups
    const one = replaceIn(piece, new RegExp(re.source, re.flags.replace('g', '')), this.replacement.value, this.opts.regex).text;
    const next = text.slice(0, m.start) + one + text.slice(m.end);
    this.ide.apply(next, m.start + one.length, m.start + one.length);
    this.update(false);
    // the same index is now the next match
    if (this.current >= this.matches.length) this.current = 0;
    this.show();
  }

  replaceAll() {
    const re = this.pattern();
    if (!re || !this.matches.length) return;
    const r = replaceIn(this.code.value, re, this.replacement.value, this.opts.regex);
    this.ide.apply(r.text, this.code.input.selectionStart, this.code.input.selectionStart);
    this.update(false);
    this.count.textContent = `Replaced ${r.count}`;
  }
}
