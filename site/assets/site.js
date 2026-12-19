// Anvil website: the download for this computer, tabs, and which part of a
// program or of the IDE tour goes with the text being read. The movement
// itself is CSS (scroll timelines); this file only sets states.

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];

// ---- the download for this computer ----

const os = /Windows/i.test(navigator.userAgent) ? 'windows' : /Mac/i.test(navigator.platform || navigator.userAgent) ? 'macos' : 'linux';
const OS_NAMES = { linux: 'Linux', macos: 'macOS', windows: 'Windows' };
const FILES = { linux: 'anvil-linux-x86_64.tar.gz', macos: 'anvil-macos-universal.dmg', windows: 'anvil-windows-x86_64-setup.exe' };
const heroDownload = $('#hero-download');
if (heroDownload) {
  heroDownload.href = `https://github.com/Anvil-Script/anvil/releases/latest/download/${FILES[os]}`;
  $('#hero-download-text').textContent = `Download for ${OS_NAMES[os]}`;
}

// ---- tabs: click or arrow keys ----

for (const list of $$('[role="tablist"]')) {
  const tabs = $$('[role="tab"]', list);
  const select = (tab, focus = false) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute('aria-controls'));
      if (panel) panel.hidden = !on;
    }
    if (focus) tab.focus();
  };
  for (const t of tabs) {
    t.addEventListener('click', () => select(t));
    t.addEventListener('keydown', (e) => {
      const i = tabs.indexOf(t);
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        select(tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length], true);
      }
    });
  }
  const mine = tabs.find((t) => t.dataset.os === os);
  if (mine) select(mine);
}

// ---- sizes and the version from the latest release ----

fetch('https://api.github.com/repos/Anvil-Script/anvil/releases/latest', { headers: { Accept: 'application/vnd.github+json' } })
  .then((r) => (r.ok ? r.json() : null))
  .then((release) => {
    if (!release) return;
    const mb = (n) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
    for (const el of $$('[data-size]')) {
      const asset = (release.assets || []).find((a) => a.name === el.dataset.size);
      if (asset) el.textContent = mb(asset.size);
    }
  })
  .catch(() => {});

// ---- reading along: steps light up their part of the picture ----

/** calls on(step) for the step crossing the middle of the screen */
function follow(steps, on) {
  if (!steps.length || !('IntersectionObserver' in window)) return;
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) on(e.target);
  }, { rootMargin: '-45% 0px -50% 0px' });
  for (const s of steps) io.observe(s);
}

const stage = $('#shop-stage');
if (stage) {
  const lines = $$('.ln', stage);
  follow($$('#program .step'), (step) => {
    for (const s of $$('#program .step')) s.classList.toggle('on', s === step);
    stage.dataset.step = step.dataset.step;
    stage.classList.add('focused');
    const range = step.dataset.lines;
    if (range === 'out') {
      for (const l of lines) l.classList.remove('lit');
      return;
    }
    const [a, b] = range.split('-').map(Number);
    for (const l of lines) {
      const n = Number(l.dataset.l);
      l.classList.toggle('lit', n >= a && n <= b);
    }
  });
}

const tour = $('#tour-stage');
if (tour) {
  follow($$('.tour-steps .step'), (step) => {
    for (const s of $$('.tour-steps .step')) s.classList.toggle('on', s === step);
    tour.dataset.step = step.dataset.step;
  });
}

// ---- the menu shows where you are ----

const links = new Map($$('.nav a[href^="#"]').map((a) => [a.getAttribute('href').slice(1), a]));
if (links.size && 'IntersectionObserver' in window) {
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      for (const a of links.values()) a.removeAttribute('aria-current');
      const a = links.get(e.target.id);
      if (a) a.setAttribute('aria-current', 'true');
    }
  }, { rootMargin: '-40% 0px -55% 0px' });
  for (const id of links.keys()) {
    const s = document.getElementById(id);
    if (s) io.observe(s);
  }
}
