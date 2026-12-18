// The folder Anvil IDE works in: listing it, file operations, search and
// replace, and git. File changes are kept inside the folder; git runs with
// prompts turned off so a push or pull can never wait for a password.

import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync, renameSync, rmSync, watch } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { execFile, spawnSync } from 'node:child_process';
import { join, resolve, dirname, relative, sep, isAbsolute, basename } from 'node:path';
import { homedir } from 'node:os';

/** folders that are never listed or searched */
export const SKIP_DIRS = new Set(['.git', 'node_modules', '.anvil', 'target', '__pycache__', '.cache', '.venv']);
const TEXT_LIMIT = 4 * 1024 * 1024;
const MAX_FILES = 20000;
const MAX_MATCHES = 5000;

const fail = (status, message) => Object.assign(new Error(message), { status });
const slash = (p) => p.split(sep).join('/');

/** the project folder for a file: the nearest folder above it with anvil.toml, else its own folder */
export function findRoot(file) {
  if (!file) return process.cwd();
  let dir = dirname(file);
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, 'anvil.toml'))) return d;
    if (dirname(d) === d) break;
  }
  return dir;
}

/** whether bytes look like text: no NUL bytes in the first 8 KB */
const isText = (buf) => !buf.subarray(0, 8192).includes(0);

let trashTool;
/** how deleting works here: into the desktop's trash when `gio` is available */
function canTrash() {
  if (trashTool === undefined) {
    trashTool = process.platform === 'linux' && spawnSync('gio', ['help'], { stdio: 'ignore' }).status === 0;
  }
  return trashTool;
}

export class Workspace {
  constructor(root) {
    this.setRoot(root);
  }

  setRoot(root) {
    const full = resolve(String(root).replace(/^~(?=$|[\\/])/, homedir()));
    if (!existsSync(full) || !statSync(full).isDirectory()) throw fail(404, `no such folder: ${full}`);
    this.root = full;
    this.gitCache = null;
  }

  info() {
    return { root: this.root, name: basename(this.root) || this.root, sep, trash: canTrash(), git: this.hasGit() };
  }

  /** an absolute path for `p` (absolute or relative to the root); `inside` requires it to be in the folder */
  path(p, { inside = true } = {}) {
    if (typeof p !== 'string' || !p.trim()) throw fail(400, 'no path given');
    const raw = p.trim().replace(/^~(?=$|[\\/])/, homedir());
    const full = isAbsolute(raw) ? resolve(raw) : resolve(this.root, raw);
    if (inside && full !== this.root && !full.startsWith(this.root + sep)) throw fail(403, `${full} is outside the project folder ${this.root}`);
    return full;
  }

  rel(full) {
    return slash(relative(this.root, full));
  }

  // ---- listing ----

