// The playground page: the editor, the run and stop controls, sharing by
// link, and the output. Programs are checked and run in worker.js.

import { CodeEditor } from './lib/editor/code-editor.js';
import { suggestions, identifiers } from './lib/editor/suggest.js';
import { parse } from './lib/src/parser.js';
import { print } from './lib/src/printer.js';
import { EXAMPLES, VERSION } from './lib/examples.js';
import { Term } from './term.js';

const $ = (id) => document.getElementById(id);
const STORE = 'anvil-playground';
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
// with shared memory a program can wait for a line typed into the output;
// without it, input comes only from the Input box
const interactive = self.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function';

for (const el of document.querySelectorAll('[data-version]')) el.textContent = VERSION;
if (isMac) $('run-key').textContent = '⌘ ↵';

// ---- the program: from a shared link, the last visit, or the first example ----

const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem(STORE) || 'null');
  } catch {
    return null;
  }
})();
let current = EXAMPLES[0];

const select = $('example');
for (const ex of EXAMPLES) {
  const opt = document.createElement('option');
  opt.value = ex.name;
  opt.textContent = ex.about ? `${ex.name}: ${ex.about}` : ex.name;
  select.append(opt);
}
const own = document.createElement('option');
own.value = '';
own.textContent = 'Your program';
own.hidden = true;
select.append(own);

// ---- undo, kept here because the editor replaces its text directly ----

const undoStack = [];
const redoStack = [];
let typingSince = 0;
function remember(text) {
  if (undoStack.length && undoStack[undoStack.length - 1] === text) return;
  undoStack.push(text);
  if (undoStack.length > 300) undoStack.shift();
  redoStack.length = 0;
}
function restore(from, to) {
  if (!from.length) return;
  to.push(editor.value);
  const text = from.pop();
  editor.setValue(text);
  changed(text);
}

// ---- the editor ----

let names = { text: null, map: new Map() };
const editor = new CodeEditor($('code-host'), {
  suggest: {
    enabled: () => true,
    provider: (before) => {
      if (names.text !== editor.value) names = { text: editor.value, map: identifiers(editor.value) };
      return suggestions(before, { names: names.map });
    },
  },
  onChange: (text) => {
    const now = Date.now();
    if (now - typingSince > 1000) remember(lastText);
    typingSince = now;
    changed(text);
  },
  onUndo: () => restore(undoStack, redoStack),
  onRedo: () => restore(redoStack, undoStack),
});

let lastText = '';
let saveTimer = 0;
let lastEdit = 0;
const hasTests = (text) => /^test\s+"/m.test(text);
function changed(text) {
  lastText = text;
  lastEdit = performance.now();
  $('run-tests').hidden = !hasTests(text);
  select.value = current && text === current.source ? current.name : '';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 400);
  scheduleCheck();
}

function save() {
  try {
    localStorage.setItem(STORE, JSON.stringify({ source: editor.value, input: $('stdin').value, example: current ? current.name : null }));
  } catch {}
}

function load(source, input, example) {
  current = example || null;
  if (lastText && lastText !== source) remember(lastText);
  editor.setValue(source);
  // a different program starts at its top, not where the cursor was in the last one
  editor.input.setSelectionRange(0, 0);
  editor.input.scrollTop = 0;
  editor.input.scrollLeft = 0;
  editor.syncScroll();
  $('stdin').value = input || '';
  lastText = source;
  $('run-tests').hidden = !hasTests(source);
  select.value = example && example.source === source ? example.name : '';
  $('reset').disabled = !example;
  scheduleCheck(0);
  save();
}

select.addEventListener('change', () => {
  const ex = EXAMPLES.find((e) => e.name === select.value);
  if (!ex) return;
  load(ex.source, ex.input, ex);
  history.replaceState(null, '', location.pathname);
  showEmpty();
  editor.focus();
});

$('reset').addEventListener('click', () => {
  if (!current) return;
  load(current.source, current.input, current);
  editor.focus();
});

$('format').addEventListener('click', format);
function format() {
  let tidy;
  try {
    tidy = print(parse(editor.value));
  } catch {
    toast('Fix the syntax errors first');
    return;
  }
  if (tidy === editor.value) return toast('Already formatted');
  remember(editor.value);
  editor.setValue(tidy);
  changed(tidy);
}

$('stdin').addEventListener('input', () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 400);
});

// ---- checking while typing ----

const checker = new Worker('worker.js', { type: 'module' });
let checkId = 0;
let checkTimer = 0;
function scheduleCheck(delay = 350) {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => checker.postMessage({ type: 'check', id: ++checkId, src: editor.value }), delay);
}
checker.onmessage = (e) => {
  const m = e.data;
  if (m.type !== 'checked' || m.id !== checkId) return;
  showDiagnostics(m.diagnostics);
};
checker.onerror = () => {
  $('check-status').textContent = 'checking is not available in this browser';
};

