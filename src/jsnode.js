// The Node side of programs compiled to JavaScript: input from stdin, files,
// the shell and the clock, for `anvil run --js`, the tests and the debugger.

import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

/** io for runJS, reading input from `input` (text) or from this process's stdin */
export function nodeIO(options = {}) {
  let lines = null;
  let at = 0;
  const loadInput = () => {
    if (lines) return;
    let text = options.input;
    if (text === undefined) {
      try {
        text = readFileSync(0, 'utf8');
      } catch {
        text = '';
      }
    }
    lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
  };
  const wait = new Int32Array(new SharedArrayBuffer(4));
  return {
    out: options.out || ((s) => process.stdout.write(s)),
    err: options.err || ((s) => process.stderr.write(s)),
    readLine() {
      loadInput();
      return at < lines.length ? lines[at++] : null;
    },
    args: options.args || [],
    readFile: (path) => readFileSync(path, 'utf8'),
    writeFile: (path, text, append) => (append ? appendFileSync(path, text) : writeFileSync(path, text)),
    fileExists: (path) => existsSync(path),
    shell: (command) => {
      try {
        return execSync(command, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
      } catch (error) {
        return error.stdout || '';
      }
    },
    env: (name) => (process.env[name] === undefined ? null : process.env[name]),
    now: () => Date.now() / 1000,
    mono: () => performance.now() / 1000,
    sleep: (s) => Atomics.wait(wait, 0, 0, s * 1000),
    size: { width: process.stdout.columns || 80, height: process.stdout.rows || 24 },
    color: options.color ?? false,
    colorErr: options.colorErr ?? false,
    editor: !!options.editor,
    source: options.source,
    lineBuffered: options.lineBuffered,
  };
}
