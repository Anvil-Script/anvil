// The Files view: the project folder as a tree. Folders load when opened;
// new files and renames are typed in place.

import { h } from './dom.js';
import { icon } from './icons.js';
import { openMenu, ask, toast } from './ui.js';

const join = (dir, name) => (dir ? `${dir}/${name}` : name);
const parentOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1);

export class FilesView {
  /**
   * actions: open(rel, {pin}), run(rel), renamed(fromAbs, toAbs), removed(abs),
   * search(dirRel), abs(rel) -> absolute path
   */
  constructor(host, { api, prefs, savePrefs, actions }) {
    this.api = api;
    this.prefs = prefs;
    this.savePrefs = savePrefs;
    this.actions = actions;
    this.children = new Map(); // folder (relative, '' for the root) -> entries
    this.expanded = new Set();
    this.selected = null;
    this.activePath = null;
    this.decorations = new Map(); // relative path -> git letter
    this.editing = null; // {kind: 'new-file'|'new-folder'|'rename', dir, path}
    this.info = null;

    this.list = h('div.tree', { role: 'tree', tabindex: 0, 'aria-label': 'Files', onkeydown: (e) => this.keydown(e) });
    this.empty = h('div.side-empty', { hidden: true });
    host.append(this.list, this.empty);
    this.list.addEventListener('contextmenu', (e) => {
      if (e.target === this.list) {
        e.preventDefault();
        this.menu(null, e.clientX, e.clientY);
      }
    });
  }

  async setRoot(info) {
    this.info = info;
    this.children.clear();
    const saved = (this.prefs.expanded || {})[info.root];
    this.expanded = new Set(saved || []);
    await this.load('');
    for (const dir of [...this.expanded]) await this.load(dir).catch(() => this.expanded.delete(dir));
    this.render();
  }

  remember() {
    if (!this.info) return;
    this.prefs.expanded = { ...(this.prefs.expanded || {}), [this.info.root]: [...this.expanded].slice(0, 200) };
    this.savePrefs();
  }

  async load(dir) {
    const r = await this.api(`/api/list?dir=${encodeURIComponent(dir)}`);
    this.children.set(dir, r.entries);
  }

  /** reloads the folders that hold any of these paths (all loaded folders when none are given) */
  async refresh(paths) {
    const dirs = new Set();
    if (!paths) for (const d of this.children.keys()) dirs.add(d);
    else for (const p of paths) {
      let d = parentOf(p);
      // a change deep inside a folder that is not open only matters to the open parent
      while (d && !this.children.has(d)) d = parentOf(d);
      if (this.children.has(d)) dirs.add(d);
    }
    for (const d of dirs) {
      try {
        await this.load(d);
      } catch {
        this.children.delete(d);
        this.expanded.delete(d);
      }
    }
    this.render();
  }

  setDecorations(map) {
    this.decorations = map;
    this.render();
  }

  /** highlights the open file, opening its folders */
  async setActive(rel, { reveal = false } = {}) {
    this.activePath = rel;
    if (rel && reveal) await this.reveal(rel);
    else this.render();
  }

