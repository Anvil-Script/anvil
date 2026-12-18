// The Search view: find (and replace) in every file of the project folder.
// Files open in tabs are searched as they are on screen, unsaved changes
// included, and replaced there, so Ctrl+Z can take a replacement back.

import { h } from './dom.js';
import { icon } from './icons.js';
import { ask, toast } from './ui.js';

/** the same rules as the server's search (src/workspace.js) */
export function searchPattern({ query, regex, caseSensitive, wholeWord }) {
  let source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  return new RegExp(source, 'gu' + (caseSensitive ? '' : 'i'));
}

/** matches in one text: [{line, col, length, offset, text, cut}] */
export function findIn(text, re, limit = 2000) {
  const out = [];
  const lines = text.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    const line = lines[i];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line))) {
      if (m[0] === '') {
        re.lastIndex++;
        continue;
      }
      const long = line.length > 400;
      out.push({ line: i + 1, col: m.index + 1, length: m[0].length, offset: offset + m.index, text: long ? line.slice(Math.max(0, m.index - 100), m.index + 300) : line, cut: long ? Math.max(0, m.index - 100) : 0 });
      if (out.length >= limit) break;
    }
    offset += line.length + 1;
  }
  return out;
}

/** `$1`, `$<name>` and `$&` in a regex replacement */
export function replaceIn(text, re, replacement, regex) {
  let count = 0;
  const next = text.replace(re, (...args) => {
    count++;
    if (!regex) return replacement;
    const named = typeof args[args.length - 1] === 'object' ? args[args.length - 1] : null;
    const groups = args.slice(0, named ? -3 : -2);
    return replacement.replace(/\$(\$|&|\d{1,2}|<([^>]+)>)/g, (all, what, name) => {
      if (what === '$') return '$';
      if (what === '&') return groups[0];
      if (name !== undefined) return named && named[name] !== undefined ? named[name] : all;
      return Number(what) < groups.length ? groups[Number(what)] ?? '' : all;
    });
  });
  return { text: next, count };
}

