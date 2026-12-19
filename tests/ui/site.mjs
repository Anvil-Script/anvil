// Serves the built site (_site/) as GitHub Pages does (under /anvil/), opens the playground in
// headless Firefox and drives it: run, errors while typing, input, stop,
// share links and a phone-sized screen. Run `node scripts/build-site.mjs` first.
// Usage: node tests/ui/site.mjs [out-dir]

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const site = join(dirname(fileURLToPath(import.meta.url)), '../../_site');
const outDir = process.argv[2] || '/tmp/anvil-site-shots';
mkdirSync(outDir, { recursive: true });

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2' };
const server = createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (!path.startsWith('/anvil/')) return res.writeHead(404).end();
  path = path.slice('/anvil'.length);
  if (path.endsWith('/')) path += 'index.html';
  try {
    const body = await readFile(join(site, path));
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/anvil/`;

const browser = await puppeteer.launch({ browser: 'firefox', executablePath: process.env.FIREFOX || '/usr/lib/firefox/firefox', headless: true });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const problems = [];
const failures = [];
page.on('console', (msg) => {
  if (msg.type() === 'error' || msg.type() === 'warn') problems.push(`console.${msg.type()}: ${msg.text()}`);
});
page.on('pageerror', (err) => problems.push('page error: ' + (err.message || err)));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (name) => {
  await page.screenshot({ path: `${outDir}/${name}.png` });
  console.log('saved', `${outDir}/${name}.png`);
};
const expect = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};
const status = () => page.$eval('#run-status', (el) => el.textContent);
const output = () => page.$eval('#out', (el) => el.innerText);
const waitFor = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(100);
  }
  return false;
};
const setCode = async (text) => {
  await page.$eval('textarea.code-input', (ta, text) => {
    ta.value = text;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }, text);
};
const choose = async (name) => {
  await page.select('#example', name);
  await wait(200);
};
const run = async () => {
  await page.click('#run');
  return waitFor(async () => /Finished|Stopped|Exited|Did not compile/.test(await status()));
};

await page.goto(base + 'play/', { waitUntil: 'load' });
// the first visit installs sw.js and reloads once into an isolated page
const isolated = await waitFor(() => page.evaluate(() => self.crossOriginIsolated === true).catch(() => false), 8000);
expect(isolated, 'the page becomes cross-origin isolated, so programs can wait for typed input');
await page.waitForSelector('.code-editor .ln', { timeout: 15000 });
await wait(500);
await shot('play-start');

// the first example asks for a name, typed into the output
await page.click('#run');
expect(await waitFor(() => page.$eval('#ask', (el) => !el.hidden)), 'prompt() shows an input line');
await shot('play-ask');
await page.type('#ask-line', 'Ada');
await page.keyboard.press('Enter');
expect(await waitFor(async () => (await status()).startsWith('Finished')), `hello runs to the end (${await status()})`);
const hello = await output();
expect(hello.includes("What's your name? Ada") && hello.includes('Hello, Ada!'), 'the typed line is shown after the prompt and used: ' + JSON.stringify(hello));
await shot('play-hello');

// End input gives the program the end of its input
await page.click('#run');
await waitFor(() => page.$eval('#ask', (el) => !el.hidden));
await page.click('#ask-end');
expect(await waitFor(async () => /Stopped with an error/.test(await status())), 'End input ends the input');
expect((await output()).includes('unexpected end of input'), 'and prompt() reports it');

// a mistake is reported while typing, with the line
await setCode('let n = 5\nprint(n + "a")\n');
expect(await waitFor(async () => (await page.$eval('#check-status', (el) => el.textContent)).startsWith('line 2')), 'a type error shows up while typing');
await shot('play-error');
expect(await run(), 'running a program with an error ends');
expect((await status()) === 'Did not compile', 'status says it did not compile');
expect(/error/.test(await output()), 'the error is in the output');

// a runtime error prints the report and the line
await setCode('let xs = [1, 2, 3]\nprint(xs[7])\n');
await run();
const crash = await output();
expect(crash.includes('index 7 is out of bounds') && crash.includes('main.anvil:2'), 'a runtime error shows the message and line');

// input comes from the Input box
await choose('guess');
await page.$eval('#stdin', (ta) => (ta.value = '50\n25\n75\n'));
await page.click('#run');
// three prepared guesses; the game is random, so end its input after them
await waitFor(async () => (await page.$eval('#ask', (el) => !el.hidden)) || /Finished/.test(await status()));
if (await page.$eval('#ask', (el) => !el.hidden)) await page.click('#ask-end');
await waitFor(async () => /Finished|Stopped|Exited/.test(await status()));
const guessed = await output();
await page.$eval('#stdin', (ta) => (ta.value = ''));
expect(guessed.includes('50'), 'input lines are echoed after the prompt');
await shot('play-guess');

// an endless loop can be stopped
await setCode('var n = 0\nloop\n    n += 1\n');
await page.click('#run');
await wait(1200);
expect((await page.$eval('#run-label', (el) => el.textContent)) === 'Stop', 'the run button turns into Stop');
await page.click('#run');
expect(await waitFor(async () => (await status()).startsWith('Stopped after')), 'Stop ends an endless loop');

// the animated example draws frames
await choose('life');
await page.click('#run');
await wait(1500);
const frame = await output();
expect(frame.includes('#') && frame.split('\n').length < 30, 'the animation redraws in place instead of scrolling');
await shot('play-life');
await page.click('#run');
await wait(200);

// typing ahead: the second answer is typed before the program asks for it
await setCode('let a = prompt("a? ")\nlet b = prompt("b? ")\nprint("{a}+{b}")\n');
await page.click('#run');
await waitFor(() => page.$eval('#ask', (el) => !el.hidden));
await page.type('#ask-line', 'x\ny\n');
expect(await waitFor(async () => (await output()).includes('x+y'), 5000), 'answers typed ahead are kept for the next prompt: ' + JSON.stringify(await output()));
expect((await output()).includes('a? x\nb? y'), 'each answer shows after its prompt');

// sharing puts the program in the link; opening the link brings it back
const program = 'let who = "link"\nprint("hello from a {who}")\n';
await setCode(program);
await page.click('#share');
await wait(400);
const link = page.url();
expect(link.includes('#code=z') || link.includes('#code=r'), 'Share puts the program in the address');
// leave through a blank page, so the link is opened as a fresh load
await page.goto('about:blank');
await page.goto(link, { waitUntil: 'load' });
await page.waitForSelector('.code-editor .ln');
await wait(400);
const restored = await page.$eval('textarea.code-input', (ta) => ta.value);
expect(restored === program, 'a shared link opens the same program');
await run();
expect((await output()).includes('hello from a link'), 'and it runs');

// format tidies the program
await setCode('fn add(a:int,b:int)->int=a+b\nprint(add(1,2))\n');
await page.click('#format');
await wait(200);
const formatted = await page.$eval('textarea.code-input', (ta) => ta.value);
expect(formatted.startsWith('fn add(a: int, b: int) -> int = a + b'), `Format tidies the program (${JSON.stringify(formatted.split('\n')[0])})`);

// a phone-sized screen
await page.setViewport({ width: 390, height: 844 });
await choose('fizzbuzz');
await run();
await shot('play-phone');
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
expect(overflow <= 0, `nothing sticks out sideways on a phone (${overflow}px)`);

// a program with tests shows Run tests, and the tests run
await setCode('fn add(a: int, b: int) -> int = a + b\n\ntest "adding"\n    assert add(2, 2) == 4\n    assert add(-1, 1) == 0\n');
await wait(300);
expect(await page.$eval('#run-tests', (b) => !b.hidden), 'a program with tests shows Run tests');
await page.click('#run-tests');
await waitFor(async () => /Finished|Stopped/.test(await status()));
expect(/1 test passed/.test(await output()), `and its tests pass (${JSON.stringify((await output()).trim().split('\n').pop())})`);
await shot('play-tests');

// the home page: each example links to the playground, and the playground prints
// what the card shows (examples that ask for input are left out here)
await page.setViewport({ width: 1440, height: 900 });
await page.goto(base, { waitUntil: 'load' });
expect(await page.$('a[href="play/"]') !== null, 'the home page links to the playground');
const cards = await page.$$eval('article.ex', (els) => els.map((el) => ({
  name: el.querySelector('h3').textContent,
  link: el.querySelector('.ex-links a').href,
  out: el.querySelector('.ex-out code')?.textContent ?? null,
  asks: !!el.querySelector('.ex-out .a-dim'),
})));
expect(cards.length >= 10 && cards.every((c) => c.link.includes('play/#example=' + c.name)), `every example card links to its playground page (${cards.length} cards)`);
for (const card of cards.filter((c) => c.out !== null && !c.asks)) {
  await page.goto('about:blank');
  await page.goto(card.link, { waitUntil: 'load' });
  await page.waitForSelector('.code-editor .ln');
  await wait(300);
  await run();
  const got = (await output()).trim().split('\n');
  const want = card.out.trim().split('\n');
  // long output is cut on the card, with a line saying how many more there are
  const more = /^… (\d+) more lines?$/.exec(want[want.length - 1]);
  if (more) want.pop();
  const at = want.findIndex((line, i) => line !== got[i]);
  const same = at < 0 && got.length === want.length + (more ? Number(more[1]) : 0);
  expect(same, `${card.name}: the playground prints what the home page shows` + (same ? '' : ` (line ${at + 1}: ${JSON.stringify(got[at])} vs ${JSON.stringify(want[at])}; ${got.length} vs ${want.length} lines)`));
}

// the playground shown inside the home page runs
await page.goto(base + '#try', { waitUntil: 'load' });
await wait(800);
const embed = await (await page.waitForSelector('#try iframe')).contentFrame();
await embed.waitForSelector('.code-editor .ln');
expect(await embed.$eval('html', (el) => el.classList.contains('embed')), 'the embedded playground is in embed mode');
expect(await embed.$eval('.site-header', (el) => getComputedStyle(el).display === 'none'), 'and hides its page header');
await embed.click('#run');
await waitFor(async () => (await embed.$eval('#out', (el) => el.textContent)).includes('FizzBuzz'), 8000);
expect((await embed.$eval('#out', (el) => el.textContent)).includes('14 FizzBuzz'), 'the embedded playground runs fizzbuzz');
await page.goto(base + '#language', { waitUntil: 'load' });
await wait(1200);
await shot('home-language');

for (const p of problems) console.log(p);
console.log(failures.length ? `${failures.length} failed` : 'all passed');
await browser.close();
server.close();
process.exit(failures.length || problems.length ? 1 : 0);