  async reveal(rel) {
    const parts = rel.split('/');
    let dir = '';
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      if (!this.expanded.has(dir)) {
        this.expanded.add(dir);
        if (!this.children.has(dir)) await this.load(dir).catch(() => {});
      }
    }
    this.selected = rel;
    this.remember();
    this.render();
    const row = this.list.querySelector(`[data-path="${CSS.escape(rel)}"]`);
    if (row) row.scrollIntoView({ block: 'nearest' });
  }

  /** the rows on screen, in order */
  visible() {
    const out = [];
    const walk = (dir, depth) => {
      const entries = this.children.get(dir) || [];
      if (this.editing && this.editing.kind !== 'rename' && this.editing.dir === dir) out.push({ editing: true, depth, dir: this.editing.kind === 'new-folder' });
      for (const e of entries) {
        out.push({ ...e, depth });
        if (e.dir && this.expanded.has(e.path)) walk(e.path, depth + 1);
      }
    };
    walk('', 0);
    return out;
  }

  render() {
    if (!this.info) return;
    const rows = this.visible();
    const statusOf = (path) => {
      const own = this.decorations.get(path);
      if (own) return own;
      // a folder shows that something inside it changed
      for (const [p, letter] of this.decorations) if (p.startsWith(path + '/') && letter !== 'D') return 'dot';
      return null;
    };
    this.list.replaceChildren(...rows.map((r) => {
      const pad = { paddingLeft: `${8 + r.depth * 14}px` };
      if (r.editing || (this.editing && this.editing.kind === 'rename' && this.editing.path === r.path)) return this.inputRow(r, pad);
      const status = statusOf(r.path);
      const open = r.dir && this.expanded.has(r.path);
      const row = h('div.tree-row' + (r.path === this.selected ? '.selected' : '') + (r.path === this.activePath ? '.active' : '') + (status ? `.git-${status === 'dot' ? 'inside' : status}` : ''), {
        role: 'treeitem',
        'aria-expanded': r.dir ? String(open) : null,
        'aria-selected': String(r.path === this.selected),
        dataset: { path: r.path },
        style: pad,
        title: r.path,
        draggable: 'true',
        onclick: (e) => this.click(r, e),
        ondblclick: () => !r.dir && this.actions.open(r.path, { pin: true }),
        oncontextmenu: (e) => {
          e.preventDefault();
          this.selected = r.path;
          this.render();
          this.menu(r, e.clientX, e.clientY);
        },
        ondragstart: (e) => {
          this.dragging = r;
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', r.path);
        },
        ondragend: () => (this.dragging = null),
        ondragover: (e) => {
          const target = r.dir ? r.path : parentOf(r.path);
          if (!this.dragging || target === parentOf(this.dragging.path) || (this.dragging.dir && (target + '/').startsWith(this.dragging.path + '/'))) return;
          e.preventDefault();
          e.currentTarget.classList.add('drop');
        },
        ondragleave: (e) => e.currentTarget.classList.remove('drop'),
        ondrop: (e) => {
          e.preventDefault();
          e.currentTarget.classList.remove('drop');
          const from = this.dragging;
          if (from) this.move(from, r.dir ? r.path : parentOf(r.path));
        },
      },
      r.dir ? icon(open ? 'chevron-down' : 'chevron-right', 'tree-chevron') : h('span.tree-chevron'),
      icon(r.dir ? (open ? 'folder-open' : 'folder') : fileIcon(r.name), 'tree-icon'),
      h('span.tree-name', r.name),
      status && status !== 'dot' ? h('span.tree-git', status) : null);
      return row;
    }));
    const empty = !rows.length && !this.editing;
    this.empty.hidden = !empty;
    if (empty) this.empty.replaceChildren(h('p', 'This folder is empty.'), h('button.btn', { onclick: () => this.startNew('', false) }, icon('file-plus'), 'New file'));
  }

  inputRow(r, pad) {
    const renaming = this.editing.kind === 'rename';
    const input = h('input.tree-input', { value: renaming ? nameOf(this.editing.path) : '', spellcheck: false, 'aria-label': renaming ? 'New name' : 'Name' });
    let done = false;
    const finish = async (commit) => {
      if (done) return;
      done = true;
      const value = input.value.trim();
      const edit = this.editing;
      this.editing = null;
      if (commit && value && !(renaming && value === nameOf(edit.path))) {
        try {
          if (renaming) await this.rename(edit.path, join(parentOf(edit.path), value));
          else await this.create(join(edit.dir, value), edit.kind === 'new-folder');
          return;
        } catch (error) {
          toast(error.message, 'error');
        }
      }
      this.render();
      this.list.focus();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    setTimeout(() => {
      input.focus();
      const dot = input.value.lastIndexOf('.');
      input.setSelectionRange(0, renaming && dot > 0 && !r.dir ? dot : input.value.length);
    }, 0);
    return h('div.tree-row.editing', { style: pad }, h('span.tree-chevron'), icon(r.dir || (this.editing && this.editing.kind === 'new-folder') ? 'folder' : 'file', 'tree-icon'), input);
  }

  click(r, e) {
    this.selected = r.path;
    if (r.dir) this.toggle(r.path);
    else {
      this.render();
      this.actions.open(r.path, { pin: e.detail > 1 });
    }
  }

  async toggle(path, open = !this.expanded.has(path)) {
    if (open) {
      this.expanded.add(path);
      if (!this.children.has(path)) {
        try {
          await this.load(path);
        } catch (error) {
          this.expanded.delete(path);
          toast(error.message, 'error');
        }
      }
    } else this.expanded.delete(path);
    this.remember();
    this.render();
  }

  collapseAll() {
    this.expanded.clear();
    this.remember();
    this.render();
  }

  /** the folder new files go in: the selected folder, or the selected file's folder */
  targetDir() {
    if (!this.selected) return '';
    const row = this.visible().find((r) => r.path === this.selected);
    if (!row) return '';
    return row.dir ? row.path : parentOf(row.path);
  }

  async startNew(dir = this.targetDir(), folder = false) {
    if (dir && !this.expanded.has(dir)) await this.toggle(dir, true);
    this.editing = { kind: folder ? 'new-folder' : 'new-file', dir };
    this.render();
  }

  startRename(path = this.selected) {
    if (!path) return;
    this.editing = { kind: 'rename', path };
    this.render();
  }

  async create(path, dir) {
    const r = await this.api('/api/fs/create', { path, dir });
    await this.refresh([path]);
    this.selected = r.rel;
    await this.reveal(r.rel);
    if (!dir) this.actions.open(r.rel, { pin: true, focus: true });
  }

  async rename(from, to) {
    const r = await this.api('/api/fs/rename', { from, to });
    if (this.expanded.has(from)) {
      this.expanded.delete(from);
      this.expanded.add(to);
    }
    this.children.delete(from);
    await this.refresh([from, to]);
    this.selected = to;
    this.render();
    this.actions.renamed(r.from, r.to);
  }

  async move(from, dir) {
    const to = join(dir, nameOf(from.path));
    try {
      await this.rename(from.path, to);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async remove(path = this.selected) {
    if (!path) return;
    const row = this.visible().find((r) => r.path === path);
    const what = row && row.dir ? `the folder ${nameOf(path)} and everything in it` : nameOf(path);
    const trash = this.info && this.info.trash;
    const choice = await ask(trash ? 'Move to the trash' : 'Delete permanently', trash ? `Move ${what} to the trash?` : `Delete ${what}? This cannot be undone.`, [
      { label: 'Cancel', value: false },
      { label: trash ? 'Move to the trash' : 'Delete', value: true, primary: true },
    ]);
    if (!choice) return;
    try {
      const r = await this.api('/api/fs/delete', { path });
      this.children.delete(path);
      this.expanded.delete(path);
      await this.refresh([path]);
      this.actions.removed(r.path);
      toast(r.trashed ? `Moved ${nameOf(path)} to the trash` : `Deleted ${nameOf(path)}`);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  menu(r, x, y) {
    const dir = r ? (r.dir ? r.path : parentOf(r.path)) : '';
    const items = [
      { label: 'New file…', icon: 'file-plus', run: () => this.startNew(dir, false) },
      { label: 'New folder…', icon: 'folder-plus', run: () => this.startNew(dir, true) },
    ];
    if (r && !r.dir) {
      items.unshift({ label: 'Open', icon: 'file', run: () => this.actions.open(r.path, { pin: true, focus: true }) }, 'sep');
      if (r.name.endsWith('.anvil')) items.splice(1, 0, { label: 'Run', icon: 'play', run: () => this.actions.run(r.path) });
    }
    items.push('sep', { label: 'Find in folder…', icon: 'search', run: () => this.actions.search(dir) });
    if (r) {
      items.push('sep',
        { label: 'Rename…', icon: 'note', keys: 'F2', run: () => this.startRename(r.path) },
        { label: 'Delete', icon: 'trash', keys: 'Delete', danger: true, run: () => this.remove(r.path) },
        'sep',
        { label: 'Copy path', icon: 'copy', run: () => copy(this.actions.abs(r.path)) },
        { label: 'Copy relative path', icon: 'copy', run: () => copy(r.path) });
    }
    items.push({ label: 'Show in the file manager', icon: 'external', run: () => this.api('/api/reveal', { path: r ? r.path : '.' }).catch((e) => toast(e.message, 'error')) });
    openMenu(x, y, items);
  }

  keydown(e) {
    if (e.target !== this.list) return;
    const rows = this.visible().filter((r) => !r.editing);
    let i = rows.findIndex((r) => r.path === this.selected);
    const row = rows[i];
    const select = (k) => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, k))];
      if (!next) return;
      this.selected = next.path;
      this.render();
      const el = this.list.querySelector(`[data-path="${CSS.escape(next.path)}"]`);
      if (el) el.scrollIntoView({ block: 'nearest' });
    };
    switch (e.key) {
      case 'ArrowDown': select(i + 1); break;
      case 'ArrowUp': select(i < 0 ? 0 : i - 1); break;
      case 'Home': select(0); break;
      case 'End': select(rows.length - 1); break;
      case 'ArrowRight':
        if (row && row.dir && !this.expanded.has(row.path)) this.toggle(row.path, true);
        else if (row && row.dir) select(i + 1);
        break;
      case 'ArrowLeft':
        if (row && row.dir && this.expanded.has(row.path)) this.toggle(row.path, false);
        else if (row) {
          const up = parentOf(row.path);
          if (up) select(rows.findIndex((r) => r.path === up));
        }
        break;
      case 'Enter':
        if (!row) break;
        if (row.dir) this.toggle(row.path);
        else this.actions.open(row.path, { pin: true, focus: true });
        break;
      case 'F2': this.startRename(); break;
      case 'Delete': this.remove(); break;
      default: return;
    }
    e.preventDefault();
  }
}

function fileIcon(name) {
  if (name.endsWith('.anvil')) return 'code';
  if (name === 'anvil.toml' || name === 'anvil.lock') return 'sliders';
  if (/\.(md|txt)$/i.test(name)) return 'note';
  return 'file';
}

function copy(text) {
  navigator.clipboard.writeText(text).then(() => toast('Copied'), () => toast('The browser did not allow copying', 'error'));
}
