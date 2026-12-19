// `anvil edit`: serves the editor on 127.0.0.1 and runs programs for it.
//
// Safety: the server only listens on the loopback address, rejects requests
// whose Host isn't this server (DNS rebinding), and every API call must carry a
// random per-session token that only the editor page knows.

import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, mkdirSync, createReadStream } from 'node:fs';
import { join, resolve, dirname, basename, extname, sep } from 'node:path';
import { homedir } from 'node:os';
import { compile, VERSION } from './compiler.js';
import { buildC, compilerInfo, ROOT } from './build.js';
import { loadProgram, readSource } from './modules.js';
import { appDir, openUrl } from './platform.js';
import { Workspace, findRoot } from './workspace.js';
import { findProject, installedPackages } from './project.js';

const EDITOR_DIR = join(ROOT, 'editor');

// agents need the Anthropic SDK; the rest of the editor works without it
let agentModule = null;
async function agentApi() {
  if (!agentModule) {
    try {
      agentModule = await import('./agent.js');
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
      throw Object.assign(new Error(`Agents need the Anthropic SDK. Run \`npm install\` in ${ROOT}, then restart the editor.`), { status: 503 });
    }
  }
  return agentModule;
}
const SRC_DIR = join(ROOT, 'src');
const EXAMPLES_DIR = join(ROOT, 'examples');
const BROWSER_SRC = new Set(['lexer.js', 'parser.js', 'printer.js', 'types.js', 'checker.js', 'codegen.js', 'compiler.js', 'compose.js', 'symbols.js', 'jsgen.js', 'jsruntime.js', 'jsrun.js']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};
const OUTPUT_LIMIT = 8 * 1024 * 1024;

const configDir = () => appDir('config');

function readRecent() {
  try {
    return JSON.parse(readFileSync(join(configDir(), 'recent.json'), 'utf8')).filter((p) => typeof p === 'string' && existsSync(p));
  } catch {
    return [];
  }
}

function remember(path) {
  const list = [path, ...readRecent().filter((p) => p !== path)].slice(0, 12);
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'recent.json'), JSON.stringify(list, null, 2));
  } catch {
    // the recent-files list is optional; ignore write errors
  }
}

function examples() {
  if (!existsSync(EXAMPLES_DIR)) return [];
  return readdirSync(EXAMPLES_DIR)
    .filter((f) => f.endsWith('.anvil'))
    .sort()
    .map((f) => {
      const src = readFileSync(join(EXAMPLES_DIR, f), 'utf8');
      // the first comment reads "-- name.anvil: what it shows"
      const first = (src.split('\n').find((l) => l.startsWith('--')) || '').replace(/^--\s*/, '');
      const about = first.includes(':') ? first.slice(first.indexOf(':') + 1).trim() : '';
      return { name: f.replace(/\.anvil$/, ''), title: f, about, lines: src.split('\n').length };
    });
}

function anvilPath(p, base) {
  if (typeof p !== 'string' || !p.trim()) throw Object.assign(new Error('no file name given'), { status: 400 });
  let full = resolve(base || process.cwd(), p.trim().replace(/^~(?=$|[\\/])/, homedir()));
  if (extname(full) === '') full += '.anvil';
  if (extname(full) !== '.anvil') throw Object.assign(new Error('only .anvil files can be opened'), { status: 400 });
  return full;
}

function plainDiagnostics(list) {
  return list.map((d) => ({ severity: d.severity, message: d.message, hint: d.hint, start: d.start, end: d.end, file: d.file || null }));
}