function showDiagnostics(list) {
  editor.setDiagnostics(list);
  const errors = list.filter((d) => d.severity === 'error');
  const warnings = list.filter((d) => d.severity === 'warning');
  const status = $('check-status');
  status.classList.toggle('bad', errors.length > 0);
  if (errors.length) {
    const first = errors[0];
    const line = editor.value.slice(0, first.start).split('\n').length;
    status.textContent = `line ${line}: ${first.message}`;
    status.title = errors.map((d) => d.message).join('\n');
  } else if (warnings.length) {
    status.textContent = `${warnings.length} warning${warnings.length === 1 ? '' : 's'}`;
    status.title = warnings.map((d) => d.message).join('\n');
  } else {
    status.textContent = '';
    status.title = '';
  }
}

// ---- running ----

const term = new Term($('out'));
const runButton = $('run');
let runner = null;
let runStart = 0;
let ticker = 0;

function showEmpty() {
  term.placeholder(`Press Run or ${isMac ? '⌘' : 'Ctrl'}+Enter to see what the program prints.`);
  $('run-status').textContent = '';
}

function note(text) {
  term.write(`${text}\n`, 'note');
}

function run(test = false) {
  stop(true);
  term.reset();
  const out = $('out');
  const cw = 7.8;
  const width = Math.max(20, Math.floor((out.clientWidth - 32) / cw));
  const height = Math.max(10, Math.floor((out.clientHeight - 24) / 20));
  runner = new Worker('worker.js', { type: 'module' });
  channel = interactive ? { control: new SharedArrayBuffer(16), data: new SharedArrayBuffer(1 << 16) } : null;
  typed.length = 0;
  runStart = performance.now();
  setRunning(true);
  const status = $('run-status');
  status.textContent = 'Compiling';
  ticker = setInterval(() => {
    status.textContent = `Running ${((performance.now() - runStart) / 1000).toFixed(1)} s`;
  }, 200);
  runner.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'out') term.write(m.text);
    else if (m.type === 'err') term.write(m.text, 'err');
    else if (m.type === 'echo') term.write(m.text, 'echo');
    else if (m.type === 'ask') ask();
    else if (m.type === 'done') finished(m);
  };
  runner.onerror = (e) => {
    e.preventDefault();
    note(`The playground could not start the program: ${e.message || 'the browser does not run module workers'}.`);
    finished({ code: null });
  };
  runner.postMessage({ type: 'run', src: editor.value, input: $('stdin').value, width, height, test, ...(channel || {}) });
}

// ---- typed input while a program runs ----

let channel = null;
const typed = []; // lines pasted ahead of the program asking for them
const askForm = $('ask');
const askLine = $('ask-line');

let waiting = false;

function ask() {
  if (!channel) return;
  if (typed.length) return answer(typed.shift());
  waiting = true;
  askForm.hidden = false;
  askForm.classList.remove('idle', 'waiting');
  void askForm.offsetWidth;
  askForm.classList.add('waiting');
  // take the focus unless the code was edited while the program ran
  if (lastEdit < runStart) askLine.focus({ preventScroll: true });
  $('run-status').textContent = 'Waiting for input';
}

function answer(line) {
  if (!channel) return;
  term.write(line + '\n', 'echo');
  const ctl = new Int32Array(channel.control);
  let bytes = new TextEncoder().encode(line);
  if (bytes.length > channel.data.byteLength) bytes = bytes.slice(0, channel.data.byteLength);
  new Uint8Array(channel.data).set(bytes);
  ctl[1] = bytes.length;
  Atomics.store(ctl, 0, 2);
  Atomics.notify(ctl, 0);
  // the line stays open, so the next answer can be typed before it is asked for
  waiting = false;
  askForm.classList.add('idle');
  $('run-status').textContent = `Running ${((performance.now() - runStart) / 1000).toFixed(1)} s`;
}

function endInput() {
  if (!channel) return;
  typed.length = 0;
  const ctl = new Int32Array(channel.control);
  Atomics.store(ctl, 0, 3);
  Atomics.notify(ctl, 0);
  waiting = false;
  askForm.classList.add('idle');
}

function hideAsk() {
  const hadFocus = document.activeElement === askLine;
  waiting = false;
  askForm.hidden = true;
  askLine.value = '';
  if (hadFocus) editor.focus();
}

function send(lines) {
  if (!channel) return;
  typed.push(...lines);
  if (waiting && typed.length) answer(typed.shift());
}
askForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const line = askLine.value;
  askLine.value = '';
  send([line]);
});
// a pasted block works as in a terminal: each full line is sent, the rest stays to be finished
askLine.addEventListener('paste', (e) => {
  const text = e.clipboardData && e.clipboardData.getData('text');
  if (!text || !/[\r\n]/.test(text)) return;
  e.preventDefault();
  const { selectionStart: a, selectionEnd: b, value } = askLine;
  const lines = (value.slice(0, a) + text + value.slice(b)).replace(/\r\n?/g, '\n').split('\n');
  askLine.value = lines.pop();
  send(lines);
});
askLine.addEventListener('keydown', (e) => {
  if (e.ctrlKey && (e.key === 'd' || e.key === 'D')) {
    e.preventDefault();
    endInput();
  }
});
$('ask-end').addEventListener('click', endInput);

