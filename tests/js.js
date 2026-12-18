// Runs the program and crash tests through the JavaScript backend (the one the
// playground and the debugger use): `node tests/js.js [filter]`.
// Each program must print exactly its .out file, as its native build does.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileToJS, runJS } from '../src/jsrun.js';
import { nodeIO } from '../src/jsnode.js';

const root = dirname(fileURLToPath(import.meta.url));
const only = process.argv[2] || '';
let passed = 0;
const failures = [];
// programs that need C (extern blocks) only run natively
const nativeOnly = new Set(['ffi.anvil']);

function list(dir) {
  return readdirSync(join(root, dir))
    .filter((f) => f.endsWith('.anvil') && f.includes(only) && !nativeOnly.has(f))
    .sort()
    .map((f) => join(root, dir, f));
}

function run(file, input) {
  const src = readFileSync(file, 'utf8');
  const name = basename(dirname(file)) + '/' + basename(file);
  const r = compileToJS(src, { file: name });
  if (!r.ok) return { error: 'did not compile:\n' + r.diagnostics.map((d) => '  ' + d.message).join('\n') };
  let out = '';
  let err = '';
  const io = nodeIO({ input: input || '', out: (s) => (out += s), err: (s) => (err += s), source: { file: name, lines: src.split('\n') } });
  const code = runJS(r.js, io);
  return { code, out, err, js: r.js };
}

const firstDiff = (a, b) => {
  const x = a.split('\n');
  const y = b.split('\n');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) return `line ${i + 1}:\n    expected: ${JSON.stringify(y[i])}\n    got:      ${JSON.stringify(x[i])}`;
  }
  return '';
};

for (const file of list('programs')) {
  const base = file.slice(0, -'.anvil'.length);
  const input = existsSync(base + '.in') ? readFileSync(base + '.in', 'utf8') : '';
  const want = readFileSync(base + '.out', 'utf8');
  const r = run(file, input);
  if (r.error) failures.push([file, r.error]);
  else if (r.code !== 0) failures.push([file, `exit ${r.code}: ${r.err}`]);
  else if (r.out !== want) failures.push([file, firstDiff(r.out, want)]);
  else passed++;
}

for (const file of list('crashes')) {
  const src = readFileSync(file, 'utf8');
  const expect = src.split('\n').filter((l) => l.startsWith('-- expect:')).map((l) => l.slice(10).trim());
  const lineWant = src.split('\n').find((l) => l.startsWith('-- line:'));
  const r = run(file, '');
  if (r.error) {
    failures.push([file, r.error]);
    continue;
  }
  const missing = expect.filter((e) => !r.err.includes(e));
  if (r.code === 0) failures.push([file, 'did not crash']);
  else if (missing.length) failures.push([file, `missing ${JSON.stringify(missing)} in:\n${r.err}`]);
  else if (lineWant && !r.err.includes(`:${lineWant.slice(8).trim()}\n`)) failures.push([file, `wrong line, wanted ${lineWant.slice(8).trim()}:\n${r.err}`]);
  else passed++;
}

for (const [file, why] of failures) console.log(`FAIL ${basename(dirname(file))}/${basename(file)}\n  ${why}\n`);
console.log(`${passed} passed, ${failures.length} failed (JavaScript backend)`);
process.exit(failures.length ? 1 : 0);
