// Turning C into a native program (Node only): finds a C compiler, keeps the
// runtime compiled once per version, and caches binaries so a second
// `anvil run` of the same code starts instantly.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, statSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from './codegen.js';
import { IS_WIN, IS_MAC, exe, appDir, compilerHelp } from './platform.js';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, '..');
export const RUNTIME_DIR = join(ROOT, 'runtime');

export function cacheDir() {
  const base = process.env.ANVIL_CACHE || appDir('cache');
  mkdirSync(base, { recursive: true });
  return base;
}

let compilerCache = null;
export function findCompiler() {
  if (compilerCache) return compilerCache;
  // a compiler shipped with Anvil (the Windows installer has one) comes before the system's
  const bundled = [join(ROOT, 'toolchain', 'bin', exe('clang')), join(ROOT, '..', 'toolchain', 'bin', exe('clang'))].filter((p) => existsSync(p));
  const system = IS_MAC ? ['clang', 'cc', 'gcc'] : ['gcc', 'clang', 'cc'];
  const candidates = [process.env.ANVIL_CC, process.env.CC, ...bundled, ...system].filter(Boolean);
  for (const cc of candidates) {
    const probe = spawnSync(cc, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (probe.status === 0) {
      compilerCache = { cc, version: (probe.stdout || '').split('\n')[0] };
      return compilerCache;
    }
  }
  throw new Error(compilerHelp());
}

let gcCache;
/**
 * Boehm GC: a copy built for Anvil (vendor/gc, as in the macOS and Windows
 * downloads) or the system's. Without it programs still run; they just never
 * free memory.
 */
function gcInfo() {
  if (gcCache !== undefined) return gcCache;
  const vendored = join(ROOT, 'vendor', 'gc');
  if (existsSync(join(vendored, 'include', 'gc.h')) && existsSync(join(vendored, 'lib', 'libgc.a'))) {
    gcCache = { cflags: ['-I', join(vendored, 'include')], libs: [join(vendored, 'lib', 'libgc.a')] };
  } else if (['/usr/include/gc.h', '/usr/local/include/gc.h', '/opt/homebrew/include/gc.h'].some((p) => existsSync(p))) {
    const brew = IS_MAC ? ['/opt/homebrew', '/usr/local'].filter((p) => existsSync(join(p, 'include', 'gc.h'))) : [];
    gcCache = { cflags: brew.map((p) => `-I${p}/include`), libs: [...brew.map((p) => `-L${p}/lib`), '-lgc'] };
  } else {
    gcCache = null;
  }
  return gcCache;
}
export const hasGC = () => gcInfo() !== null;

function hash(...parts) {
  const h = createHash('sha256');
  for (const p of parts) h.update(String(p)).update('\0');
  return h.digest('hex').slice(0, 24);
}

function flags(opts) {
  // generated code never type-puns, so the optimizer may assume strict aliasing
  const f = ['-std=gnu11', '-w', '-fno-math-errno'];
  // tuned for this processor; clang on ARM spells it -mcpu
  if (opts.fast) f.push('-O3', process.arch === 'arm64' ? '-mcpu=native' : '-march=native', '-DANV_FAST');
  if (opts.unchecked) f.push('-DANV_UNCHECKED');
  else if (opts.debug) f.push('-O0', '-g');
  else f.push('-O3'); // portable: no -march=native, so programs run on other machines
  if (!hasGC()) f.push('-DANVIL_NO_GC');
  else f.push(...gcInfo().cflags);
  return f;
}

function runtimeObject(opts) {
  const { cc, version } = findCompiler();
  const src = readFileSync(join(RUNTIME_DIR, 'anvil.c'), 'utf8');
  const header = readFileSync(join(RUNTIME_DIR, 'anvil.h'), 'utf8');
  const f = [...flags({ ...opts, fast: false, unchecked: false, debug: opts.debug }), '-fno-strict-aliasing'];
  const key = hash(VERSION, src, header, cc, version, f.join(' '));
  const dir = join(cacheDir(), 'runtime');
  mkdirSync(dir, { recursive: true });
  const obj = join(dir, `anvil-${key}.o`);
  if (!existsSync(obj)) {
    const tmp = obj + '.' + process.pid + '.tmp';
    const r = spawnSync(cc, [...f, '-I', RUNTIME_DIR, '-c', join(RUNTIME_DIR, 'anvil.c'), '-o', tmp], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error('Building the Anvil runtime failed:\n' + (r.stderr || r.stdout));
    renameSync(tmp, obj);
  }
  return obj;
}

/** compiler and linker flags for the C libraries a program declares with `extern` */
export function cdepFlags(cdeps) {
  const cflags = [];
  const libs = [];
  if (!cdeps) return { cflags, libs };
  for (const pkg of cdeps.pkgs || []) {
    const r = spawnSync('pkg-config', ['--cflags', '--libs', pkg], { encoding: 'utf8', windowsHide: true });
    if (r.error) throw new Error('pkg-config is not installed; it is needed for `pkg` in extern blocks');
    if (r.status !== 0) throw new Error(`pkg-config does not know the package \`${pkg}\`; is its development package installed?`);
    for (const part of r.stdout.trim().split(/\s+/).filter(Boolean)) (part.startsWith('-l') || part.startsWith('-L') || part.startsWith('-Wl') ? libs : cflags).push(part);
  }
  for (const lib of cdeps.links || []) libs.push(lib.startsWith('-') ? lib : '-l' + lib);
  return { cflags, libs };
}

/**
 * Compile C source to a native program.
 * @returns {{path: string, cached: boolean, ms: number}}
 */
export function buildC(c, opts = {}) {
  const { cc, version } = findCompiler();
  const f = flags(opts);
  const runtime = runtimeObject(opts);
  const extra = cdepFlags(opts.cdeps);
  const key = hash(VERSION, c, cc, version, f.join(' '), runtime, extra.cflags.join(' '), extra.libs.join(' '));
  const binDir = join(cacheDir(), 'bin');
  mkdirSync(binDir, { recursive: true });
  const cached = join(binDir, exe(key));
  const started = Date.now();
  if (!existsSync(cached) || opts.noCache) {
    const cFile = join(binDir, key + '.c');
    writeFileSync(cFile, c);
    const tmp = cached + '.' + process.pid + '.tmp';
    const libs = [...(hasGC() ? gcInfo().libs : []), '-lm'];
    const r = spawnSync(cc, [...f, ...extra.cflags, '-I', RUNTIME_DIR, cFile, runtime, '-o', tmp, ...extra.libs, ...libs], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) {
      const usesC = opts.cdeps && (opts.cdeps.headers.length || opts.cdeps.links.length || opts.cdeps.pkgs.length);
      const lead = usesC
        ? 'The C compiler failed. The program declares C libraries with `extern`; check the header, library and function names and types.'
        : 'The C compiler rejected the generated code. This is a bug in Anvil.';
      const err = new Error(lead + '\n' + (r.stderr || r.stdout).split('\n').slice(0, 30).join('\n'));
      err.cFile = cFile;
      throw err;
    }
    renameSync(tmp, cached);
    if (!opts.keepC) rmSync(cFile, { force: true });
    pruneCache(binDir);
    return { path: cached, cached: false, ms: Date.now() - started };
  }
  return { path: cached, cached: true, ms: 0 };
}

/** keep the binary cache from growing forever: the newest 60 programs stay */
function pruneCache(dir) {
  try {
    const files = readdirSync(dir)
      .filter((f) => (IS_WIN ? /^[0-9a-f]+\.exe$/.test(f) : !f.includes('.')))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(60)) rmSync(join(dir, f), { force: true });
  } catch {
    // a cache that can't be tidied is still a cache
  }
}

export function compilerInfo() {
  try {
    const { cc, version } = findCompiler();
    return { cc, version, gc: hasGC() };
  } catch (error) {
    return { cc: null, version: null, gc: hasGC(), error: error.message };
  }
}

export { execFileSync };
