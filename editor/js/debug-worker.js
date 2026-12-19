// Runs a program for the debugger: compiled to JavaScript with a hook before
// every statement. At a breakpoint or a step it sends the call stack and the
// variables, then waits on shared memory for the next command.

import { compileToJS, runJS } from '/src/jsrun.js';
import { show } from '/src/jsruntime.js';

// control[0]: the command (0 none, 1 continue, 2 step over, 3 step into, 4 step out)
// control[1]: input (0 none, 1 waiting, 2 a line is in `data`, 3 end of input); control[2]: its length
const NONE = 0;
const CONTINUE = 1;
const OVER = 2;
const INTO = 3;
const OUT = 4;

const post = (type, data = {}) => self.postMessage({ type, ...data });

self.onmessage = (e) => {
  if (e.data.type === 'start') start(e.data);
};

function start({ src, file, files, program, breakpoints, control, data, args, lines, stopAtStart }) {
  const r = compileToJS(src, { file, files, program, debug: true });
  if (!r.ok) {
    post('compile-error', { diagnostics: r.diagnostics.map((d) => ({ severity: d.severity, message: d.message, hint: d.hint || null, start: d.start, end: d.end })) });
    return;
  }
  const ctl = new Int32Array(control);
  const bytes = new Uint8Array(data);
  const bps = new Uint8Array(breakpoints);
  const stack = [];
  let mode = stopAtStart ? INTO : CONTINUE;
  let depth = 0;
  let lastLine = 0;

  let pending = '';
  let lastSend = performance.now();
  const send = () => {
    if (pending) post('out', { text: pending });
    pending = '';
    lastSend = performance.now();
  };

  /** waits for the IDE's next command */
  const pause = (line, reason, message) => {
    send();
    post('paused', { line, reason, message: message || null, stack: stack.map((f) => ({ name: f.name, line: f.line })).reverse(), frames: stack.map((f) => variables(f)).reverse() });
    Atomics.store(ctl, 0, NONE);
    while (Atomics.load(ctl, 0) === NONE) Atomics.wait(ctl, 0, NONE);
    const command = Atomics.load(ctl, 0);
    mode = command;
    depth = stack.length;
    post('resumed');
    lastSend = performance.now();
  };

  const hooks = {
    line(line) {
      lastLine = line;
      const top = stack[stack.length - 1];
      if (top) top.line = line;
      let stop = line < bps.length && bps[line] === 1;
      if (mode === INTO) stop = true;
      else if (mode === OVER && stack.length <= depth) stop = true;
      else if (mode === OUT && stack.length < depth) stop = true;
      if (stop) pause(line, bps[line] === 1 && mode === CONTINUE ? 'breakpoint' : 'step');
    },
    enter(name, vars) {
      stack.push({ name, vars, line: lastLine });
    },
    leave() {
      stack.pop();
    },
    lastLine: () => lastLine,
  };

  const io = {
    out(text) {
      pending += text;
      if (pending.length > 16384 || performance.now() - lastSend > 40) send();
    },
    err(text) {
      send();
      post('err', { text });
    },
    readLine() {
      send();
      Atomics.store(ctl, 1, 1);
      post('ask');
      while (Atomics.load(ctl, 1) === 1) Atomics.wait(ctl, 1, 1);
      const state = Atomics.load(ctl, 1);
      Atomics.store(ctl, 1, 0);
      lastSend = performance.now();
      if (state === 3) return null;
      return new TextDecoder().decode(bytes.slice(0, ctl[2]));
    },
    args: args || [],
    readFile(path) {
      return sync('POST', '/api/file/read', { path }).text;
    },
    writeFile(path, text, append) {
      const old = append ? (() => { try { return sync('POST', '/api/file/read', { path }).text; } catch { return ''; } })() : '';
      sync('POST', '/api/file/write', { path, text: old + text });
    },
    fileExists(path) {
      try {
        sync('POST', '/api/file/read', { path });
        return true;
      } catch {
        return false;
      }
    },
    shell() {
      throw new Error('shell() does not run in the debugger; use Run');
    },
    env: () => null,
    now: () => Date.now() / 1000,
    mono: () => performance.now() / 1000,
    sleep(seconds) {
      send();
      Atomics.wait(ctl, 3, 0, Math.min(seconds * 1000, 3600_000));
      lastSend = performance.now();
    },
    keyPressed: () => '',
    size: { width: 100, height: 40 },
    color: true,
    colorErr: false,
    editor: false,
    lineBuffered: true,
    source: { file, lines, files },
    onCrash(line, message) {
      pause(line, 'error', message);
    },
  };

  post('started');
  const started = performance.now();
  const code = runJS(r.js, io, hooks);
  send();
  post('done', { code, ms: performance.now() - started });
}