export class SearchView {
  /**
   * ide: api, openAt(rel, line, col, length), openDocs() -> [{rel, doc}],
   * replaceInDoc(doc, text), prefs, savePrefs
   */
  constructor(host, ide) {
    this.ide = ide;
    const saved = ide.prefs.search || {};
    this.opts = { caseSensitive: !!saved.caseSensitive, wholeWord: !!saved.wholeWord, regex: !!saved.regex };
    this.collapsed = new Set();
    this.results = [];
    this.seq = 0;

    const toggle = (key, name, label) => {
      const b = h('button.find-toggle', { 'aria-pressed': String(this.opts[key]), title: label, 'aria-label': label, onclick: () => {
        this.opts[key] = !this.opts[key];
        b.setAttribute('aria-pressed', String(this.opts[key]));
        this.remember();
        this.schedule(0);
      } }, icon(name));
      return b;
    };
    this.query = h('input.search-input', { placeholder: 'Search', spellcheck: false, 'aria-label': 'Search', value: saved.query || '' });
    this.replacement = h('input.search-input', { placeholder: 'Replace', spellcheck: false, 'aria-label': 'Replace with' });
    this.include = h('input.search-input.small', { placeholder: 'Files to include, like *.anvil, src/**', spellcheck: false, value: saved.include || '' });
    this.exclude = h('input.search-input.small', { placeholder: 'Files to exclude', spellcheck: false, value: saved.exclude || '' });
    this.replaceRow = h('div.search-row', { hidden: !saved.showReplace }, this.replacement,
      h('button.icon-btn.small', { title: 'Replace all', 'aria-label': 'Replace all', onclick: () => this.replaceAll() }, icon('replace-all')));
    this.filters = h('div.search-filters', { hidden: !saved.showFilters }, this.include, this.exclude);
    this.expander = h('button.icon-btn.small.search-expand', { title: 'Replace', 'aria-label': 'Show replace', 'aria-expanded': String(!!saved.showReplace), onclick: () => {
      this.replaceRow.hidden = !this.replaceRow.hidden;
      this.expander.setAttribute('aria-expanded', String(!this.replaceRow.hidden));
      this.expander.replaceChildren(icon(this.replaceRow.hidden ? 'chevron-right' : 'chevron-down'));
      this.remember();
      if (!this.replaceRow.hidden) this.replacement.focus();
    } }, icon(saved.showReplace ? 'chevron-down' : 'chevron-right'));
    this.status = h('div.search-status');
    this.list = h('div.search-results', { role: 'tree', 'aria-label': 'Search results' });
    const form = h('div.search-form',
      h('div.search-main', this.expander, h('div.search-fields',
        h('div.search-row', this.query, toggle('caseSensitive', 'case', 'Match case'), toggle('wholeWord', 'word', 'Whole word'), toggle('regex', 'regex', 'Regular expression')),
        this.replaceRow)),
      h('div.search-more', h('button.text-btn', { onclick: () => {
        this.filters.hidden = !this.filters.hidden;
        this.remember();
        if (!this.filters.hidden) this.include.focus();
      } }, 'Files to include and exclude')),
      this.filters);
    host.append(form, this.status, this.list);

    for (const el of [this.query, this.include, this.exclude]) {
      el.addEventListener('input', () => this.schedule());
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') this.schedule(0);
        if (e.key === 'Escape' && el.value) {
          el.value = '';
          this.schedule(0);
          e.stopPropagation();
        }
      });
    }
    this.replacement.addEventListener('input', () => this.render());
    this.replacement.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) this.replaceAll();
    });
  }

  remember() {
    this.ide.prefs.search = {
      ...this.opts,
      query: this.query.value,
      include: this.include.value,
      exclude: this.exclude.value,
      showReplace: !this.replaceRow.hidden,
      showFilters: !this.filters.hidden,
    };
    this.ide.savePrefs();
  }

  shown(focus, text) {
    if (text) this.query.value = text;
    if (focus) {
      this.query.focus();
      this.query.select();
    }
    if (text || !this.results.length) this.schedule(0);
  }

  /** Find in folder: limits the search to one folder */
  within(dir) {
    this.include.value = dir ? `${dir}/**` : '';
    this.filters.hidden = !dir;
    this.remember();
    this.query.focus();
    this.schedule(0);
  }

  schedule(delay = 300) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.search(), delay);
  }

  options() {
    return { query: this.query.value, ...this.opts, include: this.include.value, exclude: this.exclude.value };
  }

  async search() {
    this.remember();
    const opts = this.options();
    const seq = ++this.seq;
    if (!opts.query) {
      this.results = [];
      this.status.textContent = '';
      this.list.replaceChildren();
      return;
    }
    let re;
    try {
      re = searchPattern(opts);
    } catch (error) {
      this.status.textContent = error.message.replace(/^Invalid regular expression: /, '');
      this.status.className = 'search-status bad';
      return;
    }
    this.status.className = 'search-status';
    this.status.textContent = 'Searching…';
    let r;
    try {
      r = await this.ide.api('/api/search', opts);
    } catch (error) {
      if (seq !== this.seq) return;
      this.status.textContent = error.message;
      this.status.className = 'search-status bad';
      return;
    }
    if (seq !== this.seq) return;
    // open files count as they are in the editor
    const byPath = new Map(r.results.map((x) => [x.path, x]));
    for (const { rel, doc } of this.ide.openDocs()) {
      if (!rel || doc.source === doc.saved) continue;
      const matches = findIn(doc.source, re);
      if (matches.length) byPath.set(rel, { path: rel, matches });
      else byPath.delete(rel);
    }
    this.results = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
    this.limited = r.limited;
    this.truncated = r.truncated;
    this.render();
  }

  render() {
    const count = this.results.reduce((n, f) => n + f.matches.length, 0);
    const files = this.results.length;
    if (!this.query.value) return;
    this.status.className = 'search-status';
    this.status.textContent = count
      ? `${count}${this.limited ? '+' : ''} result${count === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}${this.truncated ? ' (the folder is large; not every file was searched)' : ''}`
      : 'No results.';
    const replacing = !this.replaceRow.hidden;
    const repl = this.replacement.value;
    const frag = document.createDocumentFragment();
    for (const f of this.results) {
      const open = !this.collapsed.has(f.path);
      const name = f.path.slice(f.path.lastIndexOf('/') + 1);
      const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
      frag.append(h('div.sr-file', {
        role: 'treeitem',
        'aria-expanded': String(open),
        onclick: () => {
          if (open) this.collapsed.add(f.path);
          else this.collapsed.delete(f.path);
          this.render();
        },
      }, icon(open ? 'chevron-down' : 'chevron-right', 'tree-chevron'), icon(name.endsWith('.anvil') ? 'code' : 'file', 'tree-icon'), h('span.sr-name', name), h('span.sr-dir', dir), h('span.sr-count', String(f.matches.length)),
      replacing ? h('button.icon-btn.small.sr-action', { title: `Replace in ${name}`, 'aria-label': `Replace in ${name}`, onclick: (e) => {
        e.stopPropagation();
        this.replaceFiles([f]);
      } }, icon('replace-all')) : null));
      if (!open) continue;
      for (const m of f.matches) {
        const at = m.col - 1 - m.cut;
        const before = m.text.slice(0, at);
        const hit = m.text.slice(at, at + m.length);
        const after = m.text.slice(at + m.length);
        // keep the match in view on long lines
        const lead = before.length > 30 ? '…' + before.slice(-28).trimStart() : before.trimStart();
        frag.append(h('div.sr-match', {
          role: 'treeitem',
          title: `${f.path}:${m.line}:${m.col}`,
          onclick: () => this.ide.openAt(f.path, m.line, m.col, m.length),
        }, h('span.sr-line', String(m.line)), h('span.sr-text', lead, replacing ? [h('del', hit), h('ins', repl)] : h('mark', hit), after)));
      }
    }
    this.list.replaceChildren(frag);
  }

  replaceAll() {
    return this.replaceFiles(this.results);
  }

  async replaceFiles(list) {
    const opts = this.options();
    if (!opts.query || !list.length) return;
    const count = list.reduce((n, f) => n + f.matches.length, 0);
    const yes = await ask('Replace', `Replace ${count} match${count === 1 ? '' : 'es'} in ${list.length} file${list.length === 1 ? '' : 's'} with “${this.replacement.value}”?`, [
      { label: 'Cancel', value: false },
      { label: 'Replace', value: true, primary: true },
    ]);
    if (!yes) return;
    const re = searchPattern(opts);
    const open = new Map(this.ide.openDocs().filter((o) => o.rel).map((o) => [o.rel, o.doc]));
    const onDisk = [];
    let done = 0;
    for (const f of list) {
      const doc = open.get(f.path);
      if (doc) {
        const r = replaceIn(doc.source, re, this.replacement.value, opts.regex);
        if (r.count) {
          this.ide.replaceInDoc(doc, r.text);
          done += r.count;
        }
      } else onDisk.push(f.path);
    }
    if (onDisk.length) {
      try {
        const r = await this.ide.api('/api/replace', { ...opts, replacement: this.replacement.value, paths: onDisk });
        done += r.count;
      } catch (error) {
        toast(error.message, 'error');
      }
    }
    toast(`Replaced ${done} match${done === 1 ? '' : 'es'}${open.size && list.some((f) => open.has(f.path)) ? '; open files are changed but not saved' : ''}`);
    this.schedule(0);
  }
}
