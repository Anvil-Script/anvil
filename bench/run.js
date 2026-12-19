// Benchmarks: the same programs in Anvil, C/C++, Rust and Python.
//
//   node bench/run.js [program]
//
// Builds every version, checks that all of them print the same answer, then
// times them: whole-process wall time, rounds taken in turn across the
// languages (so background load spreads over all of them), 11 rounds for the
// compiled programs and 5 for Python. Writes bench/results.json (every time
// measured, the machine and the tool versions) and bench/results.md.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpus, totalmem, release, type } from 'node:os';
import { compile, VERSION } from '../src/compiler.js';
import { buildC, findCompiler } from '../src/build.js';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '.build');
mkdirSync(out, { recursive: true });
const ROUNDS = Number(process.env.ROUNDS || 11);
const PY_ROUNDS = Number(process.env.PY_ROUNDS || 5);
const NATIVE = ['-O3', '-march=native'];
const names = readdirSync(join(here, 'anvil')).filter((f) => f.endsWith('.anvil')).map((f) => f.replace('.anvil', '')).filter((n) => !process.argv[2] || n === process.argv[2]);

function sh(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stderr}`);
  return r;
}
const firstLine = (cmd, args) => (spawnSync(cmd, args, { encoding: 'utf8' }).stdout || '').split('\n')[0].trim();

function timeOnce(cmd, args) {
  const t = process.hrtime.bigint();
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26 });
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}`);
  return { ms, stdout: r.stdout.trim() };
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const round1 = (x) => Math.round(x * 10) / 10;

const cc = findCompiler().cc;
const programs = [];
for (const name of names) {
  const src = readFileSync(join(here, 'anvil', name + '.anvil'), 'utf8');
  const result = compile(src, { file: name + '.anvil' });
  if (!result.ok) throw new Error(`${name}.anvil doesn't compile: ${result.diagnostics.map((d) => d.message).join('; ')}`);
  const variants = [
    // like for like with C and C++: optimized for this CPU, no safety checks
    { lang: 'Anvil', build: 'anvil build --unchecked (-O3 -march=native, no checks)', cmd: buildC(result.c, { fast: true, unchecked: true }).path, args: [] },
    // what `anvil run` and `anvil build` give by default: every check on, portable code
    { lang: 'Anvil, checked', build: 'anvil build (-O3, every check on, portable)', cmd: buildC(result.c).path, args: [] },
  ];
  const cFile = existsSync(join(here, 'c', name + '.c')) ? join(here, 'c', name + '.c') : join(here, 'c', name + '.cpp');
  const cBin = join(out, name + '-c');
  const cpp = cFile.endsWith('.cpp');
  sh(cpp ? 'g++' : 'gcc', [...NATIVE, cFile, '-o', cBin]);
  variants.push({ lang: cpp ? 'C++' : 'C', build: `${cpp ? 'g++' : 'gcc'} ${NATIVE.join(' ')}`, cmd: cBin, args: [] });
  const rsBin = join(out, name + '-rs');
  sh('rustc', ['-C', 'opt-level=3', '-C', 'target-cpu=native', join(here, 'rust', name + '.rs'), '-o', rsBin]);
  variants.push({ lang: 'Rust', build: 'rustc -C opt-level=3 -C target-cpu=native', cmd: rsBin, args: [] });
  variants.push({ lang: 'Python', build: 'python3', cmd: 'python3', args: [join(here, 'python', name + '.py')], python: true });
  const line = src.split('\n')[0].replace(/^--\s*/, '');
  programs.push({ name, about: line, variants: variants.map((v) => ({ ...v, times: [] })) });
}

// one warm-up run each, which also checks the answers
for (const p of programs) {
  for (const v of p.variants) v.answer = timeOnce(v.cmd, v.args).stdout;
  const answer = p.variants[0].answer;
  for (const v of p.variants) {
    if (v.answer !== answer) throw new Error(`${p.name}: ${v.lang} printed ${JSON.stringify(v.answer)} but Anvil printed ${JSON.stringify(answer)}`);
  }
  p.answer = answer;
}

for (let r = 0; r < ROUNDS; r++) {
  for (const p of programs) {
    for (const v of p.variants) {
      if (v.python && r >= PY_ROUNDS) continue;
      v.times.push(timeOnce(v.cmd, v.args).ms);
    }
  }
  process.stdout.write(`round ${r + 1} of ${ROUNDS}\r`);
}
console.log('');

const cpu = cpus()[0];
const machine = {
  cpu: cpu ? cpu.model.trim() : 'unknown',
  threads: cpus().length,
  memoryGB: Math.round((totalmem() / 2 ** 30) * 10) / 10,
  os: `${type()} ${release()}`,
  date: new Date().toISOString().slice(0, 10),
};
const tools = {
  anvil: VERSION,
  cc: firstLine(cc, ['--version']),
  'g++': firstLine('g++', ['--version']),
  rustc: firstLine('rustc', ['--version']),
  python: firstLine('python3', ['--version']),
  node: process.version,
};
const data = {
  method: `Whole-process wall time, including starting the program. Every version printed the same answer before timing. Rounds are taken in turn across the languages; ${ROUNDS} rounds for compiled programs, ${PY_ROUNDS} for Python. The table shows the median.`,
  reproduce: 'node bench/run.js',
  machine,
  tools,
  programs: programs.map((p) => ({
    name: p.name,
    about: p.about,
    answer: p.answer,
    results: p.variants.map((v) => ({ lang: v.lang, build: v.build, median: round1(median(v.times)), min: round1(Math.min(...v.times)), max: round1(Math.max(...v.times)), times: v.times.map(round1) })),
  })),
};
writeFileSync(join(here, 'results.json'), JSON.stringify(data, null, 1) + '\n');

const langs = data.programs[0].results.map((r) => r.lang.replace(/^C$|^C\+\+$/, 'C / C++'));
let md = `# Anvil benchmarks\n\n${data.method}\n\nMachine: ${machine.cpu}, ${machine.threads} threads, ${machine.memoryGB} GB, ${machine.os}, ${machine.date}.\n\nTools: Anvil ${tools.anvil}; ${tools.cc}; ${tools.rustc}; ${tools.python}.\n\n`;
md += `| Program | ${langs.join(' | ')} |\n|---|${langs.map(() => '---:').join('|')}|\n`;
for (const p of data.programs) md += `| ${p.name} | ${p.results.map((r) => `${r.median} ms`).join(' | ')} |\n`;
md += '\nBuilds:\n\n' + data.programs[0].results.map((r) => `- ${r.lang}: \`${r.build}\``).join('\n').replace('- C:', '- C / C++:') + '\n';
md += '\nEvery time measured is in `results.json`. To measure again on your machine: `node bench/run.js`.\n';
writeFileSync(join(here, 'results.md'), md);
console.log(md);
