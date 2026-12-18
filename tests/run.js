// Anvil's test suite: `node tests/run.js` (or `npm test`).
//   tests/programs/*.anvil  run, stdout must equal the .out file (.in is fed to stdin)
//   tests/errors/*.anvil    must not compile; each `-- expect:` text must be in an error
//   tests/crashes/*.anvil   compile, then fail at run time with each `-- expect:` text on stderr
//                           (and `-- line: N`: the error points at line N)
//   every .anvil file       must survive parse -> print -> parse -> print unchanged

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../src/compiler.js';
import { parse } from '../src/parser.js';
import { print } from '../src/printer.js';
import { buildC } from '../src/build.js';
import { loadProgram } from '../src/modules.js';

const root = dirname(fileURLToPath(import.meta.url));
const only = process.argv[2] || '';
const color = process.stdout.isTTY;
const green = (s) => (color ? `\x1b[32m${s}\x1b[0m` : s);
const red = (s) => (color ? `\x1b[31m${s}\x1b[0m` : s);
const dim = (s) => (color ? `\x1b[2m${s}\x1b[0m` : s);

let passed = 0;
const failures = [];

function list(dir) {
  const full = join(root, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full)
    .filter((f) => f.endsWith('.anvil') && f.includes(only))
    .sort()
    .map((f) => join(full, f));
}

function expectations(src, key) {
  return src
    .split('\n')
    .filter((l) => l.startsWith(`-- ${key}:`))
    .map((l) => l.slice(key.length + 4).trim());
}

function runBinary(path, input) {
  return new Promise((resolve) => {
    const child = spawn(path, [], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    child.stdin.on('error', () => {}); // the program may exit without reading its input
    child.stdin.end(input || '');
  });
}

function ok(name) {
  passed++;
  process.stdout.write(green('.'));
}

function bad(name, why) {
  failures.push({ name, why });
  process.stdout.write(red('F'));
}

async function programTest(file) {
  const name = 'programs/' + basename(file);
  const src = readFileSync(file, 'utf8');
  const r = compile(src, { file: name });
  if (!r.ok) return bad(name, 'did not compile:\n' + r.diagnostics.map((d) => '  ' + d.message).join('\n'));
  let built;
  try {
    built = buildC(r.c, { cdeps: r.ir.cdeps });
  } catch (error) {
    return bad(name, error.message);
  }
  const base = file.slice(0, -'.anvil'.length);
  const input = existsSync(base + '.in') ? readFileSync(base + '.in', 'utf8') : '';
  const want = existsSync(base + '.out') ? readFileSync(base + '.out', 'utf8') : null;
  const res = await runBinary(built.path, input);
  if (res.code !== 0) return bad(name, `exited with ${res.code}\n${res.err}`);
  if (want === null) return bad(name, 'no .out file; output was:\n' + res.out);
  if (res.out !== want) {
    const a = want.split('\n');
    const b = res.out.split('\n');
    const at = a.findIndex((line, i) => line !== b[i]);
    return bad(name, `output differs at line ${at + 1}:\n  want: ${JSON.stringify(a[at])}\n  got:  ${JSON.stringify(b[at])}`);
  }
  ok(name);
}

function errorTest(file) {
  const name = 'errors/' + basename(file);
  const src = readFileSync(file, 'utf8');
  const r = compile(src, { file: name, emitC: false });
  if (r.ok) return bad(name, 'compiled, but should have failed');
  const text = r.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message + ' | ' + (d.hint || '')).join('\n');
  for (const want of expectations(src, 'expect')) {
    if (!text.includes(want)) return bad(name, `missing "${want}" in:\n  ${text.replace(/\n/g, '\n  ')}`);
  }
  if (r.diagnostics.some((d) => d.internal)) return bad(name, 'internal error: ' + r.diagnostics.find((d) => d.internal).stack);
  ok(name);
}

async function crashTest(file) {
  const name = 'crashes/' + basename(file);
  const src = readFileSync(file, 'utf8');
  const r = compile(src, { file: name });
  if (!r.ok) return bad(name, 'did not compile:\n' + r.diagnostics.map((d) => '  ' + d.message).join('\n'));
  const built = buildC(r.c, { cdeps: r.ir.cdeps });
  const res = await runBinary(built.path, '');
  if (res.code !== 1) return bad(name, `expected exit 1, got ${res.code}\n${res.err}`);
  for (const want of expectations(src, 'expect')) {
    if (!res.err.includes(want)) return bad(name, `missing "${want}" in stderr:\n${res.err}`);
  }
  for (const line of expectations(src, 'line')) {
    if (!res.err.includes(`${name}:${line}\n`)) return bad(name, `expected the error at line ${line}:\n${res.err}`);
  }
  ok(name);
}

