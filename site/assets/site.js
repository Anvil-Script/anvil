// Anvil website: scroll effects, the hero terminal, code examples, the
// benchmark charts and release details from GitHub. No dependencies.

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const still = document.documentElement.classList.contains('still');
const REPO = 'Anvil-Script/anvil';

// ---- reveal on scroll ----

const revealer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    e.target.classList.add('in');
    revealer.unobserve(e.target);
  }
}, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
for (const el of $$('.reveal, .wordmark')) revealer.observe(el);

// ---- header: progress line, border, current section ----

const header = $('.site-header');
const progress = $('.progress');
const shot = $('.shot');
let ticking = false;
function onScroll() {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(() => {
    ticking = false;
    const doc = document.documentElement;
    const max = doc.scrollHeight - doc.clientHeight;
    progress.style.transform = `scaleX(${max > 0 ? doc.scrollTop / max : 0})`;
    header.classList.toggle('scrolled', doc.scrollTop > 8);
    tiltShot();
  });
}
addEventListener('scroll', onScroll, { passive: true });
addEventListener('resize', onScroll);

const navLinks = new Map($$('.nav a[href^="#"]').map((a) => [a.getAttribute('href').slice(1), a]));
const sections = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const link = navLinks.get(e.target.id);
    if (link) link.setAttribute('aria-current', String(e.isIntersecting));
  }
}, { rootMargin: '-45% 0px -50% 0px' });
for (const id of navLinks.keys()) {
  const el = document.getElementById(id);
  if (el) sections.observe(el);
}

// the screenshot tilts back and flattens as it scrolls into view
function tiltShot() {
  if (still || !shot) return;
  const r = shot.getBoundingClientRect();
  const p = Math.min(1, Math.max(0, (innerHeight - r.top) / (innerHeight * 0.8)));
  const e = 1 - Math.pow(1 - p, 3);
  shot.style.transform = `rotateX(${(1 - e) * 18}deg) scale(${0.9 + 0.1 * e})`;
  shot.style.opacity = String(0.35 + 0.65 * e);
}
onScroll();

// ---- hero: a soft light that follows the pointer ----

const hero = $('.hero');
const spot = $('.hero-spot');
if (!still && hero && matchMedia('(pointer: fine)').matches) {
  hero.addEventListener('pointermove', (e) => {
    const r = hero.getBoundingClientRect();
    spot.style.setProperty('--mx', `${e.clientX - r.left}px`);
    spot.style.setProperty('--my', `${e.clientY - r.top}px`);
  });
}

// ---- hero terminal: types a short session, then starts over ----

const SESSION = [
  ['cmd', 'anvil run shop.anvil'],
  ['out', '2 items, 8.33'],
  ['cmd', 'anvil build --release shop.anvil'],
  ['out', '    Finished release build: shop'],
  ['cmd', './shop'],
  ['out', '2 items, 8.33'],
];
const termBody = $('.term-body');
if (termBody && !still) runTerminal(termBody);

async function runTerminal(body) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let visible = false;
  let wake = null;
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    if (visible && wake) wake();
  }).observe(body);
  const whenVisible = () => (visible ? Promise.resolve() : new Promise((r) => (wake = r)));
  const span = (cls, text) => {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;
    return s;
  };
  const cursor = span('cursor', '');
  for (;;) {
    body.replaceChildren();
    await sleep(500);
    for (const [kind, text] of SESSION) {
      await whenVisible();
      if (kind === 'cmd') {
        if (body.childNodes.length) body.append('\n');
        body.append(span('p', '$'), ' ');
        const typed = document.createTextNode('');
        body.append(typed, cursor);
        await sleep(380);
        for (const ch of text) {
          typed.data += ch;
          await sleep(34 + Math.random() * 42);
        }
        await sleep(420);
        cursor.remove();
      } else {
        body.append('\n', span('o', text));
        await sleep(650);
      }
    }
    body.append('\n', span('p', '$'), ' ', cursor);
    await sleep(5200);
  }
}

// ---- code examples: highlighting and tabs ----

const KEYWORDS = new Set('let var fn type enum match if else then for in while loop break continue return test assert extern link pkg use and or not is self true false none as by'.split(' '));
const TYPES = new Set('int float str bool cptr'.split(' '));
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function highlight(src) {
  const re = /(--[^\n]*)|("(?:[^"\\\n]|\\.)*")|([A-Za-z_]\w*)|([\s\S])/g;
  let out = '';
  let m;
  while ((m = re.exec(src))) {
    if (m[1]) out += `<span class="c">${escapeHtml(m[1])}</span>`;
    else if (m[2]) out += `<span class="s">${escapeHtml(m[2])}</span>`;
    else if (m[3]) {
      const w = m[3];
      if (KEYWORDS.has(w)) out += `<span class="k">${w}</span>`;
      else if (TYPES.has(w) || w.startsWith('c_') || /^[A-Z]/.test(w)) out += `<span class="t">${w}</span>`;
      else out += w;
    } else out += escapeHtml(m[4]);
  }
  return out;
}
for (const pre of $$('pre.src')) pre.innerHTML = highlight(pre.textContent);

