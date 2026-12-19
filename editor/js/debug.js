// The Run and debug view: starts a program in the debugger (debug-worker.js),
// shows where it stopped, its variables and call stack, and the breakpoints.

import { h } from './dom.js';
import { icon } from './icons.js';
import { toast } from './ui.js';

const CONTINUE = 1;
const OVER = 2;
const INTO = 3;
const OUT = 4;

export class Debugger {
  /**
   * ide: prepare() -> {src, file, files, program, lines, main} or null; token;
   * console (the output panel); showPaused({path, line}|null); open(path, line);
   * breakpoints() -> [{path, line}]; toggleBreakpoint(path, line, on); fileOfLine(line) -> {path, line};
   * lineOf(path, line) -> combined line; onState(running); run() (a normal run)
   */
  constructor(host, ide) {
    this.ide = ide;
    this.worker = null;
    this.paused = null;
    this.frame = 0;
    this.open = new Set(); // expanded variables, by path
    this.root = h('div.debug');
    host.append(this.root);
    this.render();
  }

  get active() {
    return !!this.worker;
  }

  async start({ stopAtStart = false } = {}) {
    if (!self.crossOriginIsolated || typeof SharedArrayBuffer !== 'function') {
      toast('The debugger needs a cross-origin isolated page; restart Anvil IDE', 'error');
      return;
    }
    this.stop(true);
    const job = await this.ide.prepare();
    if (!job) return;
    this.job = job;
    this.control = new SharedArrayBuffer(16);
    this.data = new SharedArrayBuffer(1 << 16);
    this.bps = new SharedArrayBuffer(job.lineCount + 2);
    this.syncBreakpoints();
    const con = this.ide.console;
    con.begin(`${job.name} in the debugger`);
    this.started = performance.now();
    this.worker = new Worker('/editor/js/debug-worker.js', { type: 'module' });
    this.worker.onmessage = (e) => this.message(e.data);
    this.worker.onerror = (e) => {
      e.preventDefault();
      con.note(`The debugger could not start: ${e.message || 'module workers are not supported here'}`, 'fail');
      this.finish();
    };
    this.worker.postMessage({ type: 'start', token: this.ide.token, src: job.src, file: job.name, files: job.files, program: job.program, lines: job.lines, breakpoints: this.bps, control: this.control, data: this.data, args: job.args || [], stopAtStart });
    this.ide.onState(true);
    this.render();
  }

  message(m) {
    const con = this.ide.console;
    switch (m.type) {
      case 'out':
        con.write(m.text);
        break;
      case 'err':
        con.write(m.text, true);
        break;
      case 'ask':
        con.ask();
        break;
      case 'compile-error':
        con.note(`Build failed: ${m.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message)[0] || 'errors'}. See Problems.`, 'fail');
        this.finish();
        break;
      case 'paused':
        this.paused = m;
        this.frame = 0;
        this.ide.showPaused(this.where(m.stack[0] ? m.stack[0].line : m.line), m.reason, m.message);
        this.render();
        break;
      case 'resumed':
        this.paused = null;
        this.ide.showPaused(null);
        this.render();
        break;
      case 'done': {
        con.end();
        const ms = m.ms < 1000 ? `${Math.round(m.ms)} ms` : `${(m.ms / 1000).toFixed(2)} s`;
        if (m.code === 0) con.note(`Finished in ${ms}`, 'ok');
        else con.note(`Exited with code ${m.code} after ${ms}`, 'fail');
        this.finish();
        break;
      }
    }
  }

  /** a line of the combined program as {path, line} in its file */
  where(line) {
    return this.ide.fileOfLine(this.job, line);
  }

  /** typed input for prompt(); null ends the input */
  input(text) {
    if (!this.worker) return false;
    const ctl = new Int32Array(this.control);
    if (Atomics.load(ctl, 1) !== 1) return true;
    if (text === null) Atomics.store(ctl, 1, 3);
    else {
      let bytes = new TextEncoder().encode(text.replace(/\r?\n$/, ''));
      if (bytes.length > this.data.byteLength) bytes = bytes.slice(0, this.data.byteLength);
      new Uint8Array(this.data).set(bytes);
      ctl[2] = bytes.length;
      Atomics.store(ctl, 1, 2);
    }
    Atomics.notify(ctl, 1);
    return true;
  }

  command(c) {
    if (!this.worker || !this.paused) return;
    const ctl = new Int32Array(this.control);
    Atomics.store(ctl, 0, c);
    Atomics.notify(ctl, 0);
  }

  resume() {
    this.command(CONTINUE);
  }
  stepOver() {
    this.command(OVER);
  }
  stepInto() {
    this.command(INTO);
  }
  stepOut() {
    this.command(OUT);
  }

  stop(quiet = false) {
    if (!this.worker) return;
    this.worker.terminate();
    if (!quiet) {
      this.ide.console.end();
      this.ide.console.note('Stopped');
    }
    this.finish();
  }

  restart() {
    this.stop(true);
    this.start();
  }

