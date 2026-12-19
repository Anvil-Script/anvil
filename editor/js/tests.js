// The Tests view: every `test` block in the project folder, run as `anvil
// test` runs them (natively), with what passed, what failed and why.

import { h } from './dom.js';
import { icon } from './icons.js';
import { openDialog, toast } from './ui.js';

const TEST_LINE = /^test\s+"((?:[^"\\]|\\.)*)"/;

export class TestsView {
  /** ide: api, files() -> [rel], text(abs) -> text|null, abs(rel), rel(abs), source(abs) -> unsaved text|undefined, open(abs, line), badge(n), beforeRun() */
  constructor(host, actionsHost, ide) {
    this.ide = ide;
    this.files = []; // [{path, rel, tests: [{name, line}]}]
    this.results = new Map(); // path + '\0' + name -> {status, message, ms, output, at}
    this.running = new Set(); // keys being run
    this.collapsed = new Set();
    this.root = h('div.tests');
    host.append(this.root);
    const act = (name, title, fn) => h('button.icon-btn.small', { title, 'aria-label': title, onclick: fn }, icon(name));
    actionsHost.append(act('play', 'Run all tests', () => this.runAll()), act('refresh', 'Find the tests again', () => this.scan()));
    actionsHost.classList.add('always');
  }

  key(path, name) {
    return path + '\0' + name;
  }

  async show() {
    this.shown = true;
    if (!this.scanned) await this.scan();
    else this.render();
  }

  /** finds `test "name"` lines in every .anvil file */
  async scan() {
    this.scanned = true;
    this.root.replaceChildren(h('div.side-empty', 'Looking for tests…'));
    const rels = (await this.ide.files()).filter((f) => f.endsWith('.anvil')).slice(0, 400);
    const found = [];
    for (const rel of rels) {
      const path = this.ide.abs(rel);
      const text = await this.ide.text(path);
      if (!text) continue;
      const tests = [];
      text.split('\n').forEach((line, i) => {
        const m = line.match(TEST_LINE);
        if (m) tests.push({ name: m[1].replace(/\\(.)/g, '$1'), line: i + 1 });
      });
      if (tests.length) found.push({ path, rel, tests });
    }
    this.files = found;
    this.render();
  }

  /** a file was saved or changed: its tests may have changed */
  async rescanFile(path, text) {
    if (!this.scanned) return;
    const rel = this.ide.rel(path);
    if (!rel || !rel.endsWith('.anvil')) return;
    const tests = [];
    text.split('\n').forEach((line, i) => {
      const m = line.match(TEST_LINE);
      if (m) tests.push({ name: m[1].replace(/\\(.)/g, '$1'), line: i + 1 });
    });
    const at = this.files.findIndex((f) => f.path === path);
    if (at >= 0 && tests.length) this.files[at].tests = tests;
    else if (at >= 0) this.files.splice(at, 1);
    else if (tests.length) this.files.push({ path, rel, tests });
    this.files.sort((a, b) => a.rel.localeCompare(b.rel));
    this.render();
  }

  counts() {
    let pass = 0;
    let fail = 0;
    for (const f of this.files) for (const t of f.tests) {
      const r = this.results.get(this.key(f.path, t.name));
      if (r && r.status === 'pass') pass++;
      if (r && r.status === 'fail') fail++;
    }
    return { pass, fail, total: this.files.reduce((n, f) => n + f.tests.length, 0) };
  }

