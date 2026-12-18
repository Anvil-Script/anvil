// The playground's worker: checks programs while they are typed and runs
// them, compiled to JavaScript, away from the page so a long loop cannot
// freeze it. The page ends a run by terminating the worker.

import { compileToJS, runJS } from './lib/src/jsrun.js';
import { compile, formatDiagnostic } from './lib/src/compiler.js';

const FILE = 'main.anvil';
const OUTPUT_LIMIT = 4_000_000;

class OutputLimit extends Error {}

const post = (type, data = {}) => self.postMessage({ type, ...data });
const plain = (d) => ({ severity: d.severity, message: d.message, hint: d.hint || null, start: d.start, end: d.end });

self.onmessage = (event) => {
  const m = event.data;
  if (m.type === 'check') {
    let diagnostics = [];
    try {
      diagnostics = compile(m.src, { file: FILE, emitC: false }).diagnostics.map(plain);
    } catch {}
    post('checked', { id: m.id, diagnostics });
  } else if (m.type === 'run') {
    run(m);
  }
};

/** the first line of an error report in bold */
const boldHeads = (text) => text.replace(/^((?:runtime error|error|warning):[^\n]*)$/gm, '\x1b[1m$1\x1b[22m');

// the shared memory a run waits on: [0] the input state, [1] the line's length, [2] for sleeping
const IDLE = 0;
const WAITING = 1;
const READY = 2;
const ENDED = 3;

function run({ src, input, width, height, control, data, test }) {
  const started = performance.now();
  const r = compileToJS(src, { file: FILE, test: !!test });
  const compiled = performance.now();
  if (!r.ok) {
    const errors = r.diagnostics.filter((d) => d.severity === 'error');
    const text = errors.map((d) => formatDiagnostic(d, src, FILE, false)).join('\n');
    post('err', { text: boldHeads(text.endsWith('\n') ? text : text + '\n') });
    post('done', { code: null, compileMs: compiled - started, diagnostics: r.diagnostics.map(plain) });
    return;
  }

  let pending = '';
  let lastSend = performance.now();
  let total = 0;
  let asked = false;
  let limited = false;
  const send = () => {
    if (pending) post('out', { text: pending });
    pending = '';
    lastSend = performance.now();
  };
  const lines = input.length ? input.replace(/\r\n?/g, '\n').split('\n') : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  let at = 0;
  const files = new Map();
  const ctl = control ? new Int32Array(control) : null;
  const bytes = data ? new Uint8Array(data) : null;
  let ended = false;

  const io = {
    out(text) {
      total += text.length;
      if (total > OUTPUT_LIMIT) {
        limited = true;
        throw new OutputLimit();
      }
      pending += text;
      // output arrives in batches, a few dozen times a second at most
      if (pending.length > 16384 || performance.now() - lastSend > 30) send();
    },
    err(text) {
      send();
      post('err', { text: boldHeads(text) });
    },
    readLine() {
      send();
      if (at < lines.length) {
        const line = lines[at++];
        // shown after the prompt, as a terminal shows what was typed
        post('echo', { text: line + '\n' });
        return line;
      }
      if (ctl && !ended) {
        // the page shows an input line and wakes this worker when one is typed
        Atomics.store(ctl, 0, WAITING);
        post('ask');
        while (Atomics.load(ctl, 0) === WAITING) Atomics.wait(ctl, 0, WAITING);
        const state = Atomics.load(ctl, 0);
        lastSend = performance.now();
        if (state === READY) {
          const line = new TextDecoder().decode(bytes.slice(0, ctl[1]));
          Atomics.store(ctl, 0, IDLE);
          return line;
        }
        ended = true;
        return null;
      }
      asked = true;
      return null;
    },
    args: [],
    readFile(path) {
      if (!files.has(path)) throw new Error('no such file (the playground keeps files only while the program runs)');
      return files.get(path);
    },
    writeFile(path, text, append) {
      files.set(path, (append && files.has(path) ? files.get(path) : '') + text);
    },
    fileExists: (path) => files.has(path),
    shell() {
      throw new Error('there is no shell in the playground');
    },
    env: () => null,
    now: () => Date.now() / 1000,
    mono: () => performance.now() / 1000,
    sleep(seconds) {
      send();
      const ms = Math.min(seconds * 1000, 60_000);
      if (ctl) Atomics.wait(ctl, 2, 0, ms);
      else {
        const end = performance.now() + ms;
        while (performance.now() < end) {}
      }
      // the next frame of an animation is sent whole, not cut after its clear_screen()
      lastSend = performance.now();
    },
    keyPressed: () => '',
    size: { width: width || 80, height: height || 24 },
    color: true,
    colorErr: false,
    editor: false,
    lineBuffered: true,
    source: { file: FILE, lines: src.split('\n') },
  };

  const ran = performance.now();
  const code = runJS(r.js, io, { stopped: (e) => e instanceof OutputLimit });
  send();
  post('done', { code, compileMs: compiled - started, runMs: performance.now() - ran, asked, limited, diagnostics: r.diagnostics.map(plain) });
}
