// Shells for Anvil IDE's terminal panel. On Linux and macOS a shell runs in
// a real pseudo-terminal through a small helper (src/pty.c, built on first
// use); on Windows, cmd.exe runs with plain pipes and the panel edits lines.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { findCompiler, cacheDir, ROOT } from './build.js';
import { IS_WIN } from './platform.js';

const BACKLOG = 256 * 1024;

let helperPath = null;
/** the pty helper, compiled once for each version of its source */
function ptyHelper() {
  if (IS_WIN) return null;
  if (helperPath && existsSync(helperPath)) return helperPath;
  const src = join(ROOT, 'src', 'pty.c');
  const hash = createHash('sha256').update(readFileSync(src)).digest('hex').slice(0, 12);
  const dir = join(cacheDir(), 'tools');
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `anvil-pty-${hash}`);
  if (!existsSync(out)) {
    const { cc } = findCompiler();
    const r = spawnSync(cc, ['-O2', '-o', out, src, ...(process.platform === 'linux' ? ['-lutil'] : [])], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`the terminal helper did not build: ${(r.stderr || '').trim().split('\n')[0]}`);
  }
  helperPath = out;
  return out;
}

function shell() {
  if (IS_WIN) return process.env.COMSPEC || 'cmd.exe';
  for (const s of [process.env.SHELL, '/bin/bash', '/bin/zsh', '/bin/sh']) if (s && existsSync(s)) return s;
  return '/bin/sh';
}

export class Terminal {
  constructor({ cwd, cols = 80, rows = 24 }) {
    this.id = randomBytes(8).toString('hex');
    this.listeners = new Set();
    this.backlog = '';
    this.done = false;
    this.code = null;
    const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Anvil IDE' };
    delete env.ANVIL_EDITOR;
    delete env.ANVIL_EXIT_WHEN_CLOSED;
    this.shell = shell();
    let helper = null;
    try {
      helper = ptyHelper();
    } catch (error) {
      this.note = error.message;
    }
    this.pty = !!helper;
    this.child = helper
      ? spawn(helper, [String(cols), String(rows), this.shell], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(this.shell, [], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out = new StringDecoder('utf8');
    const err = new StringDecoder('utf8');
    this.child.stdout.on('data', (d) => this.emit({ type: 'data', data: out.write(d) }));
    this.child.stderr.on('data', (d) => this.emit({ type: 'data', data: err.write(d) }));
    this.child.on('error', (error) => this.emit({ type: 'data', data: `\r\nThe shell did not start: ${error.message}\r\n` }));
    this.child.on('close', (code) => {
      this.done = true;
      this.code = code;
      this.emit({ type: 'exit', code });
    });
    this.child.stdin.on('error', () => {});
  }

  emit(event) {
    if (event.type === 'data') {
      if (!event.data) return;
      this.backlog = (this.backlog + event.data).slice(-BACKLOG);
    }
    for (const fn of this.listeners) fn(event);
  }

  write(data) {
    if (!this.done && this.child.stdin.writable) this.child.stdin.write(String(data));
  }

  resize(cols, rows) {
    cols = Math.max(2, Math.min(1000, cols | 0));
    rows = Math.max(1, Math.min(500, rows | 0));
    if (this.pty && !this.done) this.child.stdin.write(`\x1b]anvil;size;${cols};${rows}\x07`);
  }

  kill() {
    if (this.done) return;
    // closing the input ends the shell (the helper hangs it up); KILL if it does not go
    this.child.stdin.end();
    setTimeout(() => !this.done && this.child.kill('SIGKILL'), 1500);
  }
}
