// Builds the website into _site/:
//
//   node scripts/build-site.mjs
//
// It copies site/, puts the compiler and the code editor in _site/play/lib for
// the playground, and fills every <!--@name--> marker in the pages with content
// made from this repository when the site is built: benchmark results
// (bench/results.json), the output of the examples, real compiler messages,
// the programs compared with Python and C++, and the changelog. What the site
// shows is what Anvil does.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, cpSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile, formatDiagnostic } from '../src/compiler.js';
import { compileToJS, runJS } from '../src/jsrun.js';
import { highlight, escapeHTML } from '../editor/js/highlight.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, '_site');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const read = (p) => readFileSync(join(root, p), 'utf8').replace(/\r\n?/g, '\n');
const esc = escapeHTML;

rmSync(out, { recursive: true, force: true });
cpSync(join(root, 'site'), out, { recursive: true });

// ---- the playground's modules, found by following imports ----

const lib = join(out, 'play/lib');
const copied = new Set();
function copyModule(file) {
  if (copied.has(file)) return;
  copied.add(file);
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
    const spec = m[1];
    if (spec.startsWith('/src/')) copyModule(join(root, spec));
    else if (spec.startsWith('.')) copyModule(join(dirname(file), spec));
    else throw new Error(`${relative(root, file)} imports ${spec}, which the browser cannot load`);
  }
  const inSrc = file.startsWith(join(root, 'src') + '/');
  const target = inSrc ? join(lib, 'src', relative(join(root, 'src'), file)) : join(lib, 'editor', relative(join(root, 'editor/js'), file));
  mkdirSync(dirname(target), { recursive: true });
  // the IDE loads the compiler from /src/; here it sits next to the editor folder
  writeFileSync(target, text.replace(/(from\s+)(['"])\/src\//g, '$1$2../src/'));
}
copyModule(join(root, 'src/jsrun.js'));
copyModule(join(root, 'src/compiler.js'));
copyModule(join(root, 'editor/js/code-editor.js'));

// ---- highlighting: Anvil with the IDE's highlighter, Python and C++ with a small one ----

const anvil = (src) => highlight(src.replace(/\n$/, ''));
const OTHER = {
  python: { comment: /#.*/y, words: 'def return if elif else for while in not and or import from class global with as lambda pass break continue True False None is' },
  cpp: { comment: /\/\/.*|\/\*[\s\S]*?\*\//y, words: 'include int int64_t uint64_t long char const auto for while if else return struct class std vector string unordered_map map sort using namespace void bool true false static double size_t' },
};
function other(src, lang) {
  const { comment, words } = OTHER[lang];
  const kw = new Set(words.split(' '));
  let html = '';
  let i = 0;
  const text = src.replace(/\n$/, '');
  while (i < text.length) {
    comment.lastIndex = i;
    const c = comment.exec(text);
    if (c && c.index === i) {
      html += `<span class="tk-comment">${esc(c[0])}</span>`;
      i += c[0].length;
      continue;
    }
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      html += `<span class="tk-str">${esc(text.slice(i, j + 1))}</span>`;
      i = j + 1;
      continue;
    }
    const w = /[A-Za-z_#][A-Za-z0-9_]*/y;
    w.lastIndex = i;
    const m = w.exec(text);
    if (m) {
      const word = m[0].replace(/^#/, '');
      const cls = kw.has(word) ? 'tk-kw' : text[i + m[0].length] === '(' ? 'tk-fn' : null;
      html += cls ? `<span class="${cls}">${esc(m[0])}</span>` : esc(m[0]);
      i += m[0].length;
      continue;
    }
    const n = /\d[\d_.]*/y;
    n.lastIndex = i;
    const d = n.exec(text);
    if (d) {
      html += `<span class="tk-num">${esc(d[0])}</span>`;
      i += d[0].length;
      continue;
    }
    html += esc(ch);
    i++;
  }
  return html;
}

/** a terminal's colours (SGR codes) as spans */
function ansi(text) {
  let html = '';
  let open = 0;
  const cls = { 1: 'a-b', 2: 'a-dim', 31: 'a-red', 32: 'a-green', 33: 'a-yellow', 34: 'a-blue', 35: 'a-magenta', 36: 'a-cyan' };
  for (const part of text.split(/(\x1b\[[0-9;]*m)/)) {
    const m = part.match(/^\x1b\[([0-9;]*)m$/);
    if (!m) {
      html += esc(part);
      continue;
    }
    const codes = m[1].split(';').map(Number);
    if (codes.includes(0) || m[1] === '') {
      html += '</span>'.repeat(open);
      open = 0;
      continue;
    }
    html += `<span class="${codes.map((c) => cls[c]).filter(Boolean).join(' ')}">`;
    open++;
  }
  return html + '</span>'.repeat(open);
}

// ---- running programs (the JavaScript backend gives the same output as native builds) ----

function runProgram(src, file, input = '') {
  const r = compileToJS(src, { file });
  if (!r.ok) throw new Error(`${file} does not compile: ${r.diagnostics.map((d) => d.message).join('; ')}`);
  const lines = input.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  let at = 0;
  let text = '';
  const io = {
    out: (s) => (text += s),
    err: (s) => (text += s),
    // a transcript: what was typed shows after the prompt, as in a terminal
    readLine: () => {
      if (at >= lines.length) return null;
      text += `\x1b[2m${lines[at]}\x1b[0m\n`;
      return lines[at++];
    },
    args: [],
    readFile: () => '',
    writeFile: () => {},
    fileExists: () => false,
    shell: () => '',
    env: () => null,
    now: () => 0,
    mono: () => 0,
    sleep: () => {},
    size: { width: 80, height: 24 },
    color: false,
    source: { file, lines: src.split('\n') },
  };
  const code = runJS(r.js, io);
  return { text: text.replace(/\n$/, ''), code };
}

const fill = {};
fill.version = version;
fill.year = String(new Date().getFullYear());

// ---- the first program on the page ----

{
  const src = read('examples/shop.anvil');
  // one span per line, so the page can point at lines 3 to 8 while you read about them
  fill['shop-code'] = src.replace(/\n$/, '').split('\n').map((line, i) => `<span class="ln" data-l="${i + 1}"><span class="lno" aria-hidden="true">${i + 1}</span>${highlight(line) || ' '}</span>`).join('');
  fill['shop-output'] = esc(runProgram(src, 'shop.anvil').text);
  fill['shop-lines'] = String(src.trim().split('\n').length);
  // the hero's three layers: a line of Anvil, the C made from it, the program's output
  fill['hero-anvil'] = esc(src.split('\n').find((l) => l.includes('fn total')).trim());
  const c = compile(src, { file: 'shop.anvil' }).c.split('\n');
  const at = c.findIndex((l) => /^static .*_total\(/.test(l) && l.trim().endsWith('{'));
  fill['hero-c'] = esc(c.slice(at, at + 2).join('\n') + '\n}');
  fill['hero-run'] = esc('$ ./shop\n' + runProgram(src, 'shop.anvil').text.split('\n')[0]);
}

// ---- Anvil, Python and C++ side by side (the word-count benchmark) ----

const bench = JSON.parse(read('bench/results.json'));
const ms = (x) => (x >= 1000 ? `${(x / 1000).toFixed(2)} s` : `${Math.round(x)} ms`);
{
  const words = bench.programs.find((p) => p.name === 'words');
  const t = (lang) => words.results.find((r) => r.lang === lang).median;
  const block = (title, file, lang, html, time, build) => {
    const lines = read(file).trim().split('\n').filter((l) => l.trim() && !/^\s*(--|#|\/\/)/.test(l)).length;
    return `<figure class="cmp-col cmp-${lang}"><figcaption><span class="cmp-lang">${title}</span><span class="cmp-meta">${lines} lines · ${ms(time)}</span></figcaption><pre class="code"><code>${html}</code></pre><p class="cmp-build"><a href="https://github.com/Anvil-Script/anvil/blob/main/${file}"><code>${file}</code></a> · ${esc(build)}</p></figure>`;
  };
  fill.compare = [
    block('Anvil', 'bench/anvil/words.anvil', 'anvil', anvil(read('bench/anvil/words.anvil')), t('Anvil'), words.results.find((r) => r.lang === 'Anvil').build),
    block('Python', 'bench/python/words.py', 'python', other(read('bench/python/words.py'), 'python'), t('Python'), 'python3'),
    block('C++', 'bench/c/words.cpp', 'cpp', other(read('bench/c/words.cpp'), 'cpp'), t('C++'), words.results.find((r) => r.lang === 'C++').build),
  ].join('\n');
  fill['compare-about'] = esc(words.about);
  fill['compare-answer'] = esc(words.answer.split('\n').slice(0, 3).join(' · '));
}

// ---- benchmarks ----

const LANGS = ['Anvil', 'Anvil, checked', 'Rust'];
const SHAPES = ['circle', 'square', 'diamond'];
// legend swatches, drawn the same way as the marks
{
  const m = bench.machine;
  fill['bench-machine'] = esc(`${m.cpu}, ${m.threads} threads, ${m.memoryGB} GB, ${m.os}, measured ${m.date}`);
  fill['bench-tools'] = esc(Object.entries(bench.tools).map(([k, v]) => (k === 'anvil' ? `Anvil ${v}` : v)).filter((v) => !v.startsWith('v')).join(' · '));
  fill['bench-method'] = esc(bench.method);

  // the chart: time relative to C/C++ for each program, one axis, C/C++ = 1
  const rows = bench.programs.map((p) => {
    const c = p.results.find((r) => r.lang === 'C' || r.lang === 'C++');
    return { p, c, vals: LANGS.map((l) => p.results.find((r) => r.lang === l)), py: p.results.find((r) => r.lang === 'Python') };
  });
  const max = Math.max(2, ...rows.flatMap((r) => r.vals.map((v) => v.median / r.c.median)));
  const top = Math.ceil(max * 2) / 2;
  const pct = (v) => `${((v / top) * 100).toFixed(2)}%`;
  // HTML rather than SVG, so the text keeps its size at every width
  let html = `<div class="dp" role="group" style="--base:${pct(1)}" aria-label="Time of each program relative to C or C++; 1 is as fast as C or C++, lower is faster">`;
  html += '<div class="dp-grid" aria-hidden="true">';
  for (let t = 0; t <= top + 1e-9; t += 0.5) html += `<span class="dp-line${t === 1 ? ' base' : ''}" style="left:${pct(t)}"><span>${t === 1 ? '1 = C/C++' : t + '×'}</span></span>`;
  html += '</div>';
  rows.forEach((r) => {
    html += `<div class="dp-row"><span class="dp-name">${esc(r.p.name)}</span><span class="dp-track">`;
    r.vals.forEach((v, k) => {
      const rel = v.median / r.c.median;
      const tip = `${v.lang}: ${ms(v.median)}, ${rel.toFixed(2)}× the ${r.c.lang} version (${ms(r.c.median)})`;
      // the hover label opens away from the nearer edge
      const side = rel / top > 0.6 ? ' tip-l' : rel / top < 0.3 ? ' tip-r' : '';
      html += `<span class="dp-mark ${SHAPES[k]} s${k + 1}${side}" style="left:${pct(rel)}" tabindex="0" role="img" aria-label="${esc(r.p.name)}, ${esc(tip)}" data-tip="${esc(tip)}"></span>`;
    });
    html += `</span><span class="dp-py" title="Python: ${ms(r.py.median)}">Python ${(r.py.median / r.c.median).toFixed(0)}×</span></div>`;
  });
  html += '</div>';
  fill['bench-chart'] = html;
  fill['bench-legend'] = LANGS.map((l, k) => `<span class="lg"><svg viewBox="0 0 14 14" class="lg-mark s${k + 1}">${SHAPES[k] === 'circle' ? '<circle cx="7" cy="7" r="5.5"/>' : SHAPES[k] === 'square' ? '<rect x="2" y="2" width="10" height="10" rx="2"/>' : '<rect x="2.5" y="2.5" width="9" height="9" rx="1.5" transform="rotate(45 7 7)"/>'}</svg>${esc(l)}</span>`).join('') + '<span class="lg lg-line">C or C++ = 1</span>';

  // the table: every build, median and range
  const head = bench.programs[0].results.map((r) => r.lang.replace(/^C$|^C\+\+$/, 'C / C++'));
  fill['bench-table'] = `<table class="data"><caption>Median of ${bench.programs[0].results[0].times.length} runs (Python: ${bench.programs[0].results.find((r) => r.lang === 'Python').times.length}), with the fastest and slowest run</caption><thead><tr><th scope="col">Program</th>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${bench.programs
    .map((p) => `<tr><th scope="row"><span class="t-name">${esc(p.name)}</span><span class="t-about">${esc(p.about)}</span></th>${p.results.map((r) => `<td><span class="t-med">${ms(r.median)}</span><span class="t-range">${ms(r.min)} – ${ms(r.max)}</span></td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
  fill['bench-builds'] = bench.programs[0].results.map((r) => `<li><b>${esc(r.lang.replace(/^C$|^C\+\+$/, 'C / C++'))}</b>: <code>${esc(r.build)}</code></li>`).join('');
  fill['bench-answers'] = bench.programs.map((p) => `<li><b>${esc(p.name)}</b>: <code>${esc(p.answer.length > 90 ? p.answer.slice(0, 87) + '…' : p.answer)}</code></li>`).join('');
  // the summary line under the chart
  const anvilVsC = rows.map((r) => r.vals[0].median / r.c.median).sort((a, b) => a - b);
  const pyVsAnvil = rows.map((r) => r.py.median / r.vals[0].median).sort((a, b) => a - b);
  const pyVsC = rows.map((r) => r.py.median / r.c.median).sort((a, b) => a - b);
  fill['bench-py-range'] = `${Math.round(pyVsC[0])}× to ${Math.round(pyVsC[pyVsC.length - 1])}×`;
  fill['bench-summary'] = esc(`Unchecked Anvil took ${anvilVsC[0].toFixed(2)}× to ${anvilVsC[anvilVsC.length - 1].toFixed(2)}× the time of C or C++. Python took ${Math.round(pyVsAnvil[0])}× to ${Math.round(pyVsAnvil[pyVsAnvil.length - 1])}× the time of unchecked Anvil.`);
  mkdirSync(join(out, 'benchmarks'), { recursive: true });
  writeFileSync(join(out, 'benchmarks/results.json'), JSON.stringify(bench, null, 1));
}

// ---- real compiler messages ----

{
  const cases = [
    ['A value that does not change', 'let total = 0\nfor price in [3, 4, 5]\n    total += price\n'],
    ['A string where a number goes', 'fn area(w: float, h: float) -> float = w * h\n\nprint(area(2.5, "4"))\n'],
    ['A misspelt name', 'let prices = [3.5, 4.25]\nprint(prices.len, price[0])\n'],
    ['A case the match forgets', 'enum Shape\n    Circle(r: float)\n    Square(side: float)\n    Dot\n\nfn area(s: Shape) -> float\n    match s\n        Circle(r) => PI * r * r\n        Square(side) => side * side\n'],
  ];
  fill.errors = cases
    .map(([title, src]) => {
      const r = compile(src, { file: 'main.anvil', emitC: false });
      const first = r.diagnostics.find((d) => d.severity === 'error');
      if (!first) throw new Error(`the error example "${title}" compiles`);
      return `<figure class="err-case"><figcaption>${esc(title)}</figcaption><pre class="code err-src"><code>${anvil(src)}</code></pre><pre class="term err-out"><code>${ansi(formatDiagnostic(first, src, 'main.anvil', true))}</code></pre></figure>`;
    })
    .join('\n');
  // a runtime error, from running a program
  const crashSrc = 'let scores = [90, 72, 85]\nfor i in 0..=3\n    print(scores[i])\n';
  const crash = runProgram(crashSrc, 'main.anvil');
  fill['crash-code'] = anvil(crashSrc);
  fill['crash-output'] = ansi(crash.text.replace(/^(runtime error)/m, '\x1b[1;31m$1\x1b[0m'));
}

// ---- examples ----

{
  const inputs = { hello: 'Ada\n', todo: 'add buy milk\nadd write the tests\ndone 1\nlist\nquit\n' };
  const skip = { guess: 'Picks a random number, so its output changes every run.', life: 'Draws an animation in the terminal.' };
  const order = ['hello', 'fizzbuzz', 'primes', 'words', 'shop', 'bank', 'calc', 'mandelbrot', 'todo', 'guess', 'life'];
  const files = readdirSync(join(root, 'examples')).filter((f) => f.endsWith('.anvil')).map((f) => basename(f, '.anvil'));
  files.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
  fill.examples = files
    .map((name) => {
      const src = read(`examples/${name}.anvil`);
      const first = src.split('\n')[0];
      const about = first.includes(':') ? first.slice(first.indexOf(':') + 1).trim() : '';
      let output;
      if (skip[name]) output = `<p class="ex-note">${esc(skip[name])}</p>`;
      else {
        const r = runProgram(src, `${name}.anvil`, inputs[name] || '');
        const lines = r.text.split('\n');
        const shown = lines.length > 12 ? [...lines.slice(0, 11), `… ${lines.length - 11} more lines`] : lines;
        output = `<pre class="term ex-out"><code>${ansi(shown.join('\n'))}</code></pre>`;
      }
      return `<article class="ex"><header><h3>${esc(name)}</h3><span class="ex-lines">${src.trim().split('\n').length} lines</span></header><p class="ex-about">${esc(about)}</p>${output}<p class="ex-links"><a href="play/#example=${encodeURIComponent(name)}">Open in the playground</a><a href="https://github.com/Anvil-Script/anvil/blob/main/examples/${encodeURIComponent(name)}.anvil">Source</a></p></article>`;
    })
    .join('\n');
}

// ---- C libraries ----

{
  const src = 'extern "math.h"\n    link "m"\n    fn cbrt(x: float) -> float\n    fn hypot(x: c_double, y: c_double) -> c_double\n\nprint(cbrt(27.0), hypot(3.0, 4.0))\n';
  fill['extern-code'] = anvil(src);
  // a native build, when a C compiler is here (the website build has one)
  let output = '3.0 5.0';
  try {
    const { buildC } = await import('../src/build.js');
    const { spawnSync } = await import('node:child_process');
    const r = compile(src, { file: 'cmath.anvil' });
    const built = buildC(r.c, { cdeps: r.ir.cdeps });
    output = spawnSync(built.path, [], { encoding: 'utf8' }).stdout.trim() || output;
  } catch {
    // keep the output a native build printed when this page was written
  }
  fill['extern-output'] = esc(output);
}

// ---- the changelog ----

/** the little Markdown CHANGELOG.md uses */
function markdown(text) {
  // a backslash keeps the next character as text (\` is a backtick)
  const inline = (s) => esc(s)
    .replace(/\\([`*\[\]\\_])/g, (_, c) => `&#${c.charCodeAt(0)};`)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  let html = '';
  const stack = [];
  let para = [];
  const endPara = () => {
    if (para.length) html += `<p>${inline(para.join(' '))}</p>`;
    para = [];
  };
  const closeLists = (depth) => {
    while (stack.length > depth) {
      html += '</li></ul>';
      stack.pop();
    }
  };
  for (const line of text.split('\n')) {
    const item = line.match(/^(\s*)- (.*)$/);
    if (item) {
      endPara();
      const depth = item[1].length / 2 + 1;
      if (stack.length < depth) {
        html += '<ul><li>';
        stack.push(depth);
      } else {
        closeLists(depth);
        html += '</li><li>';
      }
      html += inline(item[2]);
      continue;
    }
    const heading = line.match(/^(#{1,3}) (.*)$/);
    if (heading || !line.trim()) {
      endPara();
      closeLists(0);
      if (heading) {
        const level = heading[1].length + 1;
        const id = heading[2].toLowerCase().replace(/[^a-z0-9.]+/g, '-');
        html += `<h${level} id="v-${id}">${inline(heading[2])}</h${level}>`;
      }
      continue;
    }
    if (stack.length) html += ' ' + inline(line.trim());
    else para.push(line.trim());
  }
  endPara();
  closeLists(0);
  return html;
}
{
  const text = read('CHANGELOG.md').replace(/^# Changes\n/, '');
  fill.changelog = markdown(text);
  const sections = text.split(/\n(?=## )/).filter((s) => s.startsWith('## '));
  fill['changelog-latest'] = markdown(sections.slice(0, 2).join('\n'));
}

// ---- fill the pages ----

function pages(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === 'lib' ? [] : pages(p);
    return extname(p) === '.html' ? [p] : [];
  });
}
for (const page of pages(out)) {
  const html = readFileSync(page, 'utf8').replace(/<!--@([a-z-]+)-->/g, (all, name) => {
    if (!(name in fill)) throw new Error(`${relative(out, page)} asks for <!--@${name}-->, which nothing makes`);
    return fill[name];
  });
  // stylesheet and script addresses carry a hash of the file, so a browser
  // never pairs a new page with an old cached file
  const stamped = html.replace(/((?:src|href)=")([^":]*?(?:site|play)\.(?:css|js))"/g, (all, attr, url) => {
    const file = join(dirname(page), url);
    if (!existsSync(file)) return all;
    return `${attr}${url}?v=${createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 10)}"`;
  });
  writeFileSync(page, stamped);
}

// the examples for the playground's menu
const PLAY_ORDER = ['hello', 'fizzbuzz', 'primes', 'words', 'shop', 'bank', 'calc', 'mandelbrot', 'life', 'guess', 'todo'];
writeFileSync(join(lib, 'examples.js'), `// generated by scripts/build-site.mjs\nexport const VERSION = ${JSON.stringify(version)};\nexport const EXAMPLES = ${JSON.stringify(readdirSync(join(root, 'examples')).filter((f) => f.endsWith('.anvil')).map((f) => {
  const source = read('examples/' + f);
  const first = source.split('\n')[0];
  return { name: basename(f, '.anvil'), about: first.includes(':') ? first.slice(first.indexOf(':') + 1).trim() : '', source, input: '' };
}).sort((a, b) => (PLAY_ORDER.indexOf(a.name) + 1 || 99) - (PLAY_ORDER.indexOf(b.name) + 1 || 99)), null, 1)};\n`);

console.log(`_site: ${pages(out).length} pages, ${copied.size} playground modules, Anvil ${version}`);
if (!existsSync(join(out, 'index.html'))) throw new Error('no index.html');
