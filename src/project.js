// Projects and packages. A project is a folder with an `anvil.toml`:
//
//   [package]
//   name = "app"
//   version = "0.1.0"
//   entry = "src/main.anvil"        (a library sets `lib = "src/lib.anvil"`)
//
//   [dependencies]
//   json = { git = "https://github.com/someone/anvil-json", tag = "v1.0.0" }
//   utils = { path = "../utils" }
//
//   [c]
//   links = ["m"]
//   pkgs = ["raylib"]
//
// Dependencies are fetched into `.anvil/deps/<name>` and pinned to exact
// commits in `anvil.lock`. Code imports a package by name: `use "json"`.

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { spawnSync } from 'node:child_process';

export const MANIFEST = 'anvil.toml';
export const LOCKFILE = 'anvil.lock';

// ---- a small TOML reader and writer (the subset manifests use) ----

export function parseToml(text, file = MANIFEST) {
  const root = {};
  let table = root;
  let i = 0;
  let line = 1;
  const fail = (msg) => {
    throw new Error(`${file}:${line}: ${msg}`);
  };
  const ws = () => {
    for (;;) {
      while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i++;
      if (text[i] === '#') while (i < text.length && text[i] !== '\n') i++;
      else break;
    }
  };
  const wsNl = () => {
    for (;;) {
      ws();
      if (text[i] === '\n') {
        line++;
        i++;
      } else break;
    }
  };
  const key = () => {
    ws();
    if (text[i] === '"') return str();
    const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i));
    if (!m) fail('expected a key');
    i += m[0].length;
    return m[0];
  };
  const str = () => {
    const q = text[i];
    i++;
    let out = '';
    while (i < text.length && text[i] !== q) {
      if (text[i] === '\n') fail('unterminated string');
      if (q === '"' && text[i] === '\\') {
        const c = text[i + 1];
        const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' };
        if (map[c] === undefined) fail(`unknown escape \\${c}`);
        out += map[c];
        i += 2;
      } else out += text[i++];
    }
    if (text[i] !== q) fail('unterminated string');
    i++;
    return out;
  };
  const value = () => {
    ws();
    const c = text[i];
    if (c === '"' || c === "'") return str();
    if (c === '[') {
      i++;
      const arr = [];
      for (;;) {
        wsNl();
        if (text[i] === ']') {
          i++;
          return arr;
        }
        arr.push(value());
        wsNl();
        if (text[i] === ',') i++;
        else if (text[i] !== ']') fail('expected `,` or `]` in an array');
      }
    }
    if (c === '{') {
      i++;
      const obj = {};
      ws();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        const k = key();
        ws();
        if (text[i] !== '=') fail('expected `=`');
        i++;
        obj[k] = value();
        ws();
        if (text[i] === ',') i++;
        else if (text[i] === '}') {
          i++;
          return obj;
        } else fail('expected `,` or `}` in an inline table');
      }
    }
    const m = /^(true|false|[+-]?[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9]+)?)/.exec(text.slice(i));
    if (!m) fail('expected a value: a "string", a number, true, false, [an array] or {a table}');
    i += m[0].length;
    if (m[0] === 'true') return true;
    if (m[0] === 'false') return false;
    return Number(m[0].replace(/_/g, ''));
  };
  while (i < text.length) {
    wsNl();
    if (i >= text.length) break;
    if (text[i] === '[') {
      i++;
      const parts = [key()];
      ws();
      while (text[i] === '.') {
        i++;
        parts.push(key());
        ws();
      }
      if (text[i] !== ']') fail('expected `]`');
      i++;
      table = root;
      for (const p of parts) table = table[p] ??= {};
    } else {
      const k = key();
      ws();
      if (text[i] !== '=') fail(`expected \`=\` after \`${k}\``);
      i++;
      table[k] = value();
    }
    ws();
    if (i < text.length && text[i] !== '\n') fail('expected the end of the line');
  }
  return root;
}