  finish() {
    if (this.worker) this.worker.terminate();
    this.worker = null;
    this.paused = null;
    this.ide.showPaused(null);
    this.ide.onState(false);
    this.render();
  }

  /** the breakpoints, as lines of the combined program, into shared memory the worker reads */
  syncBreakpoints() {
    if (!this.bps || !this.job) return;
    const map = new Uint8Array(this.bps);
    map.fill(0);
    for (const bp of this.ide.breakpoints()) {
      if (bp.off) continue;
      const line = this.ide.lineOf(this.job, bp.path, bp.line);
      if (line > 0 && line < map.length) map[line] = 1;
    }
  }

  render() {
    const p = this.paused;
    const btn = (name, label, keys, fn, enabled = true) => h('button.icon-btn.small', { title: `${label}${keys ? ` (${keys})` : ''}`, 'aria-label': label, disabled: !enabled, onclick: fn }, icon(name));
    const bar = this.worker
      ? h('div.debug-bar',
          btn('continue', 'Continue', 'F5', () => this.resume(), !!p),
          btn('step-over', 'Step over', 'F10', () => this.stepOver(), !!p),
          btn('step-into', 'Step into', 'F11', () => this.stepInto(), !!p),
          btn('step-out', 'Step out', 'Shift+F11', () => this.stepOut(), !!p),
          btn('restart', 'Restart', 'Ctrl+Shift+F5', () => this.restart()),
          btn('stop', 'Stop', 'Shift+F5', () => this.stop()),
          h('span.debug-state', p ? (p.reason === 'error' ? 'Stopped at an error' : p.reason === 'breakpoint' ? 'Paused at a breakpoint' : 'Paused') : 'Running'))
      : h('div.debug-start',
          h('button.btn.btn-primary', { onclick: () => this.start() }, icon('bug'), 'Start debugging'),
          h('button.btn', { title: 'Pause at the first statement', onclick: () => this.start({ stopAtStart: true }) }, icon('step-into'), 'Step in'),
          h('p.debug-help', 'Click a line number to set a breakpoint. The debugger runs the program as JavaScript; ', h('code', 'extern'), ' C functions and ', h('code', 'shell()'), ' need Run (Ctrl+Enter).'));
    const parts = [bar];
    if (p && p.message) parts.push(h('div.debug-error', icon('error'), h('span', p.message)));
    if (p) {
      parts.push(this.section('Variables', this.variables(p.frames[this.frame] || [])));
      parts.push(this.section('Call stack', p.stack.map((f, i) => {
        const at = this.where(f.line);
        return h('button.debug-frame' + (i === this.frame ? '.active' : ''), {
          onclick: () => {
            this.frame = i;
            this.ide.showPaused(at, i === 0 ? p.reason : 'frame');
            this.render();
          },
        }, h('span.df-name', f.name === 'main' ? 'Program' : f.name), h('span.df-at', `${baseName(at.path)}:${at.line}`));
      })));
    }
    const bps = this.ide.breakpoints();
    parts.push(this.section('Breakpoints', bps.length ? bps.map((bp) => h('div.debug-bp',
      h('input', { type: 'checkbox', checked: !bp.off, title: 'On or off', onchange: (e) => this.ide.toggleBreakpoint(bp.path, bp.line, e.target.checked ? 'on' : 'off') }),
      h('button.debug-bp-name', { onclick: () => this.ide.open(bp.path, bp.line) }, `${baseName(bp.path)}:${bp.line}`),
      h('button.icon-btn.small', { title: 'Remove', 'aria-label': 'Remove the breakpoint', onclick: () => this.ide.toggleBreakpoint(bp.path, bp.line, 'remove') }, icon('x')))) : [h('div.git-none', 'None. Click a line number in an .anvil file.')]));
    this.root.replaceChildren(...parts);
  }

  section(title, rows) {
    return h('div.debug-section', h('div.git-section.static', h('span', title)), ...rows);
  }

  variables(list, path = '', depth = 0) {
    if (!list.length && !depth) return [h('div.git-none', 'No variables here.')];
    const rows = [];
    for (const v of list) {
      const key = `${this.frame}/${path}/${v.name}`;
      const open = this.open.has(key);
      const kids = v.children && v.children.length;
      rows.push(h('div.debug-var', {
        style: { paddingLeft: `${10 + depth * 14}px` },
        title: `${v.name}: ${v.type}\n${v.text}`,
        onclick: () => {
          if (!kids) return;
          if (open) this.open.delete(key);
          else this.open.add(key);
          this.render();
        },
      }, kids ? icon(open ? 'chevron-down' : 'chevron-right', 'tree-chevron') : h('span.tree-chevron'), h('span.dv-name', v.name), h('span.dv-type', v.type), h('span.dv-value', v.text)));
      if (kids && open) {
        rows.push(...this.variables(v.children, `${path}/${v.name}`, depth + 1));
        if (v.more) rows.push(h('div.git-none', { style: { paddingLeft: `${38 + depth * 14}px` } }, `and ${v.more} more`));
      }
    }
    return rows;
  }
}

const baseName = (p) => String(p || '').split(/[\\/]/).pop();