function finished(m) {
  clearInterval(ticker);
  hideAsk();
  channel = null;
  term.flush();
  runner && runner.terminate();
  runner = null;
  setRunning(false);
  const status = $('run-status');
  const ms = (m.compileMs || 0) + (m.runMs || 0);
  if (m.diagnostics) showDiagnostics(m.diagnostics);
  if (m.code === null || m.code === undefined) {
    status.textContent = m.compileMs !== undefined ? 'Did not compile' : '';
    return;
  }
  if (m.limited) note('Stopped: the program printed more than 4 MB.');
  if (m.asked) note(interactive ? 'The input ended.' : 'The program asked for more input than the Input box has. Type lines there and run it again.');
  const time = ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(2)} s`;
  term.flush();
  status.textContent = m.code === 0 ? `Finished in ${time}` : m.code === 1 ? `Stopped with an error after ${time}` : `Exited with code ${m.code} after ${time}`;
}

function stop(quiet) {
  if (!runner) return;
  runner.terminate();
  runner = null;
  channel = null;
  clearInterval(ticker);
  hideAsk();
  setRunning(false);
  if (!quiet) {
    $('run-status').textContent = `Stopped after ${((performance.now() - runStart) / 1000).toFixed(1)} s`;
    note('Stopped.');
  }
}

function setRunning(on) {
  runButton.classList.toggle('running', on);
  $('run-label').textContent = on ? 'Stop' : 'Run';
  runButton.setAttribute('aria-label', on ? 'Stop the program' : 'Run the program');
}

runButton.addEventListener('click', () => (runner ? stop() : run()));
$('run-tests').addEventListener('click', () => run(true));
$('clear').addEventListener('click', showEmpty);
$('copy-out').addEventListener('click', async () => {
  const text = term.text;
  if (!text) return toast('Nothing to copy');
  try {
    await navigator.clipboard.writeText(text);
    toast('Output copied');
  } catch {
    toast('The browser did not allow copying');
  }
});

document.addEventListener('keydown', (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mod && e.key === 'Enter') {
    e.preventDefault();
    run();
  } else if (e.key === 'Escape' && runner) {
    stop();
  } else if (e.shiftKey && e.altKey && (e.key === 'F' || e.key === 'f' || e.code === 'KeyF')) {
    e.preventDefault();
    format();
  } else if (mod && (e.key === 's' || e.key === 'S')) {
    // nothing to save to: the program is kept in this browser already
    e.preventDefault();
    save();
    toast('Kept in this browser. Use Share for a link.');
  }
});

// ---- sharing: the program goes in the link, compressed ----

const b64 = {
  encode(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  decode(text) {
    const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return bytes;
  },
};

async function pipe(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

async function packCode(text) {
  const bytes = new TextEncoder().encode(text);
  if (typeof CompressionStream === 'function') {
    try {
      return 'z' + b64.encode(await pipe(bytes, new CompressionStream('deflate-raw')));
    } catch {}
  }
  return 'r' + b64.encode(bytes);
}

async function unpackCode(data) {
  const kind = data[0];
  const bytes = b64.decode(data.slice(1));
  if (kind === 'z') return new TextDecoder().decode(await pipe(bytes, new DecompressionStream('deflate-raw')));
  if (kind === 'r') return new TextDecoder().decode(bytes);
  throw new Error('unknown link format');
}

$('share').addEventListener('click', async () => {
  const params = new URLSearchParams();
  params.set('code', await packCode(editor.value));
  if ($('stdin').value) params.set('input', await packCode($('stdin').value));
  const url = `${location.origin}${location.pathname}#${params}`;
  history.replaceState(null, '', url);
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied');
  } catch {
    toast('Link is in the address bar');
  }
});

// ---- a small notice at the bottom ----

let toastTimer = 0;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

// ---- the prepared input box: needed only when typing into the output is not possible ----

const inputBox = $('input-box');
const toggleInput = $('toggle-input');
function showInputBox(show) {
  inputBox.hidden = !show;
  toggleInput.setAttribute('aria-expanded', String(show));
  toggleInput.textContent = show ? 'Hide input' : 'Prepared input';
}
if (interactive) {
  toggleInput.hidden = false;
  $('input-hint').textContent = 'read before the program asks; then it asks below the output';
  toggleInput.addEventListener('click', () => {
    showInputBox(inputBox.hidden);
    if (!inputBox.hidden) $('stdin').focus();
  });
}

// ---- start ----

async function start() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.has('code')) {
    try {
      const source = await unpackCode(hash.get('code'));
      const input = hash.has('input') ? await unpackCode(hash.get('input')) : '';
      load(source, input, EXAMPLES.find((e) => e.source === source) || null);
      showEmpty();
      return;
    } catch {
      toast('This link does not hold a program');
    }
  }
  const named = EXAMPLES.find((e) => e.name === hash.get('example'));
  if (named) load(named.source, named.input, named);
  else if (saved && typeof saved.source === 'string') load(saved.source, saved.input, EXAMPLES.find((e) => e.name === saved.example && e.source === saved.source) || EXAMPLES.find((e) => e.name === saved.example) || null);
  else load(current.source, current.input, current);
  showEmpty();
}

await start();
if (interactive) showInputBox($('stdin').value.length > 0);
editor.focus();
