// The Source control view: changes, staging, commits, branches and history,
// with git doing the work on the server (src/workspace.js).

import { h } from './dom.js';
import { icon } from './icons.js';
import { openMenu, openDialog, openPalette, ask, toast } from './ui.js';

/** the letter a file shows: Modified, Added, Deleted, Renamed, Untracked, Conflict */
export function letterOf(f, staged) {
  const c = staged ? f.index : f.work;
  if (f.index === '?' && f.work === '?') return 'U';
  if (f.index === 'U' || f.work === 'U' || (f.index === 'A' && f.work === 'A') || (f.index === 'D' && f.work === 'D')) return 'C';
  return { M: 'M', A: 'A', D: 'D', R: 'R', C: 'A', T: 'M' }[c] || null;
}

const NAMES = { M: 'changed', A: 'added', D: 'deleted', R: 'renamed', U: 'new, not tracked', C: 'conflict' };

export class GitView {
  /** ide: api, open(rel), abs(rel), decorate(map), badge(n), refreshDocs(), prefs, savePrefs */
  constructor(host, actionsHost, ide) {
    this.ide = ide;
    this.status = null;
    this.collapsed = new Set(ide.prefs.gitCollapsed || ['history']);
    this.root = h('div.git');
    host.append(this.root);
    const act = (name, title, fn) => h('button.icon-btn.small', { title, 'aria-label': title, onclick: fn }, icon(name));
    actionsHost.append(
      act('refresh', 'Refresh', () => this.refresh()),
      act('download', 'Pull', () => this.sync('pull')),
      act('upload', 'Push', () => this.sync('push')),
      act('more', 'More', (e) => this.moreMenu(e)),
    );
    this.message = h('textarea.git-message', { placeholder: 'Message (Ctrl+Enter commits)', rows: 2, spellcheck: true, 'aria-label': 'Commit message' });
    this.message.value = ide.prefs.gitMessage || '';
    this.message.addEventListener('input', () => {
      ide.prefs.gitMessage = this.message.value;
      ide.savePrefs();
      this.autosize();
    });
    this.message.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        // Ctrl+Enter here commits; it must not also run the program
        e.preventDefault();
        e.stopPropagation();
        this.commit();
      }
    });
  }

  autosize() {
    this.message.style.height = 'auto';
    this.message.style.height = `${Math.min(160, Math.max(46, this.message.scrollHeight + 2))}px`;
  }

  async refresh() {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      this.status = await this.ide.api('/api/git/status');
    } catch (error) {
      this.status = { repo: true, error: error.message };
    }
    this.busy = false;
    if (this.again) {
      this.again = false;
      return this.refresh();
    }
    const map = new Map();
    for (const f of (this.status && this.status.files) || []) {
      const letter = letterOf(f, false) || letterOf(f, true);
      if (letter && !f.path.startsWith('..')) map.set(f.path, letter);
    }
    this.ide.decorate(map);
    this.ide.badge(((this.status && this.status.files) || []).length);
    if (this.shown) this.render();
  }

  show(focus) {
    this.shown = true;
    this.refresh();
    if (focus) setTimeout(() => this.message.focus(), 0);
  }

  render() {
    const st = this.status;
    if (!st) return this.root.replaceChildren(h('div.side-empty', 'Reading the repository…'));
    if (!st.repo) {
      this.root.replaceChildren(h('div.side-empty',
        h('p', st.reason === 'git is not installed' ? 'git is not installed, so source control is not available.' : 'This folder is not a git repository.'),
        st.reason ? null : h('button.btn', { onclick: () => this.run('/api/git/init', {}, 'Created a repository') }, icon('git'), 'Create a repository')));
      return;
    }
    if (st.error) return this.root.replaceChildren(h('div.side-empty', h('p', st.error)));
    const staged = st.files.filter((f) => f.index !== ' ' && f.index !== '?');
    const changes = st.files.filter((f) => f.work !== ' ');
    const branch = h('button.git-branch', { title: 'Switch or create a branch', onclick: () => this.branchMenu() },
      icon('git'), h('span', st.branch || 'no branch (detached)'),
      st.ahead ? h('span.git-count', `↑${st.ahead}`) : null, st.behind ? h('span.git-count', `↓${st.behind}`) : null);
    const commitBtn = h('button.btn.btn-primary.git-commit', { onclick: () => this.commit(), disabled: !st.files.length }, icon('check'), staged.length ? `Commit ${staged.length} file${staged.length === 1 ? '' : 's'}` : 'Commit');
    this.root.replaceChildren(...[
      h('div.git-top', branch, this.message, commitBtn),
      this.section('staged', 'Staged changes', staged, true),
      this.section('changes', 'Changes', changes, false),
      this.historySection(),
    ].filter(Boolean));
    this.autosize();
  }

  section(key, title, list, staged) {
    if (!list.length && key === 'staged') return null;
    const open = !this.collapsed.has(key);
    const all = staged
      ? h('button.icon-btn.small', { title: 'Unstage all', 'aria-label': 'Unstage all', onclick: (e) => { e.stopPropagation(); this.run('/api/git/unstage', { paths: list.map((f) => f.path) }); } }, icon('minus'))
      : list.length ? h('button.icon-btn.small', { title: 'Stage all', 'aria-label': 'Stage all', onclick: (e) => { e.stopPropagation(); this.run('/api/git/stage', { paths: list.map((f) => f.path) }); } }, icon('plus')) : null;
    const head = h('div.git-section', { onclick: () => this.toggle(key) }, icon(open ? 'chevron-down' : 'chevron-right', 'tree-chevron'), h('span', title), h('span.sr-count', String(list.length)), h('span.git-section-actions', all));
    if (!open) return head;
    const rows = list.map((f) => {
      const letter = letterOf(f, staged) || 'M';
      const name = f.path.slice(f.path.lastIndexOf('/') + 1);
      const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
      const actions = staged
        ? [h('button.icon-btn.small', { title: 'Unstage', 'aria-label': `Unstage ${name}`, onclick: (e) => { e.stopPropagation(); this.run('/api/git/unstage', { paths: [f.path] }); } }, icon('minus'))]
        : [
            h('button.icon-btn.small', { title: 'Discard the changes', 'aria-label': `Discard changes to ${name}`, onclick: (e) => { e.stopPropagation(); this.discard([f]); } }, icon('undo')),
            h('button.icon-btn.small', { title: 'Stage', 'aria-label': `Stage ${name}`, onclick: (e) => { e.stopPropagation(); this.run('/api/git/stage', { paths: [f.path] }); } }, icon('plus')),
          ];
      return h('div.git-file.git-' + letter, {
        title: `${f.path} (${NAMES[letter] || 'changed'})`,
        onclick: () => this.diff(f, staged),
        oncontextmenu: (e) => {
          e.preventDefault();
          openMenu(e.clientX, e.clientY, [
            { label: 'Show the changes', icon: 'eye', run: () => this.diff(f, staged) },
            { label: 'Open the file', icon: 'file', disabled: letter === 'D', run: () => this.ide.open(f.path) },
            'sep',
            staged ? { label: 'Unstage', icon: 'minus', run: () => this.run('/api/git/unstage', { paths: [f.path] }) } : { label: 'Stage', icon: 'plus', run: () => this.run('/api/git/stage', { paths: [f.path] }) },
            staged ? null : { label: 'Discard the changes…', icon: 'undo', danger: true, run: () => this.discard([f]) },
          ].filter(Boolean));
        },
      }, icon(name.endsWith('.anvil') ? 'code' : 'file', 'tree-icon'), h('span.git-name', name), h('span.sr-dir', dir), h('span.git-actions', ...actions), h('span.git-letter', letter));
    });
    if (!rows.length) rows.push(h('div.git-none', 'No changes.'));
    return h('div', head, ...rows);
  }

  historySection() {
    const open = !this.collapsed.has('history');
    const head = h('div.git-section', { onclick: () => this.toggle('history') }, icon(open ? 'chevron-down' : 'chevron-right', 'tree-chevron'), h('span', 'History'));
    if (!open) return head;
    const list = h('div.git-history', h('div.git-none', 'Reading…'));
    this.ide.api('/api/git/log?limit=60').then((r) => {
      list.replaceChildren(...(r.commits.length ? r.commits.map((c) => h('div.git-commit-row', { title: `${c.hash}\n${c.author}, ${c.when}` },
        h('span.git-subject', c.subject), ...c.refs.slice(0, 2).map((x) => h('span.git-ref', x.replace(/^HEAD -> /, ''))), h('span.git-when', c.when))) : [h('div.git-none', 'No commits yet.')]));
    }, () => list.replaceChildren(h('div.git-none', 'No commits yet.')));
    return h('div', head, list);
  }

  toggle(key) {
    if (this.collapsed.has(key)) this.collapsed.delete(key);
    else this.collapsed.add(key);
    this.ide.prefs.gitCollapsed = [...this.collapsed];
    this.ide.savePrefs();
    this.render();
  }

  async run(path, body, done) {
    try {
      await this.ide.api(path, body);
      if (done) toast(done);
    } catch (error) {
      toast(error.message, 'error');
    }
    await this.refresh();
    this.ide.refreshDocs();
  }

  async discard(list) {
    const names = list.map((f) => f.path.slice(f.path.lastIndexOf('/') + 1));
    const untracked = list.some((f) => f.index === '?' && f.work === '?');
    const yes = await ask('Discard changes', `${untracked ? 'Delete' : 'Discard the changes to'} ${names.length === 1 ? names[0] : `${names.length} files`}? This cannot be undone.`, [
      { label: 'Cancel', value: false },
      { label: untracked ? 'Delete' : 'Discard', value: true, primary: true },
    ]);
    if (yes) this.run('/api/git/discard', { paths: list.map((f) => f.path) });
  }

  async commit({ amend = false } = {}) {
    const st = this.status;
    if (!st || !st.repo) return;
    const message = this.message.value.trim();
    if (!message && !amend) {
      toast('Write a commit message first', 'error');
      this.message.focus();
      return;
    }
    const staged = st.files.filter((f) => f.index !== ' ' && f.index !== '?');
    let all = false;
    if (!staged.length && !amend) {
      const choice = await ask('Nothing is staged', 'Stage every change and commit them all?', [
        { label: 'Cancel', value: false },
        { label: 'Commit all changes', value: true, primary: true },
      ]);
      if (!choice) return;
      // new files are not part of `commit --all`, so stage everything first
      await this.ide.api('/api/git/stage', { paths: st.files.map((f) => f.path) }).catch(() => {});
      all = true;
    }
    try {
      const r = await this.ide.api('/api/git/commit', { message, amend, all });
      this.message.value = '';
      this.ide.prefs.gitMessage = '';
      this.ide.savePrefs();
      toast(r.out.split('\n')[0] || 'Committed');
    } catch (error) {
      toast(error.message, 'error');
    }
    this.refresh();
  }

  async sync(op) {
    const doing = { pull: 'Pulling', push: 'Pushing', fetch: 'Fetching' }[op];
    toast(`${doing}…`);
    try {
      const r = await this.ide.api('/api/git/sync', { op });
      toast((r.out || r.err || `${op} finished`).split('\n').filter(Boolean).pop());
    } catch (error) {
      toast(error.message.split('\n').filter(Boolean).slice(-1)[0] || `git ${op} failed`, 'error');
    }
    this.refresh();
    this.ide.refreshDocs();
  }

  moreMenu(e) {
    const r = e.currentTarget.getBoundingClientRect();
    openMenu(r.left, r.bottom + 4, [
      { label: 'Fetch', icon: 'sync', run: () => this.sync('fetch') },
      { label: 'Pull', icon: 'download', run: () => this.sync('pull') },
      { label: 'Push', icon: 'upload', run: () => this.sync('push') },
      'sep',
      { label: 'Commit, changing the last commit', icon: 'history', run: () => this.commit({ amend: true }) },
      { label: 'Stage all changes', icon: 'plus', run: () => this.run('/api/git/stage', { paths: (this.status.files || []).map((f) => f.path) }) },
      { label: 'Unstage all', icon: 'minus', run: () => this.run('/api/git/unstage', { paths: (this.status.files || []).filter((f) => f.index !== ' ' && f.index !== '?').map((f) => f.path) }) },
      'sep',
      { label: 'Switch branch…', icon: 'git', run: () => this.branchMenu() },
    ]);
  }

  async branchMenu() {
    let list = [];
    try {
      list = (await this.ide.api('/api/git/branches')).branches;
    } catch (error) {
      return toast(error.message, 'error');
    }
    const items = [{ group: '', label: 'Create a new branch…', icon: 'plus', run: () => this.newBranch() }];
    for (const b of list) {
      if (b.current) continue;
      items.push({ group: b.remote ? 'Remote branches' : 'Branches', label: b.name, detail: b.upstream || '', icon: 'git', run: () => this.run('/api/git/switch', { name: b.remote ? b.name.replace(/^[^/]+\//, '') : b.name }, `Switched to ${b.name}`) });
    }
    openPalette({ placeholder: 'Switch to a branch…', items });
  }

  newBranch() {
    openDialog('New branch', (body, foot, close) => {
      const input = h('input.text-input', { placeholder: 'branch-name', spellcheck: false, style: { width: '100%' } });
      const err = h('div.dialog-error');
      body.append(h('div', { style: { padding: '12px 16px', display: 'grid', gap: '8px' } }, h('label', { style: { color: 'var(--fg-2)', fontSize: '12px' } }, 'Starts from the current commit and switches to it'), input, err));
      const go = async () => {
        try {
          await this.ide.api('/api/git/switch', { name: input.value.trim(), create: true });
          close();
          toast(`Switched to ${input.value.trim()}`);
          this.refresh();
        } catch (error) {
          err.textContent = error.message;
        }
      };
      input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
      foot.append(h('div.grow'), h('button.btn', { onclick: close }, 'Cancel'), h('button.btn.btn-primary', { onclick: go }, 'Create'));
      setTimeout(() => input.focus(), 0);
    }, { width: '420px' });
  }

  async diff(f, staged) {
    let text = '';
    try {
      text = (await this.ide.api('/api/git/diff', { path: f.path, staged })).diff;
    } catch (error) {
      return toast(error.message, 'error');
    }
    const letter = letterOf(f, staged);
    openDialog(`${f.path} · ${staged ? 'staged' : 'not staged'}`, (body, foot, close) => {
      body.append(renderDiff(text));
      foot.append(
        h('button.btn', { onclick: () => { close(); this.ide.open(f.path); }, disabled: letter === 'D' }, icon('file'), 'Open the file'),
        h('div.grow'),
        staged
          ? h('button.btn', { onclick: () => { close(); this.run('/api/git/unstage', { paths: [f.path] }); } }, icon('minus'), 'Unstage')
          : h('button.btn.btn-primary', { onclick: () => { close(); this.run('/api/git/stage', { paths: [f.path] }); } }, icon('plus'), 'Stage'));
    }, { width: 'min(980px, 92vw)' });
  }
}

/** a unified diff as rows with old and new line numbers */
function renderDiff(text) {
  const box = h('div.diff');
  if (!text.trim()) {
    box.append(h('div.out-empty', 'No changes to show (the file may be binary, or only its mode changed).'));
    return box;
  }
  let a = 0;
  let b = 0;
  const rows = [];
  for (const line of text.split('\n')) {
    if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(line)) continue;
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      a = Number(hunk[1]);
      b = Number(hunk[2]);
      rows.push(h('div.diff-hunk', `@@ ${line.slice(2, line.indexOf('@@', 2)).trim()} @@${hunk[3]}`));
      continue;
    }
    if (line.startsWith('\\')) continue;
    const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'same';
    const left = kind === 'add' ? '' : String(a++);
    const right = kind === 'del' ? '' : String(b++);
    rows.push(h('div.diff-row.' + kind, h('span.diff-n', left), h('span.diff-n', right), h('span.diff-sign', kind === 'add' ? '+' : kind === 'del' ? '−' : ''), h('span.diff-text', line.slice(1))));
  }
  box.append(...rows);
  return box;
}

/**
 * Lines changed since the last commit, for marks in the gutter:
 * [{line, kind: 'add'|'mod'|'del'}] for the new text.
 */
export function lineChanges(base, text) {
  if (base === null || base === undefined) return [];
  const a = base.split('\n');
  const b = text.split('\n');
  if (a.length * b.length > 4e6) return [];
  // trim the common start and end, then a table of common subsequences for the middle
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) table[i][j] = a[start + i] === b[start + j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      i++;
      j++;
      continue;
    }
    // a run of removed and added lines: lines both removed and added count as changed
    let removed = 0;
    const added = [];
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) break;
      if (j < m && (i >= n || table[i][j + 1] >= table[i + 1][j])) added.push(start + j++);
      else {
        i++;
        removed++;
      }
    }
    added.forEach((line, k) => out.push({ line: line + 1, kind: k < removed ? 'mod' : 'add' }));
    if (removed > added.length) out.push({ line: Math.max(1, start + j), kind: 'del' });
  }
  return out;
}