  /** the entries of one folder, folders first */
  async list(dir = '') {
    const full = this.path(dir || this.root);
    let entries;
    try {
      entries = await readdir(full, { withFileTypes: true });
    } catch (error) {
      throw fail(404, `cannot read ${full}: ${error.code || error.message}`);
    }
    const out = [];
    for (const e of entries) {
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try {
          isDir = statSync(join(full, e.name)).isDirectory();
        } catch {
          continue;
        }
      }
      out.push({ name: e.name, path: this.rel(join(full, e.name)), dir: isDir });
    }
    out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.dir ? -1 : 1));
    return { dir: this.rel(full), entries: out };
  }

  /** every file in the folder (for Quick Open and search), up to a limit */
  async files({ limit = MAX_FILES, deadline = Date.now() + 3000 } = {}) {
    const out = [];
    let truncated = false;
    const walk = async (dir) => {
      if (out.length >= limit || Date.now() > deadline) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (out.length >= limit) {
          truncated = true;
          return;
        }
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
          await walk(join(dir, e.name));
        } else if (e.isFile()) out.push(this.rel(join(dir, e.name)));
      }
    };
    await walk(this.root);
    return { files: out, truncated };
  }

  // ---- files ----

  read(p) {
    const full = this.path(p, { inside: false });
    if (!existsSync(full)) throw fail(404, `no such file: ${full}`);
    const st = statSync(full);
    if (st.isDirectory()) throw fail(400, `${full} is a folder`);
    if (st.size > TEXT_LIMIT) throw fail(413, `${basename(full)} is larger than 4 MB`);
    const buf = readFileSync(full);
    if (!isText(buf)) throw fail(415, `${basename(full)} is not a text file`);
    return { path: full, text: buf.toString('utf8').replace(/\r\n?/g, '\n'), mtime: st.mtimeMs };
  }

  write(p, text, { mustBeNew = false } = {}) {
    const full = this.path(p, { inside: false });
    if (mustBeNew && existsSync(full)) throw fail(409, `${basename(full)} already exists`);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, String(text ?? ''));
    return { path: full, mtime: statSync(full).mtimeMs };
  }

  create(p, isDir) {
    const full = this.path(p);
    if (existsSync(full)) throw fail(409, `${basename(full)} already exists`);
    if (isDir) mkdirSync(full, { recursive: true });
    else {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, full.endsWith('.anvil') ? `-- ${basename(full)}\n\n` : '');
    }
    return { path: full, rel: this.rel(full) };
  }

  rename(from, to) {
    const a = this.path(from);
    const b = this.path(to);
    if (a === this.root) throw fail(400, 'the project folder itself cannot be renamed here');
    if (!existsSync(a)) throw fail(404, `no such file: ${a}`);
    if (existsSync(b) && a.toLowerCase() !== b.toLowerCase()) throw fail(409, `${basename(b)} already exists`);
    mkdirSync(dirname(b), { recursive: true });
    renameSync(a, b);
    return { from: a, to: b };
  }

  remove(p) {
    const full = this.path(p);
    if (full === this.root) throw fail(400, 'the project folder itself cannot be deleted here');
    if (!existsSync(full)) throw fail(404, `no such file: ${full}`);
    if (canTrash()) {
      const r = spawnSync('gio', ['trash', '--', full], { encoding: 'utf8' });
      if (r.status === 0) return { path: full, trashed: true };
    }
    rmSync(full, { recursive: true, force: true });
    return { path: full, trashed: false };
  }

  // ---- search and replace ----

  /** a RegExp for a search, or an error the search box shows */
  static pattern({ query, regex = false, caseSensitive = false, wholeWord = false }) {
    if (typeof query !== 'string' || !query) throw fail(400, 'nothing to search for');
    let source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
    try {
      return new RegExp(source, 'gu' + (caseSensitive ? '' : 'i'));
    } catch (error) {
      throw fail(400, `not a valid regular expression: ${error.message.replace(/^Invalid regular expression: /, '')}`);
    }
  }

  /** `include` and `exclude` are comma-separated globs like `*.anvil, src/**` */
  static globs(text) {
    return String(text || '')
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean)
      .map((g) => {
        const re = g
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*\*\/?/g, '\u0000')
          .replace(/\*/g, '[^/]*')
          .replace(/\?/g, '[^/]')
          .replace(/\u0000/g, '(?:.*/)?');
        // a pattern without a slash matches the name anywhere in the tree
        return new RegExp(g.includes('/') ? `^${re}(?:/.*)?$` : `(?:^|/)${re}(?:/.*)?$`);
      });
  }

  async search(options) {
    const re = Workspace.pattern(options);
    const include = Workspace.globs(options.include);
    const exclude = Workspace.globs(options.exclude);
    const { files, truncated } = await this.files();
    const results = [];
    let count = 0;
    let limited = false;
    for (const rel of files) {
      if (include.length && !include.some((g) => g.test(rel))) continue;
      if (exclude.some((g) => g.test(rel))) continue;
      let buf;
      try {
        const st = await stat(join(this.root, rel));
        if (st.size > TEXT_LIMIT) continue;
        buf = await readFile(join(this.root, rel));
      } catch {
        continue;
      }
      if (!isText(buf)) continue;
      const text = buf.toString('utf8');
      const matches = [];
      const lines = text.split('\n');
      let offset = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\r$/, '');
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(line))) {
          if (m[0] === '') {
            re.lastIndex++;
            continue;
          }
          matches.push({ line: i + 1, col: m.index + 1, length: m[0].length, offset: offset + m.index, text: line.length > 400 ? line.slice(Math.max(0, m.index - 100), m.index + 300) : line, cut: line.length > 400 ? Math.max(0, m.index - 100) : 0 });
          if (++count >= MAX_MATCHES) {
            limited = true;
            break;
          }
        }
        offset += lines[i].length + 1;
        if (limited) break;
      }
      if (matches.length) results.push({ path: rel, matches });
      if (limited) break;
    }
    return { results, count, limited, truncated };
  }

  /** replaces every match in the given files (relative paths); returns how many were replaced */
  replace(options) {
    const re = Workspace.pattern(options);
    const replacement = String(options.replacement ?? '');
    let count = 0;
    const changed = [];
    for (const rel of options.paths || []) {
      const full = this.path(rel);
      const { text } = this.read(full);
      let n = 0;
      const next = text.replace(re, (...args) => {
        n++;
        return options.regex ? expand(replacement, args) : replacement;
      });
      if (n) {
        writeFileSync(full, next);
        count += n;
        changed.push(rel);
      }
    }
    return { count, changed };
  }

  // ---- git ----

  hasGit() {
    if (this.gitCache === null) this.gitCache = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;
    return this.gitCache;
  }

  git(args, { input, timeout = 30000 } = {}) {
    return new Promise((ok) => {
      const child = execFile('git', args, {
        cwd: this.root,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        timeout,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
      }, (error, stdout, stderr) => ok({ ok: !error, code: error ? error.code : 0, out: stdout || '', err: (stderr || (error && error.message) || '').trim() }));
      if (input !== undefined) child.stdin.end(input);
    });
  }

  async gitStatus() {
    if (!this.hasGit()) return { repo: false, reason: 'git is not installed' };
    const top = await this.git(['rev-parse', '--show-toplevel']);
    if (!top.ok) return { repo: false };
    const r = await this.git(['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all']);
    if (!r.ok) return { repo: true, error: r.err };
    const parts = r.out.split('\0');
    const files = [];
    let branch = null;
    let upstream = null;
    let ahead = 0;
    let behind = 0;
    const gitRoot = resolve(top.out.trim());
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p) continue;
      if (p.startsWith('## ')) {
        // "main...origin/main [ahead 1, behind 2]", "No commits yet on main" or "HEAD (no branch)"
        const head = p.slice(3);
        if (head.startsWith('No commits yet on ')) branch = head.slice('No commits yet on '.length);
        else if (!head.startsWith('HEAD (no branch)')) {
          const m = head.match(/^(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/);
          if (m) {
            branch = m[1];
            upstream = m[2] || null;
            ahead = Number(((m[3] || '').match(/ahead (\d+)/) || [0, 0])[1]);
            behind = Number(((m[3] || '').match(/behind (\d+)/) || [0, 0])[1]);
          }
        }
        continue;
      }
      const x = p[0];
      const y = p[1];
      const path = p.slice(3);
      let from = null;
      if (x === 'R' || x === 'C') from = parts[++i];
      // paths from git are relative to the repository; the IDE uses the project folder
      const full = join(gitRoot, path);
      files.push({ path: this.rel(full), abs: full, from: from ? this.rel(join(gitRoot, from)) : null, index: x, work: y });
    }
    return { repo: true, root: gitRoot, branch, upstream, ahead, behind, files };
  }

  async gitDiff(path, staged) {
    const full = this.path(path, { inside: false });
    const args = ['diff', '--no-color', '--no-ext-diff', ...(staged ? ['--cached'] : []), '--', full];
    const r = await this.git(args);
    if (!r.ok) throw fail(500, r.err);
    if (r.out || staged) return { diff: r.out };
    // an untracked file: everything is new
    const tracked = await this.git(['ls-files', '--error-unmatch', '--', full]);
    if (tracked.ok) return { diff: '' };
    const none = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const u = await this.git(['diff', '--no-color', '--no-index', '--', none, full]);
    return { diff: u.out };
  }

  /** the committed text of a file, for change markers in the editor */
  async gitBase(path) {
    const full = this.path(path, { inside: false });
    const top = await this.git(['rev-parse', '--show-toplevel']);
    if (!top.ok) return { text: null };
    const rel = slash(relative(resolve(top.out.trim()), full));
    const r = await this.git(['show', `HEAD:${rel}`]);
    return { text: r.ok ? r.out : null };
  }

  async gitRun(args) {
    const r = await this.git(args, { timeout: 120000 });
    if (!r.ok) throw fail(500, r.err || `git ${args[0]} failed`);
    return { out: r.out.trim(), err: r.err };
  }

  stage(paths) {
    return this.gitRun(['add', '--', ...paths.map((p) => this.path(p, { inside: false }))]);
  }

  async unstage(paths) {
    const full = paths.map((p) => this.path(p, { inside: false }));
    const head = await this.git(['rev-parse', '--verify', 'HEAD']);
    // before the first commit there is nothing to restore from
    return head.ok ? this.gitRun(['restore', '--staged', '--', ...full]) : this.gitRun(['rm', '--cached', '-r', '-q', '--', ...full]);
  }

  async discard(paths) {
    const status = await this.gitStatus();
    const byPath = new Map((status.files || []).map((f) => [f.abs, f]));
    const tracked = [];
    for (const p of paths) {
      const full = this.path(p);
      const f = byPath.get(full);
      if (f && f.index === '?' && f.work === '?') rmSync(full, { force: true });
      else tracked.push(full);
    }
    if (tracked.length) await this.gitRun(['restore', '--worktree', '--', ...tracked]);
    return { ok: true };
  }

  commit(message, { amend = false, all = false } = {}) {
    if (!String(message || '').trim() && !amend) throw fail(400, 'write a commit message first');
    const args = ['commit', ...(all ? ['--all'] : []), ...(amend ? ['--amend'] : []), '-F', '-'];
    if (amend && !String(message || '').trim()) args.splice(args.indexOf('-F'), 2, '--no-edit');
    return this.git(args, { input: String(message || '') }).then((r) => {
      if (!r.ok) throw fail(500, r.err || r.out || 'git commit failed');
      return { out: r.out.trim() };
    });
  }

  async branches() {
    const r = await this.git(['branch', '--all', '--format=%(HEAD)%00%(refname:short)%00%(refname)%00%(upstream:short)']);
    if (!r.ok) throw fail(500, r.err);
    return {
      branches: r.out.split('\n').filter(Boolean).map((line) => {
        const [head, name, ref, upstream] = line.split('\0');
        return { name, current: head === '*', remote: ref.startsWith('refs/remotes/'), upstream: upstream || null };
      }).filter((b) => !b.name.endsWith('/HEAD')),
    };
  }

  switchBranch(name, create) {
    if (!/^[^\s~^:?*[\\]+$/.test(String(name || '')) || name.startsWith('-')) throw fail(400, `"${name}" is not a valid branch name`);
    return this.gitRun(create ? ['switch', '-c', name] : ['switch', name]);
  }

  async log(limit = 100) {
    const r = await this.git(['log', `-n${Math.min(Number(limit) || 100, 500)}`, '--format=%H%x00%h%x00%an%x00%ar%x00%s%x00%D']);
    if (!r.ok) return { commits: [] };
    return {
      commits: r.out.split('\n').filter(Boolean).map((line) => {
        const [hash, short, author, when, subject, refs] = line.split('\0');
        return { hash, short, author, when, subject, refs: refs ? refs.split(', ').filter(Boolean) : [] };
      }),
    };
  }

  sync(op) {
    const args = { fetch: ['fetch', '--prune'], pull: ['pull', '--ff-only'], push: ['push'] }[op];
    if (!args) throw fail(400, 'unknown git operation');
    return this.gitRun(args);
  }

  init() {
    return this.gitRun(['init']);
  }

  // ---- watching ----

  /** calls `fn(paths)` when files in the folder change, at most every 300 ms; returns a stop function */
  watch(fn) {
    let pending = new Set();
    let timer = null;
    let watcher = null;
    const flush = () => {
      timer = null;
      const paths = [...pending];
      pending = new Set();
      fn(paths);
    };
    try {
      watcher = watch(this.root, { recursive: true }, (event, name) => {
        if (!name) return;
        const rel = slash(String(name));
        if (rel.split('/').some((part) => SKIP_DIRS.has(part)) && !rel.startsWith('.git/HEAD') && rel !== '.git/index') return;
        pending.add(rel);
        if (!timer) timer = setTimeout(flush, 300);
      });
      watcher.on('error', () => {});
    } catch {
      // recursive watching is not available on every system; the IDE refreshes on focus instead
    }
    return () => {
      clearTimeout(timer);
      if (watcher) watcher.close();
    };
  }
}

/** `$1`, `$<name>`, `$&` and `$$` in a regex replacement */
function expand(replacement, args) {
  const named = typeof args[args.length - 1] === 'object' ? args[args.length - 1] : null;
  const groups = args.slice(0, named ? -3 : -2);
  return replacement.replace(/\$(\$|&|\d{1,2}|<([^>]+)>)/g, (all, what, name) => {
    if (what === '$') return '$';
    if (what === '&') return groups[0];
    if (name !== undefined) return named && named[name] !== undefined ? named[name] : all;
    const n = Number(what);
    return n < groups.length ? groups[n] ?? '' : all;
  });
}