  render() {
    const c = this.counts();
    this.ide.badge(c.fail);
    if (!this.shown) return;
    if (!this.files.length) {
      this.root.replaceChildren(h('div.side-empty', h('p', 'No tests in this folder.'), h('p', 'A test is a block like this:'), h('pre.tests-example', 'test "adding"\n    assert add(2, 2) == 4')));
      return;
    }
    const summary = h('div.tests-summary', this.running.size ? 'Running…' : c.pass + c.fail ? `${c.pass} passed${c.fail ? `, ${c.fail} failed` : ''} of ${c.total}` : `${c.total} test${c.total === 1 ? '' : 's'}`);
    const rows = [summary];
    for (const f of this.files) {
      const open = !this.collapsed.has(f.path);
      const statuses = f.tests.map((t) => this.status(f.path, t.name));
      const fileStatus = statuses.includes('running') ? 'running' : statuses.includes('fail') ? 'fail' : statuses.every((s) => s === 'pass') ? 'pass' : 'none';
      rows.push(h('div.test-file', { onclick: () => this.toggle(f.path) },
        icon(open ? 'chevron-down' : 'chevron-right', 'tree-chevron'), this.mark(fileStatus), h('span.test-name', f.rel),
        h('button.icon-btn.small.test-run', { title: `Run the tests in ${f.rel}`, 'aria-label': `Run the tests in ${f.rel}`, onclick: (e) => { e.stopPropagation(); this.runFile(f); } }, icon('play'))));
      if (!open) continue;
      for (const t of f.tests) {
        const r = this.results.get(this.key(f.path, t.name));
        const st = this.status(f.path, t.name);
        rows.push(h('div.test-row.' + st, { title: r && r.message ? r.message : t.name, onclick: () => this.ide.open(f.path, t.line) },
          this.mark(st), h('span.test-name', t.name), r && r.ms !== undefined && st === 'pass' ? h('span.test-ms', `${r.ms} ms`) : null,
          h('button.icon-btn.small.test-run', { title: 'Run this test', 'aria-label': `Run the test ${t.name}`, onclick: (e) => { e.stopPropagation(); this.runOne(f, t); } }, icon('play'))));
        if (st === 'fail' && r && r.message) {
          rows.push(h('button.test-failure', { onclick: () => this.details(f, t, r) }, r.message));
        }
      }
    }
    this.root.replaceChildren(...rows);
  }

  status(path, name) {
    const k = this.key(path, name);
    if (this.running.has(k)) return 'running';
    const r = this.results.get(k);
    return r ? r.status : 'none';
  }

  mark(st) {
    const names = { pass: 'check', fail: 'x', running: 'sync', skipped: 'minus', none: 'dot' };
    return h('span.test-mark.' + st, icon(names[st] || 'dot'));
  }

  toggle(path) {
    if (this.collapsed.has(path)) this.collapsed.delete(path);
    else this.collapsed.add(path);
    this.render();
  }

  details(f, t, r) {
    openDialog(`Test “${t.name}” failed`, (body, foot, close) => {
      body.append(h('pre.test-output', r.output || r.message));
      foot.append(h('div.grow'), h('button.btn', { onclick: () => { close(); this.runOne(f, t); } }, icon('play'), 'Run again'), h('button.btn.btn-primary', {
        onclick: () => {
          close();
          if (r.at && r.at.line) {
            // the error names the file relative to the test's file
            const dir = f.path.slice(0, Math.max(f.path.lastIndexOf('/'), f.path.lastIndexOf('\\')) + 1);
            const sep = f.path.includes('\\') ? '\\' : '/';
            const path = r.at.file === f.path.split(/[\\/]/).pop() ? f.path : dir + r.at.file.split('/').join(sep);
            this.ide.open(path, r.at.line);
          } else this.ide.open(f.path, t.line);
        },
      }, 'Go to the failure'));
    }, { width: 'min(760px, 92vw)' });
  }

  async runAll() {
    if (!this.scanned) await this.scan();
    await this.ide.beforeRun();
    for (const f of this.files) await this.runFile(f, { saved: true });
  }

  async runFile(f, { saved = false } = {}) {
    if (!saved) await this.ide.beforeRun();
    for (const t of f.tests) this.running.add(this.key(f.path, t.name));
    this.render();
    await this.request(f, null);
    for (const t of f.tests) this.running.delete(this.key(f.path, t.name));
    this.render();
  }

  async runOne(f, t) {
    await this.ide.beforeRun();
    const k = this.key(f.path, t.name);
    this.running.add(k);
    this.render();
    await this.request(f, { path: f.path, name: t.name });
    this.running.delete(k);
    this.render();
  }

  async request(f, only) {
    let r;
    try {
      r = await this.ide.api('/api/test', { path: f.path, source: this.ide.source(f.path), only });
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    if (!r.ok) {
      const d = (r.diagnostics || []).find((x) => x.severity === 'error');
      for (const t of f.tests) if (!only || t.name === only.name) this.results.set(this.key(f.path, t.name), { status: 'fail', message: `does not compile: ${d ? d.message : 'errors'}` });
      toast(`${f.rel} does not compile${d ? `: ${d.message}` : ''}`, 'error');
      return;
    }
    // tests from files this one uses come back too, under their own file
    for (const t of r.tests) this.results.set(this.key(t.path, t.name), t);
  }
}
