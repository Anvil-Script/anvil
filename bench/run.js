// Benchmarks: the same programs in Anvil, Python, C/C++ and Rust.
// `node bench/run.js` builds everything, checks every language prints the same
// answer, times each (best of 3) and writes bench/results.md.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../src/compiler.js';
import { buildC } from '../src/build.js';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '.build');
mkdirSync(out, { recursive: true });
const ROUNDS = Number(process.env.ROUNDS || 3);
const names = readdirSync(join(here, 'anvil')).filter((f) => f.endsWith('.anvil')).map((f) => f.replace('.anvil', '')).filter((n) => !process.argv[2] || n === process.argv[2]);

function sh(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stderr}`);
  return r;
}

function time(cmd, args) {
  let best = Infinity;
  let stdout = '';
  for (let i = 0; i < ROUNDS; i++) {
    const t = process.hrtime.bigint();
    const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26 });
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}`);
    stdout = r.stdout.trim();
    best = Math.min(best, ms);
  }
  return { ms: best, stdout };
}

const rows = [];
for (const name of names) {
  const variants = [];
  const src = readFileSync(join(here, 'anvil', name + '.anvil'), 'utf8');
  const result = compile(src, { file: name + '.anvil' });
  if (!result.ok) throw new Error(`${name}.anvil doesn't compile: ${result.diagnostics.map((d) => d.message).join('; ')}`);
  // compared like for like with C: no safety checks, as in a C or Rust program
  variants.push({ lang: 'Anvil', cmd: buildC(result.c, { fast: true, unchecked: true }).path, args: [] });
  variants.push({ lang: 'Anvil (checked)', cmd: buildC(result.c).path, args: [] });
  const cFile = existsSync(join(here, 'c', name + '.c')) ? join(here, 'c', name + '.c') : join(here, 'c', name + '.cpp');
  const cBin = join(out, name + '-c');
  if (cFile.endsWith('.cpp')) sh('g++', ['-O2', cFile, '-o', cBin]);
  else sh('gcc', ['-O2', cFile, '-o', cBin]);
  variants.push({ lang: cFile.endsWith('.cpp') ? 'C++ (g++ -O2)' : 'C (gcc -O2)', cmd: cBin, args: [] });
  const rsBin = join(out, name + '-rs');
  sh('rustc', ['-O', join(here, 'rust', name + '.rs'), '-o', rsBin]);
  variants.push({ lang: 'Rust (-O)', cmd: rsBin, args: [] });
  variants.push({ lang: 'Python 3', cmd: 'python3', args: [join(here, 'python', name + '.py')] });

  const results = variants.map((v) => ({ ...v, ...time(v.cmd, v.args) }));
  const answer = results[0].stdout;
  for (const r of results) {
    if (r.stdout !== answer) throw new Error(`${name}: ${r.lang} printed ${JSON.stringify(r.stdout)} but Anvil printed ${JSON.stringify(answer)}`);
  }
  rows.push({ name, answer, results });
  console.log(`${name.padEnd(11)} ${results.map((r) => `${r.lang} ${r.ms.toFixed(0)} ms`).join(' · ')}`);
}

const langs = rows[0].results.map((r) => (r.lang.startsWith('C') ? 'C / C++ (-O2)' : r.lang));
let md = `# Anvil benchmarks\n\nBest of ${ROUNDS} runs on this machine (${spawnSync('sh', ['-c', "grep -m1 'model name' /proc/cpuinfo | cut -d: -f2"], { encoding: 'utf8' }).stdout.trim()}). Every language printed the same answer.\n\n`;
md += `| Program | ${langs.join(' | ')} | Anvil vs Python |\n|---|${langs.map(() => '---:').join('|')}|---:|\n`;
for (const row of rows) {
  const anvil = row.results[0].ms;
  const py = row.results.find((r) => r.lang.startsWith('Python')).ms;
  md += `| ${row.name} | ${row.results.map((r) => `${r.ms.toFixed(0)} ms`).join(' | ')} | ${(py / anvil).toFixed(0)}× faster |\n`;
}
md += `\n\`Anvil\` is built with \`--unchecked\`: no bounds, overflow, none or division checks, like the C and C++ programs (Rust keeps its bounds checks), and tuned for this CPU with -O3 -march=native. \`Anvil (checked)\` is the default build (-O3, portable), with every safety check on.\n`;
writeFileSync(join(here, 'results.md'), md);
console.log('\n' + md);