/** a synchronous request to the IDE's server (workers may block) */
let token = '';
self.addEventListener('message', (e) => {
  if (e.data.token) token = e.data.token;
});
function sync(method, path, body) {
  const x = new XMLHttpRequest();
  x.open(method, path, false);
  x.setRequestHeader('x-anvil-token', token);
  x.setRequestHeader('Content-Type', 'application/json');
  x.send(JSON.stringify(body));
  const data = JSON.parse(x.responseText || '{}');
  if (x.status !== 200) throw new Error(data.error || `request failed (${x.status})`);
  return data;
}

// ---- values as trees, for the Variables section ----

function typeName(d) {
  if (!d) return '';
  switch (d.k) {
    case 'text': return 'str';
    case 'list': return `[${typeName(d.of)}]`;
    case 'set': return `{${typeName(d.of)}}`;
    case 'map': return `{${typeName(d.key)}: ${typeName(d.val)}}`;
    case 'tuple': return `(${d.items.map(typeName).join(', ')})`;
    case 'opt': return `${typeName(d.of)}?`;
    case 'thing':
    case 'enum': return d.name;
    case 'fn': return 'function';
    default: return d.k;
  }
}

const LIMIT = 100;

function node(name, d, v, depth) {
  let text;
  try {
    text = d ? show(d, v, true) : String(v);
  } catch {
    text = '…';
  }
  if (text.length > 240) text = text.slice(0, 237) + '…';
  const out = { name, type: typeName(d), text };
  if (!d || v === null || v === undefined || depth <= 0) return out;
  const kids = [];
  let more = 0;
  switch (d.k) {
    case 'opt':
      return { ...node(name, d.of, v, depth), type: typeName(d) };
    case 'list':
      v.slice(0, LIMIT).forEach((x, i) => kids.push(node(`[${i}]`, d.of, x, depth - 1)));
      more = Math.max(0, v.length - LIMIT);
      break;
    case 'tuple':
      d.items.forEach((t, i) => kids.push(node(`.${i}`, t, v[i], depth - 1)));
      break;
    case 'map':
    case 'set': {
      let i = 0;
      for (const e of v.values()) {
        if (i++ >= LIMIT) {
          more++;
          continue;
        }
        if (d.k === 'map') kids.push(node(show(d.key, e.k, true), d.val, e.v, depth - 1));
        else kids.push(node(`[${i - 1}]`, d.of, e.k, depth - 1));
      }
      break;
    }
    case 'thing':
      for (const f of d.fields || []) kids.push(node(f.name, f.d, v[f.c], depth - 1));
      break;
    case 'enum': {
      const variant = d.variants[v.tag];
      for (const f of (variant && variant.fields) || []) kids.push(node(f.name, f.d, v[f.c], depth - 1));
      break;
    }
  }
  if (kids.length) out.children = kids;
  if (more) out.more = more;
  return out;
}

function variables(frame) {
  let vars = {};
  try {
    vars = frame.vars();
  } catch {
    // a variable not declared yet at this point
  }
  return Object.entries(vars).map(([name, [d, get]]) => {
    let v;
    try {
      v = get();
    } catch {
      return { name, type: typeName(d), text: '(not set yet)' };
    }
    return node(name, d, v, 4);
  });
}