// examples that run in a browser get a link that opens them in the playground
async function playgroundLink(source) {
  const bytes = new TextEncoder().encode(source);
  let packed = 'r';
  let data = bytes;
  if (typeof CompressionStream === 'function') {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
      data = new Uint8Array(await new Response(stream).arrayBuffer());
      packed = 'z';
    } catch {}
  }
  let text = '';
  for (let i = 0; i < data.length; i += 0x8000) text += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return `play/#code=${packed}${btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}
for (const code of $$('.code')) {
  const pre = $('pre.src', code);
  const bar = $('.code-bar', code);
  if (!pre || !bar || /^extern /m.test(pre.textContent)) continue;
  const command = bar.lastElementChild;
  playgroundLink(pre.textContent + '\n').then((href) => {
    const link = document.createElement('a');
    link.className = 'try';
    link.href = href;
    link.textContent = /^test /m.test(pre.textContent) ? 'Open in the playground' : 'Run in the playground';
    link.title = command.textContent;
    command.replaceWith(link);
  });
}

// a row of tabs: click or arrow keys, with a sliding indicator; returns select(tab)
function setupTabs(tablist) {
  const tabs = $$('[role="tab"]', tablist);
  const ind = $('.tab-ind', tablist);
  const placeIndicator = (tab) => {
    if (!ind || !tab.offsetWidth) return;
    ind.style.width = `${tab.offsetWidth}px`;
    ind.style.transform = `translateX(${tab.offsetLeft}px)`;
  };
  const select = (tab, focus) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute('aria-controls'));
      panel.hidden = !on;
      if (on) {
        panel.classList.remove('enter');
        void panel.offsetWidth; // restart the entry animation
        panel.classList.add('enter');
      }
    }
    placeIndicator(tab);
    if (focus) tab.focus();
  };
  tablist.addEventListener('click', (e) => {
    const tab = e.target.closest('[role="tab"]');
    if (tab) select(tab, false);
  });
  tablist.addEventListener('keydown', (e) => {
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    select(tabs[(next + tabs.length) % tabs.length], true);
  });
  const current = () => tabs.find((t) => t.getAttribute('aria-selected') === 'true');
  // the indicator needs the tab's real width, which needs the web font
  (document.fonts ? document.fonts.ready : Promise.resolve()).then(() => placeIndicator(current()));
  addEventListener('resize', () => placeIndicator(current()));
  // a row that was hidden by the reveal animation measures 0 wide until it shows
  new IntersectionObserver(() => placeIndicator(current())).observe(tablist);
  return (tab) => select(tab, false);
}
const tabRows = new Map($$('[role="tablist"]').map((list) => [list, setupTabs(list)]));

// ---- copy buttons ----

for (const b of $$('[data-copy]')) {
  b.addEventListener('click', async () => {
    const text = document.getElementById(b.dataset.copy).textContent;
    try {
      await navigator.clipboard.writeText(text);
      b.textContent = 'Copied';
    } catch {
      b.textContent = 'Select and copy';
    }
    setTimeout(() => (b.textContent = 'Copy'), 1600);
  });
}

// ---- benchmarks ----

// measured by bench/run.js (best of nine); see bench/results.md
// anvil: --unchecked; checked: the default build with every check on
const RESULTS = [
  { id: 'logs', group: 'real', title: 'Log analysis', desc: 'Write 400,000 web server log lines, parse them and total the traffic per endpoint.', anvil: 188, checked: 206, c: 225, cLabel: 'C++', rust: 271, python: 1171 },
  { id: 'orders', group: 'real', title: 'Sales report', desc: 'Build 300,000 order records, total the revenue per customer and rank them.', anvil: 27, checked: 28, c: 17, cLabel: 'C++', rust: 16, python: 521 },
  { id: 'words', group: 'real', title: 'Word counting', desc: 'Count 2 million words in a hash map.', anvil: 181, checked: 184, c: 96, cLabel: 'C++', rust: 155, python: 1226 },
  { id: 'nbody', group: 'real', title: 'Physics simulation', desc: 'Move the Sun and four planets through 300,000 time steps.', anvil: 18, checked: 23, c: 22, cLabel: 'C', rust: 17, python: 2153 },
  { id: 'mandelbrot', group: 'classic', title: 'Mandelbrot', desc: 'Total iterations over a 600 × 400 grid.', anvil: 40, checked: 41, c: 41, cLabel: 'C', rust: 42, python: 4791 },
  { id: 'sieve', group: 'classic', title: 'Prime sieve', desc: 'Count the primes below five million.', anvil: 12, checked: 12, c: 12, cLabel: 'C', rust: 12, python: 1079 },
  { id: 'collatz', group: 'classic', title: 'Collatz', desc: 'The longest Collatz chain below 300,000.', anvil: 55, checked: 74, c: 43, cLabel: 'C', rust: 35, python: 5346 },
  { id: 'fib', group: 'classic', title: 'Recursion', desc: 'Naive recursive Fibonacci.', anvil: 4, checked: 1, c: 5, cLabel: 'C', rust: 8, python: 304 },
];
let checksOn = false;
const anvilMs = (r) => (checksOn ? r.checked : r.anvil);
const fmt = (ms) => `${ms.toLocaleString('en-US')} ms`;
const ratio = (a, b) => `${a / b >= 10 ? Math.round(a / b) : (a / b).toFixed(1)}×`;
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const tip = $('#tip');
function showTip(e, html) {
  tip.innerHTML = html;
  tip.style.opacity = '1';
  tip.style.left = `${Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8)}px`;
  tip.style.top = `${e.clientY - tip.offsetHeight - 12}px`;
}
const hideTip = () => (tip.style.opacity = '0');

const charts = [];
for (const r of RESULTS) {
  const box = el('div', 'chart reveal');
  box.append(el('h3', '', r.title), el('p', 'desc', r.desc));
  const rows = [
    { key: 'anvil', name: 'Anvil', ms: () => anvilMs(r) },
    { key: 'c', name: r.cLabel, ms: () => r.c },
    { key: 'rust', name: 'Rust', ms: () => r.rust },
  ].map((x) => {
    const row = el('div', 'row' + (x.key === 'anvil' ? ' anvil' : ''));
    const fill = el('div', 'fill');
    const track = el('div', 'track');
    const ms = el('span', 'ms');
    track.append(fill);
    row.append(el('span', 'name', x.name), track, ms);
    row.addEventListener('mousemove', (e) => {
      const v = x.ms();
      const a = anvilMs(r);
      const rel = x.key === 'anvil' ? `<br>checks ${checksOn ? 'on' : 'off'}` : `<br>${v < a ? `${ratio(a, v)} faster than Anvil` : v > a ? `${ratio(v, a)} slower than Anvil` : 'same as Anvil'}`;
      showTip(e, `<b>${x.name}</b> · ${fmt(v)}${rel}`);
    });
    row.addEventListener('mouseleave', hideTip);
    box.append(row);
    return { ...x, fill, msEl: ms };
  });
  // Python is far off the scale of the compiled languages, so it is shown as a number
  const py = el('div', 'row python');
  py.append(el('span', 'name', 'Python 3'), el('div', 'track'), el('span', 'ms', fmt(r.python)));
  py.addEventListener('mousemove', (e) => showTip(e, `<b>Python 3</b> · ${fmt(r.python)}<br>${ratio(r.python, anvilMs(r))} slower than Anvil, off this scale`));
  py.addEventListener('mouseleave', hideTip);
  box.append(py);
  $(r.group === 'real' ? '#charts-real' : '#charts-classic').append(box);
  revealer.observe(box);
  charts.push({ r, box, rows, shown: false });
}

function drawCharts() {
  for (const c of charts) {
    const max = Math.max(...c.rows.map((x) => x.ms()));
    for (const x of c.rows) {
      x.msEl.textContent = fmt(x.ms());
      x.fill.style.width = c.shown ? `${(x.ms() / max) * 100}%` : '0';
    }
  }
}
const chartObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const c = charts.find((x) => x.box === e.target);
    c.shown = true;
    c.box.classList.add('shown');
    chartObserver.unobserve(e.target);
    setTimeout(drawCharts, still ? 0 : 120);
  }
}, { threshold: 0.35 });
for (const c of charts) chartObserver.observe(c.box);
drawCharts();

// headline figures, counted up from the data rather than typed in
function countTo(node, parts, suffix) {
  const done = () => (node.textContent = parts.map((p) => p.v.toFixed(p.dp)).join('–') + suffix);
  if (still) return done();
  const from = parts.map((p) => Number.parseFloat(node.dataset[`v${parts.indexOf(p)}`] || 0));
  parts.forEach((p, i) => (node.dataset[`v${i}`] = p.v));
  const t0 = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - t0) / 900);
    const e = 1 - Math.pow(1 - k, 3);
    node.textContent = parts.map((p, i) => (from[i] + (p.v - from[i]) * e).toFixed(p.dp)).join('–') + suffix;
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
let statsShown = false;
function drawStats() {
  if (!statsShown) return;
  // fixed to the build without checks: some checked timings (1 ms) are too small to divide by
  const vsPython = RESULTS.map((r) => r.python / r.anvil);
  const vsC = RESULTS.map((r) => r.anvil / r.c);
  const checks = Math.max(...RESULTS.map((r) => r.checked / r.anvil));
  countTo($('#stat-python'), [{ v: Math.floor(Math.min(...vsPython)), dp: 0 }, { v: Math.round(Math.max(...vsPython)), dp: 0 }], '×');
  countTo($('#stat-c'), [{ v: Math.min(...vsC), dp: 1 }, { v: Math.max(...vsC), dp: 1 }], '×');
  countTo($('#stat-checks'), [{ v: checks, dp: 1 }], '×');
}
new IntersectionObserver((entries, obs) => {
  if (!entries[0].isIntersecting) return;
  statsShown = true;
  obs.disconnect();
  drawStats();
}, { threshold: 0.4 }).observe($('.stats'));

for (const b of $$('.seg-btn')) {
  b.addEventListener('click', () => {
    checksOn = b.dataset.checks === 'on';
    for (const x of $$('.seg-btn')) x.setAttribute('aria-pressed', String(x === b));
    $('#checks-note').innerHTML = checksOn
      ? 'The default build: bounds, overflow, <code>none</code> and division checks on, each reporting its line.'
      : 'Built with <code>--unchecked</code>, without safety checks, like the C programs.';
    drawCharts();
  });
}

const table = $('#table');
const headRow = table.createTHead().insertRow();
for (const h of ['Program', 'Anvil, checks off', 'Anvil, checks on', 'C / C++ (-O2)', 'Rust (-O)', 'Python 3']) headRow.append(el('th', '', h));
const tbody = table.createTBody();
for (const r of RESULTS) {
  const tr = tbody.insertRow();
  for (const v of [r.title, fmt(r.anvil), fmt(r.checked), `${fmt(r.c)} (${r.cLabel})`, fmt(r.rust), fmt(r.python)]) tr.append(el('td', '', v));
}

// ---- downloads: details of the latest release, and the next steps ----

// the visitor's system picks the download tab and the hero button
const OS_FILES = { linux: 'anvil-linux-x86_64.tar.gz', macos: 'anvil-macos-universal.dmg', windows: 'anvil-windows-x86_64-setup.exe' };
const OS_NAMES = { linux: 'Linux', macos: 'macOS', windows: 'Windows' };
const ua = navigator.userAgent;
const os = /Windows/.test(ua) ? 'windows' : /Macintosh|Mac OS X/.test(ua) ? 'macos' : 'linux';
const osTabs = $('.os-tabs');
if (osTabs) tabRows.get(osTabs)($(`#os-${os}`));