export async function startEditor({ file = null, folder = null, open = true, port = 7878 } = {}) {
  const token = randomBytes(24).toString('hex');
  const runs = new Map();
  // ANVIL_EXIT_WHEN_CLOSED (set by the desktop launchers): stop when the last window closes
  const exitWhenClosed = !!process.env.ANVIL_EXIT_WHEN_CLOSED;
  let windows = 0;
  let seenWindow = false;
  let stopServer = () => process.exit(0);
  let updateCache = null; // the last check for a new release
  let current = file ? anvilPath(file) : null;
  let listenPort = port;

  if (current && !existsSync(current)) {
    // `anvil edit new.anvil` makes the file
    writeFileSync(current, '-- ' + basename(current) + '\n\nprint("Hello from Anvil!")\n');
  }
  if (current) remember(current);
  // the project folder the file tree, search and git work in
  const workspace = new Workspace(folder ? resolve(folder) : findRoot(current));
  const watchers = new Set();
  let stopWatching = null;
  const watchWorkspace = () => {
    if (stopWatching) stopWatching();
    stopWatching = workspace.watch((paths) => {
      for (const fn of watchers) fn(paths);
    });
  };

  const send = (res, status, body, type = 'application/json; charset=utf-8') => {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    // cross-origin isolated: the debugger pauses a program with shared memory
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' });
    res.end(data);
  };

  const readBody = (req) =>
    new Promise((ok, fail) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 5 * 1024 * 1024) {
          fail(Object.assign(new Error('Request too large'), { status: 413 }));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        try {
          ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
        } catch {
          fail(Object.assign(new Error('Bad JSON'), { status: 400 }));
        }
      });
      req.on('error', fail);
    });

  const serveFile = (res, base, rel) => {
    const full = resolve(base, '.' + sep + rel);
    if (!full.startsWith(base + sep) || !existsSync(full) || !statSync(full).isFile()) return send(res, 404, 'Not found', 'text/plain');
    send(res, 200, readFileSync(full), MIME[extname(full)] || 'application/octet-stream');
  };

  const page = () => {
    const html = readFileSync(join(EDITOR_DIR, 'index.html'), 'utf8');
    const info = compilerInfo();
    const config = {
      token,
      version: VERSION,
      file: current,
      cwd: process.cwd(),
      home: homedir(),
      compiler: info.cc ? `${info.cc} ${(info.version.match(/\d+\.\d+(\.\d+)?/) || [''])[0]}`.trim() : null,
      gc: info.gc,
      exitWhenClosed: exitWhenClosed,
    };
    const script = `<script>window.ANVIL_CONFIG = ${JSON.stringify(config).replace(/</g, '\\u003c')};</script>`;
    return html.replace('<!--ANVIL_CONFIG-->', script);
  };

  /** the packages a file can `use`: those of the project around it */
  const packagesFor = (file) => {
    try {
      const project = findProject(file ? dirname(file) : workspace.root);
      return project ? { project, packages: installedPackages(project) } : { project: null, packages: null };
    } catch (error) {
      return { project: null, packages: null, error: error.message };
    }
  };

  // terminal panel shells, by id
  const terminals = new Map();
  const VENDOR = {
    'xterm.mjs': ['@xterm/xterm', 'lib', 'xterm.mjs'],
    'xterm.css': ['@xterm/xterm', 'css', 'xterm.css'],
    'addon-fit.mjs': ['@xterm/addon-fit', 'lib', 'addon-fit.mjs'],
  };

  const startRun = async (body) => {
    const source = String(body.source ?? '');
    const path = body.path ? anvilPath(body.path) : null;
    const name = path ? basename(path) : 'untitled.anvil';
    const loaded = loadProgram(path || join(workspace.root, name), source, { packages: packagesFor(path).packages });
    if (loaded.error) return { ok: false, diagnostics: plainDiagnostics([loaded.error]) };
    const result = compile(loaded.src, { file: name, files: loaded.files, program: loaded.program });
    const diagnostics = loaded.mapDiagnostics ? loaded.mapDiagnostics(result.diagnostics) : result.diagnostics;
    if (!result.ok) return { ok: false, diagnostics: plainDiagnostics(diagnostics) };
    const t0 = Date.now();
    let built;
    try {
      // run options: a release build drops overflow checks, unchecked drops every check
      const mode = body.mode === 'release' || body.mode === 'unchecked' ? body.mode : 'normal';
      built = buildC(result.c, { cdeps: result.ir.cdeps, fast: mode !== 'normal', unchecked: mode === 'unchecked' });
    } catch (error) {
      return { ok: false, error: error.message };
    }
    const id = randomBytes(8).toString('hex');
    const args = Array.isArray(body.args) ? body.args.map(String) : [];
    let input = null;
    if (body.input) {
      input = workspace.path(body.input, { inside: false });
      if (!existsSync(input) || !statSync(input).isFile()) return { ok: false, error: `the input file does not exist: ${input}` };
    }
    const child = spawn(built.path, args, {
      cwd: path ? dirname(path) : process.cwd(),
      env: { ...process.env, ANVIL_EDITOR: '1', TERM: 'xterm-256color', COLUMNS: '100', LINES: '40', NO_COLOR: '', ...(body.stats ? { ANVIL_STATS: '1' } : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const run = { id, child, events: [], listeners: new Set(), done: false, started: Date.now(), bytes: 0 };
    runs.set(id, run);
    const emit = (event) => {
      run.events.push(event);
      for (const fn of run.listeners) fn(event);
    };
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    const limit = (n) => {
      run.bytes += n;
      if (run.bytes > OUTPUT_LIMIT && !run.limited) {
        run.limited = true;
        emit({ type: 'note', text: 'output limit reached (8 MB); the program was stopped' });
        child.kill('SIGKILL');
      }
      return !run.limited;
    };
    child.stdout.on('data', (chunk) => {
      if (limit(chunk.length)) emit({ type: 'out', data: outDecoder.write(chunk) });
    });
    let errBuffer = '';
    child.stderr.on('data', (chunk) => {
      if (!limit(chunk.length)) return;
      errBuffer += errDecoder.write(chunk);
      // markers from the runtime: \x1b]anvil;ask\x07 and \x1b]anvil;crash;LINE\x07
      let match;
      const marker = /\x1b\]anvil;(ask|crash;(\d+)|stats;(\d+);(\d+);([\d.]+))\x07/;
      while ((match = marker.exec(errBuffer))) {
        if (match.index > 0) emit({ type: 'err', data: errBuffer.slice(0, match.index) });
        if (match[1] === 'ask') emit({ type: 'ask' });
        else if (match[1].startsWith('stats')) emit({ type: 'stats', peak: Number(match[3]), heap: Number(match[4]), cpu: Number(match[5]) });
        else emit({ type: 'crash', line: Number(match[2]) });
        errBuffer = errBuffer.slice(match.index + match[0].length);
      }
      // keep a partial marker for the next chunk
      const partial = errBuffer.lastIndexOf('\x1b]');
      const flushTo = partial >= 0 && !errBuffer.includes('\x07', partial) ? partial : errBuffer.length;
      if (flushTo > 0) {
        emit({ type: 'err', data: errBuffer.slice(0, flushTo) });
        errBuffer = errBuffer.slice(flushTo);
      }
    });
    child.on('error', (error) => emit({ type: 'note', text: `could not start the program: ${error.message}` }));
    child.on('close', (code, signal) => {
      if (errBuffer) emit({ type: 'err', data: errBuffer });
      run.done = true;
      emit({ type: 'exit', code, signal, ms: Date.now() - run.started });
      setTimeout(() => runs.delete(id), 60_000);
    });
    child.stdin.on('error', () => {});
    // input from a file instead of typed lines
    if (input) createReadStream(input).on('error', () => child.stdin.end()).pipe(child.stdin);
    return { ok: true, id, build: { cached: built.cached, ms: Date.now() - t0 }, typed: !input };
  };

  const api = async (req, res, url) => {
    // EventSource cannot send headers, so /api/alive, /api/watch and terminal events pass the token in the URL
    const given = Buffer.from(String(req.headers['x-anvil-token'] || url.searchParams.get('token') || ''));
    const expected = Buffer.from(token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 403, { error: 'Missing or wrong token' });
    const route = `${req.method} ${url.pathname}`;
    const termMatch = url.pathname.match(/^\/api\/term\/([0-9a-f]{16})\/(events|input|resize|kill)$/);
    if (termMatch) {
      const term = terminals.get(termMatch[1]);
      if (!term) return send(res, 404, { error: 'no such terminal' });
      if (termMatch[2] === 'events' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
        const write = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
        // a page that reconnects sees what was already written
        if (term.backlog) write({ type: 'data', data: term.backlog });
        if (term.done) {
          write({ type: 'exit', code: term.code });
          return res.end();
        }
        term.listeners.add(write);
        clearTimeout(term.idle);
        req.on('close', () => {
          term.listeners.delete(write);
          // a shell no window shows any more ends after a while
          if (!term.listeners.size) term.idle = setTimeout(() => !term.listeners.size && term.kill(), 30_000);
        });
        return;
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
      const body = await readBody(req);
      if (termMatch[2] === 'input') term.write(body.data ?? '');
      else if (termMatch[2] === 'resize') term.resize(Number(body.cols), Number(body.rows));
      else {
        term.kill();
        setTimeout(() => terminals.delete(term.id), 3000);
      }
      return send(res, 200, { ok: true });
    }
    const runMatch = url.pathname.match(/^\/api\/run\/([0-9a-f]{16})\/(events|input|stop)$/);
    if (runMatch) {
      const run = runs.get(runMatch[1]);
      if (!run) return send(res, 404, { error: 'no such run' });
      if (runMatch[2] === 'events' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        const write = (event) => {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
          if (event.type === 'exit') res.end();
        };
        for (const event of run.events) write(event);
        if (run.done) return;
        run.listeners.add(write);
        req.on('close', () => {
          run.listeners.delete(write);
          if (!run.done) run.child.kill('SIGKILL'); // the page went away
        });
        return;
      }
      if (runMatch[2] === 'input' && req.method === 'POST') {
        const body = await readBody(req);
        if (!run.done && run.child.stdin.writable) run.child.stdin.write(String(body.text ?? ''));
        return send(res, 200, { ok: true });
      }
      if (runMatch[2] === 'stop' && req.method === 'POST') {
        if (!run.done) {
          run.child.kill('SIGTERM');
          setTimeout(() => !run.done && run.child.kill('SIGKILL'), 800);
        }
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: 'Method not allowed' });
    }
    switch (route) {
      case 'GET /api/alive': {
        // open while a window shows this editor; see exitWhenClosed
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
        res.write(': open\n\n');
        windows++;
        seenWindow = true;
        const ping = setInterval(() => res.write(': ping\n\n'), 15000);
        req.on('close', () => {
          clearInterval(ping);
          windows--;
          if (exitWhenClosed && windows === 0) setTimeout(() => windows === 0 && stopServer(), 5000);
        });
        return;
      }
      case 'GET /api/state': {
        const source = current && existsSync(current) ? readSource(current) : null;
        return send(res, 200, { file: current, source, recent: readRecent(), examples: examples(), workspace: workspace.info() });
      }
      case 'GET /api/workspace':
        return send(res, 200, workspace.info());
      case 'GET /api/packages': {
        const file = url.searchParams.get('file');
        const { project, packages, error } = packagesFor(file ? workspace.path(file, { inside: false }) : null);
        return send(res, 200, {
          packages: packages ? Object.fromEntries(packages) : {},
          project: project ? { root: project.root, name: project.manifest.package?.name || basename(project.root), entry: project.entry } : null,
          error: error || null,
        });
      }
      case 'POST /api/workspace': {
        const body = await readBody(req);
        workspace.setRoot(body.dir);
        if (watchers.size) watchWorkspace();
        return send(res, 200, workspace.info());
      }
      case 'GET /api/list':
        return send(res, 200, await workspace.list(url.searchParams.get('dir') || ''));
      case 'GET /api/files':
        return send(res, 200, await workspace.files());
      case 'GET /api/watch': {
        // file changes in the project folder, as server-sent events
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
        res.write(': open\n\n');
        const fn = (paths) => res.write(`data: ${JSON.stringify({ paths })}\n\n`);
        watchers.add(fn);
        if (watchers.size === 1) watchWorkspace();
        const ping = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => {
          clearInterval(ping);
          watchers.delete(fn);
          if (!watchers.size && stopWatching) {
            stopWatching();
            stopWatching = null;
          }
        });
        return;
      }
      case 'POST /api/file/read': {
        const body = await readBody(req);
        const r = workspace.read(body.path);
        if (r.path.endsWith('.anvil')) {
          current = r.path;
          remember(r.path);
        }
        return send(res, 200, r);
      }
      case 'POST /api/file/write': {
        const body = await readBody(req);
        const r = workspace.write(body.path, body.text, { mustBeNew: !!body.mustBeNew });
        if (r.path.endsWith('.anvil')) {
          current = r.path;
          remember(r.path);
        }
        return send(res, 200, r);
      }
      case 'POST /api/fs/create': {
        const body = await readBody(req);
        return send(res, 200, workspace.create(body.path, !!body.dir));
      }
      case 'POST /api/fs/rename': {
        const body = await readBody(req);
        return send(res, 200, workspace.rename(body.from, body.to));
      }
      case 'POST /api/fs/delete': {
        const body = await readBody(req);
        return send(res, 200, workspace.remove(body.path));
      }
      case 'POST /api/search':
        return send(res, 200, await workspace.search(await readBody(req)));
      case 'POST /api/replace':
        return send(res, 200, workspace.replace(await readBody(req)));
      case 'GET /api/git/status':
        return send(res, 200, await workspace.gitStatus());
      case 'POST /api/git/diff': {
        const body = await readBody(req);
        return send(res, 200, await workspace.gitDiff(body.path, !!body.staged));
      }
      case 'POST /api/git/base': {
        const body = await readBody(req);
        return send(res, 200, await workspace.gitBase(body.path));
      }
      case 'POST /api/git/stage':
        return send(res, 200, await workspace.stage((await readBody(req)).paths || []));
      case 'POST /api/git/unstage':
        return send(res, 200, await workspace.unstage((await readBody(req)).paths || []));
      case 'POST /api/git/discard':
        return send(res, 200, await workspace.discard((await readBody(req)).paths || []));
      case 'POST /api/git/commit': {
        const body = await readBody(req);
        return send(res, 200, await workspace.commit(body.message, { amend: !!body.amend, all: !!body.all }));
      }
      case 'GET /api/git/branches':
        return send(res, 200, await workspace.branches());
      case 'POST /api/git/switch': {
        const body = await readBody(req);
        return send(res, 200, await workspace.switchBranch(body.name, !!body.create));
      }
      case 'GET /api/git/log':
        return send(res, 200, await workspace.log(url.searchParams.get('limit')));
      case 'POST /api/git/sync':
        return send(res, 200, await workspace.sync((await readBody(req)).op));
      case 'POST /api/git/init':
        return send(res, 200, await workspace.init());
      case 'POST /api/reveal': {
        // shows a file's folder in the system file manager
        const body = await readBody(req);
        const full = workspace.path(body.path, { inside: false });
        const ok = openUrl(existsSync(full) && statSync(full).isDirectory() ? full : dirname(full));
        return send(res, 200, { ok });
      }
      case 'POST /api/open': {
        const body = await readBody(req);
        const path = anvilPath(body.path, body.base);
        if (!existsSync(path)) return send(res, 404, { error: `no such file: ${path}` });
        current = path;
        remember(path);
        return send(res, 200, { path, source: readSource(path) });
      }
      case 'POST /api/save': {
        const body = await readBody(req);
        const path = anvilPath(body.path, body.base);
        if (body.mustBeNew && existsSync(path)) return send(res, 409, { error: `${basename(path)} already exists` });
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, String(body.source ?? ''));
        current = path;
        remember(path);
        return send(res, 200, { path });
      }
      case 'GET /api/example': {
        const name = url.searchParams.get('name') || '';
        const full = join(EXAMPLES_DIR, basename(name) + '.anvil');
        if (!existsSync(full)) return send(res, 404, { error: 'no such example' });
        return send(res, 200, { name, source: readSource(full) });
      }
      case 'GET /api/browse': {
        const dir = resolve(url.searchParams.get('dir') || (current ? dirname(current) : process.cwd()));
        if (!existsSync(dir) || !statSync(dir).isDirectory()) return send(res, 404, { error: 'no such folder' });
        const entries = readdirSync(dir, { withFileTypes: true })
          .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.name.endsWith('.anvil')))
          .map((e) => ({ name: e.name, dir: e.isDirectory() }))
          .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
        return send(res, 200, { dir, parent: dirname(dir) !== dir ? dirname(dir) : null, entries });
      }
      case 'POST /api/run':
        return send(res, 200, await startRun(await readBody(req)));
      case 'POST /api/term': {
        const { Terminal } = await import('./terminal.js');
        const body = await readBody(req);
        const term = new Terminal({ cwd: workspace.root, cols: Number(body.cols) || 80, rows: Number(body.rows) || 24 });
        terminals.set(term.id, term);
        term.child.on('close', () => setTimeout(() => terminals.delete(term.id), 60_000));
        return send(res, 200, { id: term.id, pty: term.pty, shell: term.shell, note: term.note || null });
      }
      case 'POST /api/test': {
        const { runTests } = await import('./testrun.js');
        const body = await readBody(req);
        const file = workspace.path(body.path, { inside: false });
        const source = typeof body.source === 'string' ? body.source : readSource(file);
        return send(res, 200, await runTests({ file, source, packages: packagesFor(file).packages, only: body.only || null }));
      }
      case 'GET /api/update': {
        const { checkForUpdate } = await import('./updater.js');
        const fresh = url.searchParams.get('fresh') === '1';
        if (fresh || !updateCache || Date.now() - updateCache.at > 3600_000) {
          try {
            updateCache = { at: Date.now(), info: await checkForUpdate() };
          } catch (error) {
            return send(res, 200, { error: `Could not check for updates: ${error.message}` });
          }
        }
        const { assets, ...info } = updateCache.info;
        return send(res, 200, info);
      }
      case 'POST /api/update/install': {
        const { upgrade } = await import('./updater.js');
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
        const out = (event) => !res.writableEnded && res.write(JSON.stringify(event) + '\n');
        try {
          const result = await upgrade({ onProgress: out });
          updateCache = null;
          out({ step: 'finished', ...result });
        } catch (error) {
          out({ step: 'error', message: error.message, code: error.code || null });
        }
        return res.end();
      }
      case 'GET /api/agents': {
        const { loadAgents, MODEL_NAME } = await agentApi();
        return send(res, 200, { agents: loadAgents(), model: MODEL_NAME });
      }
      case 'POST /api/agents': {
        const { saveAgents } = await agentApi();
        const body = await readBody(req);
        return send(res, 200, { agents: saveAgents(body.agents) });
      }
      case 'POST /api/agent/reset': {
        const { resetConversation } = await agentApi();
        const body = await readBody(req);
        resetConversation(String(body.agent || ''));
        return send(res, 200, { ok: true });
      }
      case 'POST /api/agent/chat': {
        const { chat, loadAgents } = await agentApi();
        const body = await readBody(req);
        const agent = loadAgents().find((a) => a.id === body.agent);
        if (!agent) return send(res, 404, { error: 'no such agent' });
        const text = String(body.text || '').trim();
        if (!text) return send(res, 400, { error: 'empty message' });
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        const stop = new AbortController();
        res.on('close', () => stop.abort()); // the page stopped reading
        await chat({
          agent,
          text,
          source: String(body.source ?? ''),
          path: body.path ? anvilPath(body.path) : null,
          signal: stop.signal,
          emit: (event) => {
            if (!res.writableEnded) res.write(JSON.stringify(event) + '\n');
          },
        });
        return res.end();
      }
    }
    send(res, 404, { error: 'Unknown API call' });
  };

  const server = http.createServer(async (req, res) => {
    try {
      const host = String(req.headers.host || '');
      if (host !== `127.0.0.1:${listenPort}` && host !== `localhost:${listenPort}`) return send(res, 403, 'Forbidden', 'text/plain');
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET') return send(res, 405, 'Method not allowed', 'text/plain');
      if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, page(), MIME['.html']);
      if (url.pathname === '/favicon.ico') return serveFile(res, EDITOR_DIR, 'assets/favicon-64.png');
      if (url.pathname.startsWith('/editor/')) return serveFile(res, EDITOR_DIR, decodeURIComponent(url.pathname.slice('/editor/'.length)));
      if (url.pathname.startsWith('/vendor/xterm/')) {
        const v = VENDOR[url.pathname.slice('/vendor/xterm/'.length)];
        if (!v) return send(res, 404, 'Not found', 'text/plain');
        return serveFile(res, join(ROOT, 'node_modules', v[0], v[1]), v[2]);
      }
      if (url.pathname.startsWith('/src/')) {
        const name = url.pathname.slice('/src/'.length);
        if (!BROWSER_SRC.has(name)) return send(res, 404, 'Not found', 'text/plain');
        return serveFile(res, SRC_DIR, name);
      }
      send(res, 404, 'Not found', 'text/plain');
    } catch (error) {
      if (!res.headersSent) send(res, error.status || 500, { error: error.message });
    }
  });

  await new Promise((ok, fail) => {
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE' && listenPort !== 0) {
        listenPort = 0;
        server.listen(0, '127.0.0.1', ok);
      } else fail(error);
    });
    server.listen(listenPort, '127.0.0.1', ok);
  });
  listenPort = server.address().port;
  const url = `http://127.0.0.1:${listenPort}/`;
  const bold = (s) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);
  console.log(`${bold('Anvil IDE')} is running at ${url}`);
  console.log(current ? `Editing ${current}` : 'No file open; use Open or pick an example.');
  console.log('Press Ctrl+C to stop.');
  if (open) {
    if (!openUrl(url)) console.log(`Open ${url} in your browser.`);
  }
  const stop = () => {
    for (const run of runs.values()) if (!run.done) run.child.kill('SIGKILL');
    for (const term of terminals.values()) term.kill();
    if (stopWatching) stopWatching();
    server.close();
    process.exit(0);
  };
  stopServer = stop;
  // a window that never connects (a browser that failed to open) should not leave the server running
  if (exitWhenClosed) setTimeout(() => !seenWindow && stop(), 120_000).unref();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return { server, url, token, port: listenPort };
}