/** tests/modules: programs split over files with `use` */
async function moduleTests() {
  const dir = join(root, 'modules');
  if (!existsSync(dir) || !'modules'.includes(only) && only) return;
  const load = (name) => {
    const file = join(dir, name);
    const loaded = loadProgram(file, readFileSync(file, 'utf8'));
    if (loaded.error) return { error: loaded.error };
    const r = compile(loaded.src, { file: name, files: loaded.files, program: loaded.program });
    return { r, diagnostics: loaded.mapDiagnostics ? loaded.mapDiagnostics(r.diagnostics) : r.diagnostics };
  };
  {
    const { r, error } = load('main.anvil');
    if (error || !r.ok) bad('modules/main.anvil', 'did not compile: ' + (error ? error.message : r.diagnostics.map((d) => d.message).join('; ')));
    else {
      const res = await runBinary(buildC(r.c, { cdeps: r.ir.cdeps }).path, '');
      const want = readFileSync(join(dir, 'main.out'), 'utf8');
      if (res.out !== want) bad('modules/main.anvil', `output ${JSON.stringify(res.out)}, wanted ${JSON.stringify(want)}`);
      else ok('modules/main.anvil');
    }
  }
  {
    const { r } = load('crash.anvil');
    const res = await runBinary(buildC(r.c, { cdeps: r.ir.cdeps }).path, '');
    if (!res.err.includes('-1 is not positive') || !res.err.includes('lib/fails.anvil:2\n')) bad('modules/crash.anvil', 'wanted the error in lib/fails.anvil:2:\n' + res.err);
    else ok('modules/crash.anvil');
  }
  {
    const { r, diagnostics } = load('error.anvil');
    const d = diagnostics.find((x) => x.severity === 'error');
    if (r.ok || !d || d.file !== 'lib/wrong.anvil' || !/mismatched types|cannot add|`\+`/.test(d.message) && !d.message.includes('str')) bad('modules/error.anvil', 'wanted a type error in lib/wrong.anvil: ' + JSON.stringify(d));
    else ok('modules/error.anvil');
  }
}

function roundTrip(file) {
  const name = 'roundtrip/' + file.split('/').slice(-2).join('/');
  const src = readFileSync(file, 'utf8');
  let ast;
  try {
    ast = parse(src);
  } catch {
    return; // error tests may not parse; that's their point
  }
  const once = print(ast);
  let twice;
  try {
    twice = print(parse(once));
  } catch (error) {
    return bad(name, 'printed code no longer parses: ' + error.message + '\n' + once);
  }
  if (once !== twice) return bad(name, 'printing is not stable');
  // and the meaning must survive: the same program must check the same way
  const a = compile(src, { emitC: false });
  const b = compile(once, { emitC: false });
  if (a.ok !== b.ok) return bad(name, 'printing changed whether the program compiles');
  ok(name);
}

async function pool(items, size, fn) {
  const queue = [...items];
  const workers = Array.from({ length: size }, async () => {
    while (queue.length) await fn(queue.shift());
  });
  await Promise.all(workers);
}

const started = Date.now();
await pool(list('programs'), 3, programTest);
for (const f of list('errors')) errorTest(f);
await pool(list('crashes'), 3, crashTest);
await moduleTests();
const examples = existsSync(join(root, '..', 'examples')) ? readdirSync(join(root, '..', 'examples')).filter((f) => f.endsWith('.anvil')).map((f) => join(root, '..', 'examples', f)) : [];
for (const f of [...list('programs'), ...list('errors'), ...list('crashes'), ...examples]) roundTrip(f);

console.log('\n');
for (const f of failures) console.log(`${red('FAIL')} ${f.name}\n  ${f.why.replace(/\n/g, '\n  ')}\n`);
console.log(`${failures.length ? red(failures.length + ' failed') : green('all passed')} · ${passed} passed ${dim(`(${((Date.now() - started) / 1000).toFixed(1)} s)`)}`);
process.exit(failures.length ? 1 : 0);