const heroDownload = $('#hero-download');
if (heroDownload) {
  heroDownload.href = `https://github.com/${REPO}/releases/latest/download/${OS_FILES[os]}`;
  $('#hero-download-text').textContent = `Download for ${OS_NAMES[os]}`;
  heroDownload.addEventListener('click', () => {
    // the download starts; show how to install it
    setTimeout(() => {
      const steps = $(`#dl-${os} .steps`);
      steps.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'center' });
      steps.classList.remove('flash');
      void steps.offsetWidth;
      steps.classList.add('flash');
    }, 250);
  });
}

fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
  .then((release) => {
    const version = String(release.tag_name || '').replace(/^v/, '');
    if (version) for (const n of $$('[data-version]')) n.textContent = version;
    if (release.published_at) {
      $('[data-date]').textContent = new Date(release.published_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
      $('[data-date-wrap]').hidden = false;
    }
    const sizes = Object.fromEntries((release.assets || []).map((a) => [a.name, a.size]));
    for (const n of $$('[data-size]')) {
      const size = sizes[n.dataset.size];
      if (!size) continue;
      n.textContent = size >= 1e6 ? `${(size / 1e6).toFixed(1)} MB` : `${Math.round(size / 1e3)} KB`;
      n.closest('[data-size-wrap]').hidden = false;
    }
  })
  .catch(() => {
    // the page keeps the version it was published with
  });
