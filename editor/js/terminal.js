// The terminal panel: shells in the project folder, drawn by xterm.js.
// Several can be open; each keeps running while the panel is hidden.

import { Terminal } from '/vendor/xterm/xterm.mjs';
import { FitAddon } from '/vendor/xterm/addon-fit.mjs';
import { h } from './dom.js';
import { icon } from './icons.js';
import { toast } from './ui.js';

const THEME = {
  background: '#1b1d22', foreground: '#e4e6ea', cursor: '#e4e6ea', cursorAccent: '#1b1d22', selectionBackground: 'rgba(110, 139, 255, 0.35)',
  black: '#2a2d34', red: '#f0646d', green: '#4fc28a', yellow: '#e0b04f', blue: '#6e8bff', magenta: '#d283d2', cyan: '#56b8c4', white: '#d0d4da',
  brightBlack: '#626975', brightRed: '#ff8a91', brightGreen: '#74d9a6', brightYellow: '#f0c987', brightBlue: '#98b0ff', brightMagenta: '#e3a8e3', brightCyan: '#82d1db', brightWhite: '#f5f6f8',
};

export class TerminalPanel {
  /** ide: api, token, visible() -> whether the panel shows the terminal */
  constructor(host, ide) {
    this.ide = ide;
    this.sessions = [];
    this.active = null;
    this.tabs = h('div.term-tabs', { role: 'tablist', 'aria-label': 'Terminals' });
    this.view = h('div.term-view');
    this.root = h('div.term-panel', this.view, h('div.term-side', this.tabs, h('div.term-actions',
      h('button.icon-btn.small', { title: 'New terminal', 'aria-label': 'New terminal', onclick: () => this.create() }, icon('plus')),
      h('button.icon-btn.small', { title: 'Close this terminal', 'aria-label': 'Close this terminal', onclick: () => this.active && this.close(this.active) }, icon('trash')))));
    host.append(this.root);
    new ResizeObserver(() => this.fit()).observe(this.view);
  }

  /** shows the panel's terminal, starting one if none is open */
  async shown() {
    if (!this.sessions.length) await this.create();
    else this.select(this.active || this.sessions[0]);
  }

  async create() {
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: true,
      allowProposedApi: false,
      scrollback: 5000,
      theme: THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const el = h('div.term-host');
    this.view.append(el);
    term.open(el);
    try {
      fit.fit();
    } catch {}
    let info;
    try {
      info = await this.ide.api('/api/term', { cols: term.cols, rows: term.rows });
    } catch (error) {
      el.remove();
      term.dispose();
      toast(`The terminal did not start: ${error.message}`, 'error');
      return null;
    }
    const s = { id: info.id, term, fit, el, pty: info.pty, name: info.shell.split(/[\\/]/).pop().replace(/\.exe$/i, ''), line: '', exited: false };
    this.sessions.push(s);
    if (info.note) term.write(`\x1b[2m${info.note}; typed lines are sent when you press Enter.\x1b[0m\r\n`);
    // keystrokes go out together, a few milliseconds at a time
    let queue = '';
    let timer = null;
    const flush = () => {
      timer = null;
      const data = queue;
      queue = '';
      this.ide.api(`/api/term/${s.id}/input`, { data }).catch(() => {});
    };
    const send = (data) => {
      queue += data;
      if (!timer) timer = setTimeout(flush, 4);
    };
    term.onData((data) => {
      if (s.exited) return;
      if (s.pty) return send(data);
      // without a pseudo-terminal the panel edits the line itself
      for (const ch of data) {
        if (ch === '\r') {
          term.write('\x1b[2K\r');
          send(s.line + '\r\n');
          s.line = '';
        } else if (ch === '\x7f') {
          if (s.line) {
            s.line = s.line.slice(0, -1);
            term.write('\b \b');
          }
        } else if (ch >= ' ') {
          s.line += ch;
          term.write(ch);
        }
      }
    });
    term.onResize(({ cols, rows }) => this.ide.api(`/api/term/${s.id}/resize`, { cols, rows }).catch(() => {}));
    s.events = new EventSource(`/api/term/${s.id}/events?token=${encodeURIComponent(this.ide.token)}`);
    s.events.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'data') term.write(s.pty ? m.data : m.data.replace(/\r?\n/g, '\r\n'));
      else if (m.type === 'exit') {
        s.exited = true;
        s.events.close();
        term.write(`\r\n\x1b[2m[the shell ended${m.code ? ` with code ${m.code}` : ''}; press any key to close]\x1b[0m`);
        term.onKey(() => this.close(s));
        this.renderTabs();
      }
    };
    this.select(s);
    return s;
  }

  select(s) {
    this.active = s;
    for (const x of this.sessions) x.el.hidden = x !== s;
    this.renderTabs();
    this.fit();
    if (this.ide.visible()) s.term.focus();
  }

  async close(s) {
    const i = this.sessions.indexOf(s);
    if (i < 0) return;
    this.sessions.splice(i, 1);
    if (s.events) s.events.close();
    if (!s.exited) this.ide.api(`/api/term/${s.id}/kill`, {}).catch(() => {});
    s.term.dispose();
    s.el.remove();
    if (this.active === s) this.active = this.sessions[i] || this.sessions[i - 1] || null;
    if (this.active) this.select(this.active);
    else this.renderTabs();
  }

  renderTabs() {
    this.tabs.replaceChildren(...this.sessions.map((s, i) => h('button.term-tab' + (s === this.active ? '.active' : '') + (s.exited ? '.exited' : ''), {
      role: 'tab',
      'aria-selected': String(s === this.active),
      title: s.exited ? `${s.name} (ended)` : s.name,
      onclick: () => this.select(s),
    }, icon('terminal'), h('span', `${i + 1}. ${s.name}`))));
  }

  fit() {
    const s = this.active;
    if (!s || !this.view.offsetWidth) return;
    try {
      s.fit.fit();
    } catch {}
  }

  focus() {
    if (this.active) this.active.term.focus();
  }

  /** runs a command in a terminal, as if typed */
  async runCommand(command) {
    const s = this.active && !this.active.exited ? this.active : await this.create();
    if (!s) return;
    this.select(s);
    this.ide.api(`/api/term/${s.id}/input`, { data: command + (s.pty ? '\r' : '\r\n') }).catch(() => {});
  }

  /** stops every shell (the page is going away) */
  closeAll() {
    for (const s of [...this.sessions]) this.close(s);
  }
}