function tomlValue(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(', ')}]`;
  return `{ ${Object.entries(v).map(([k, x]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)} = ${tomlValue(x)}`).join(', ')} }`;
}

export function stringifyToml(obj) {
  const out = [];
  for (const [section, table] of Object.entries(obj)) {
    if (out.length) out.push('');
    out.push(`[${section}]`);
    for (const [k, v] of Object.entries(table)) out.push(`${/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)} = ${tomlValue(v)}`);
  }
  return out.join('\n') + '\n';
}

// ---- projects ----

/** the project that contains `dir`, or null */
export function findProject(dir = process.cwd()) {
  let d = resolve(dir);
  for (;;) {
    if (existsSync(join(d, MANIFEST))) return loadProject(d);
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

export function loadProject(root) {
  const manifest = parseToml(readFileSync(join(root, MANIFEST), 'utf8'), join(root, MANIFEST));
  const pkg = manifest.package || {};
  if (!pkg.name) throw new Error(`${join(root, MANIFEST)}: [package] needs a name`);
  return { root, manifest, name: pkg.name, version: pkg.version || '0.0.0', entry: join(root, pkg.entry || 'src/main.anvil'), lib: pkg.lib ? join(root, pkg.lib) : null };
}

export function saveManifest(project) {
  writeFileSync(join(project.root, MANIFEST), stringifyToml(project.manifest));
}

/** the file a package exposes to `use "name"` */
function packageEntry(dir, name) {
  if (existsSync(join(dir, MANIFEST))) {
    const p = loadProject(dir);
    if (p.lib && existsSync(p.lib)) return p.lib;
  }
  for (const c of ['src/lib.anvil', `${name}.anvil`, 'lib.anvil', 'src/main.anvil']) if (existsSync(join(dir, c))) return join(dir, c);
  throw new Error(`package \`${name}\` in ${dir} has no library file; add \`lib = "src/lib.anvil"\` to its [package]`);
}

const git = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.error) throw new Error('git is not installed; it is needed to fetch dependencies');
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
};

/** a git URL from what a person types: owner/repo means GitHub */
export function gitUrl(spec) {
  if (/^[\w.-]+\/[\w.-]+$/.test(spec)) return `https://github.com/${spec}.git`;
  return spec;
}

function readLock(project) {
  const file = join(project.root, LOCKFILE);
  if (!existsSync(file)) return {};
  return parseToml(readFileSync(file, 'utf8'), file).packages || {};
}

function writeLock(project, locked) {
  const lines = ['# Generated by anvil fetch. Pins every git dependency to one commit.', ''];
  const body = stringifyToml({ packages: Object.fromEntries(Object.entries(locked).sort()) });
  writeFileSync(join(project.root, LOCKFILE), lines.join('\n') + body);
}

/**
 * Make every dependency (and theirs) available. Returns name -> entry file.
 * `update` ignores the lock and takes the newest commit of each branch or tag.
 */
export function fetchDependencies(project, { update = false, log = () => {} } = {}) {
  const lock = update ? {} : readLock(project);
  const locked = {};
  const packages = new Map();
  const sources = new Map();
  const depsDir = join(project.root, '.anvil', 'deps');
  const visit = (deps, base) => {
    for (const [name, spec0] of Object.entries(deps || {})) {
      const spec = typeof spec0 === 'string' ? { git: spec0 } : spec0;
      const source = spec.path ? `path:${resolve(base, spec.path)}` : `git:${gitUrl(spec.git || '')}#${spec.tag || spec.branch || spec.rev || ''}`;
      if (sources.has(name)) {
        if (sources.get(name) !== source) throw new Error(`two different packages are both named \`${name}\`: ${sources.get(name)} and ${source}`);
        continue;
      }
      sources.set(name, source);
      let dir;
      if (spec.path) {
        dir = resolve(base, spec.path);
        if (!existsSync(dir)) throw new Error(`dependency \`${name}\`: no folder at ${dir}`);
      } else if (spec.git) {
        const url = gitUrl(spec.git);
        dir = join(depsDir, name);
        const want = lock[name] && lock[name].source === source ? lock[name].commit : null;
        const have = existsSync(join(dir, '.git')) ? git(['rev-parse', 'HEAD'], dir) : null;
        if (!have || (want && have !== want) || (!want && update)) {
          if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
          mkdirSync(depsDir, { recursive: true });
          log(`Fetching ${name} from ${url}`);
          git(['clone', '--quiet', url, dir]);
          const target = want || spec.rev || (spec.tag ? `tags/${spec.tag}` : spec.branch ? `origin/${spec.branch}` : null);
          if (target) git(['checkout', '--quiet', target], dir);
        }
        locked[name] = { source, commit: git(['rev-parse', 'HEAD'], dir) };
      } else throw new Error(`dependency \`${name}\` needs \`git = "..."\` or \`path = "..."\``);
      packages.set(name, packageEntry(dir, name));
      if (existsSync(join(dir, MANIFEST))) visit(loadProject(dir).manifest.dependencies, dir);
    }
  };
  visit(project.manifest.dependencies, project.root);
  if (Object.keys(locked).length || existsSync(join(project.root, LOCKFILE))) writeLock(project, locked);
  return packages;
}

/** packages already fetched (no network): what `use "name"` resolves to */
export function installedPackages(project) {
  const packages = new Map();
  const visit = (deps, base) => {
    for (const [name, spec0] of Object.entries(deps || {})) {
      if (packages.has(name)) continue;
      const spec = typeof spec0 === 'string' ? { git: spec0 } : spec0;
      const dir = spec.path ? resolve(base, spec.path) : join(project.root, '.anvil', 'deps', name);
      if (!existsSync(dir)) throw new Error(`dependency \`${name}\` is not fetched yet; run \`anvil fetch\``);
      packages.set(name, packageEntry(dir, name));
      if (existsSync(join(dir, MANIFEST))) visit(loadProject(dir).manifest.dependencies, dir);
    }
  };
  visit(project.manifest.dependencies, project.root);
  return packages;
}

/** C libraries the manifest asks for, merged into what the code declares */
export function mergeCDeps(cdeps, project) {
  const c = (project && project.manifest.c) || {};
  const out = { headers: [...(cdeps?.headers || [])], links: [...(cdeps?.links || [])], pkgs: [...(cdeps?.pkgs || [])] };
  for (const l of c.links || []) if (!out.links.includes(l)) out.links.push(l);
  for (const p of c.pkgs || []) if (!out.pkgs.includes(p)) out.pkgs.push(p);
  return out;
}

export function initProject(dir, name) {
  const root = resolve(dir);
  if (existsSync(join(root, MANIFEST))) throw new Error(`${join(root, MANIFEST)} already exists`);
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) throw new Error('a project name starts with a letter and uses letters, digits, - and _');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, MANIFEST), stringifyToml({ package: { name, version: '0.1.0', entry: 'src/main.anvil' }, dependencies: {} }));
  const main = join(root, 'src', 'main.anvil');
  if (!existsSync(main)) {
    writeFileSync(main, `-- ${name}\n\nfn greeting(name: str) -> str = "Hello, {name}!"\n\nprint(greeting("${name}"))\n\ntest "greeting"\n    assert greeting("Ada") == "Hello, Ada!"\n`);
  }
  const ignore = join(root, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '/target/\n/.anvil/\n');
  return loadProject(root);
}

export function isDirectory(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export { basename };
