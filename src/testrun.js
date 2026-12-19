// Runs the tests of a file for Anvil IDE: built once, then run test by test
// as far as needed. A failing test stops its program, so the run carries on
// from the next one (ANVIL_TEST_FROM); ANVIL_TEST_ONLY runs a single test.

import { spawn } from 'node:child_process';
import { basename, dirname } from 'node:path';
import { compile } from './compiler.js';
import { buildC } from './build.js';
import { loadProgram } from './modules.js';

const TIMEOUT = 30_000;

function runOnce(path, env, cwd, timeout) {
  return new Promise((ok) => {
    const child = spawn(path, [], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeout);
    child.on('close', (code) => {
      clearTimeout(timer);
      ok({ code, out, err, timedOut });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      ok({ code: -1, out, err: error.message, timedOut: false });
    });
  });
}

/**
 * file: the absolute path of the file whose tests run; source: its text (unsaved changes included).
 * only: {path, name} runs one test. Returns {ok, tests: [{name, path, line, status, message, ms}]}
 * or {ok: false, diagnostics} when the program does not compile.
 */
export async function runTests({ file, source, packages = null, only = null, timeout = TIMEOUT }) {
  const loaded = loadProgram(file, source, { packages });
  if (loaded.error) return { ok: false, diagnostics: [loaded.error] };
  const r = compile(loaded.src, { file: basename(file), files: loaded.files, program: loaded.program, test: true });
  const diagnostics = loaded.mapDiagnostics ? loaded.mapDiagnostics(r.diagnostics) : r.diagnostics;
  if (!r.ok) return { ok: false, diagnostics: diagnostics.map((d) => ({ severity: d.severity, message: d.message, hint: d.hint, start: d.start, end: d.end, file: d.file || null, path: d.path || null })) };

  // each test: the file it is written in, and its line there
  const where = (line) => {
    let f = loaded.files[0];
    for (const x of loaded.files) if (line >= x.startLine) f = x;
    return { path: f.path || file, line: line - f.startLine + 1 };
  };
  const tests = r.ir.tests.map((t, i) => ({ index: i, name: t.name, ...where(t.line), status: 'pending', message: null }));
  if (!tests.length) return { ok: true, tests: [] };
  const onlyIndex = only ? tests.findIndex((t) => t.name === only.name && (!only.path || t.path === only.path)) : -1;
  if (only && onlyIndex < 0) return { ok: true, tests: [] };

  const built = buildC(r.c, { cdeps: r.ir.cdeps });
  const cwd = dirname(file);
  let from = 0;
  for (;;) {
    const env = { ...process.env, NO_COLOR: '1', ANVIL_TEST_FROM: String(from) };
    if (onlyIndex >= 0) env.ANVIL_TEST_ONLY = String(onlyIndex);
    const started = Date.now();
    const res = await runOnce(built.path, env, cwd, timeout);
    const ms = Date.now() - started;
    const ran = onlyIndex >= 0 ? [onlyIndex] : tests.slice(from).map((t) => t.index);
    // every "test NAME ... ok" line is a test that passed, in order
    const passed = res.out.split('\n').filter((l) => /^test .* \.\.\. ok$/.test(l)).length;
    for (let k = 0; k < passed && k < ran.length; k++) {
      tests[ran[k]].status = 'pass';
      tests[ran[k]].ms = ms;
    }
    if (res.code === 0) break;
    const failed = ran[passed];
    if (failed === undefined) break;
    const t = tests[failed];
    t.status = 'fail';
    t.ms = ms;
    if (res.timedOut) t.message = `did not finish in ${Math.round(timeout / 1000)} s`;
    else {
      const first = res.err.split('\n').find((l) => l.startsWith('runtime error: ')) || res.err.split('\n').find(Boolean) || `exited with code ${res.code}`;
      t.message = first.replace(/^runtime error: /, '');
      const at = res.err.match(/-->\s*(.+):(\d+)\s*$/m);
      if (at) t.at = { file: at[1], line: Number(at[2]) };
    }
    t.output = (res.out.split('\n').slice(passed).join('\n') + res.err).trim();
    if (onlyIndex >= 0) break;
    from = failed + 1;
    if (from >= tests.length) break;
  }
  for (const t of tests) if (t.status === 'pending' && (onlyIndex < 0 || t.index === onlyIndex)) t.status = 'skipped';
  return { ok: true, tests: onlyIndex >= 0 ? [tests[onlyIndex]] : tests };
}
