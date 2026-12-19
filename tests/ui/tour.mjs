// Takes the website's Anvil IDE pictures (site/assets/tour-*.webp) from the
// real IDE: a small project is made in a temporary folder, the IDE opens it in
// headless Firefox, and each view is shown and photographed.
//   node tests/ui/tour.mjs
// The terminal runs a plain shell with a neutral prompt, and the project's git
// history has a made-up author, so the pictures show nothing about this machine.

import puppeteer from 'puppeteer-core';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const work = mkdtempSync(join(tmpdir(), 'anvil-tour-'));
const proj = join(work, 'inventory');
mkdirSync(join(proj, 'src'), { recursive: true });

writeFileSync(join(proj, 'anvil.toml'), '[package]\nname = "inventory"\nversion = "0.1.0"\n');
writeFileSync(join(proj, 'src/stock.anvil'), `-- stock.anvil: items and what to reorder
type Item
    name: str
    price: float
    qty: int

    fn value(self) -> float = self.price * self.qty

fn reorder(it: Item) -> int
    let target = 20
    return max(target - it.qty, 0)

fn total_value(items: [Item]) -> float
    var sum = 0.0
    for it in items
        sum += it.value()
    return sum

test "reorder fills up to 20"
    assert reorder(Item("pen", 1.0, 5)) == 15

test "nothing to order when full"
    assert reorder(Item("pen", 1.0, 30)) == 0

test "stock value"
    assert total_value([Item("cup", 2.0, 3)]) == 6.5, "2.0 × 3 is 6.0, not 6.5"
`);
const main = `-- main.anvil: stock levels for a small shop
use "stock.anvil"

let items = [
    Item("pen", 1.50, 40),
    Item("notebook", 4.20, 12),
    Item("stapler", 7.80, 3),
    Item("ink", 2.40, 0),
]

let low = items |> filter(it => it.qty < 5)
print("{low.len} items to reorder:")
for it in low
    print("  {it.name}: {it.qty} left, order {reorder(it)}")
`;
writeFileSync(join(proj, 'src/main.anvil'), main);
const git = (...args) => execFileSync('git', args, { cwd: proj, env: { ...process.env, GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.invalid', GIT_COMMITTER_NAME: 'Ada', GIT_COMMITTER_EMAIL: 'ada@example.invalid' } });
git('init', '-q', '-b', 'main');
git('add', '-A');
git('commit', '-qm', 'Stock levels and reorder amounts');
// an edit since the last commit, for the Source control picture
writeFileSync(join(proj, 'src/main.anvil'), main + '\nprint("stock value: {total_value(items):.2}")\n');

// a shell that shows only the folder's name
mkdirSync(join(work, 'bin'));
const shell = join(work, 'bin', 'bash'); // the terminal's tab is named after this file
writeFileSync(shell, "#!/bin/sh\nexec env PS1='\\W $ ' /bin/bash --norc --noprofile -i\n", { mode: 0o755 });
process.env.SHELL = shell;
process.env.HOME = work; // no history or settings from this machine in the terminal

const { startEditor } = await import('../../src/server.js');
const { url } = await startEditor({ file: join(proj, 'src/main.anvil'), open: false, port: 0 });
const browser = await puppeteer.launch({ browser: 'firefox', executablePath: process.env.FIREFOX || '/usr/lib/firefox/firefox', headless: true });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const key = async (combo) => {
  const parts = combo.split('+');
  for (const p of parts.slice(0, -1)) await page.keyboard.down(p);
  await page.keyboard.press(parts[parts.length - 1]);
  for (const p of parts.slice(0, -1).reverse()) await page.keyboard.up(p);
};
const out = join(root, 'site/assets');
const shot = async (name) => {
  await page.mouse.move(1430, 890); // no hover effects in the picture
  await wait(300);
  const png = join(work, name + '.png');
  await page.screenshot({ path: png });
  spawnSync('magick', [png, '-resize', '2400x', '-quality', '82', join(out, `tour-${name}.webp`)]);
  console.log('saved', `site/assets/tour-${name}.webp`);
};
const caret = (needle, plus = 0) => page.$eval('textarea.code-input', (ta, [n, p]) => {
  const i = ta.value.indexOf(n) + p;
  ta.focus();
  ta.setSelectionRange(i, i);
  ta.dispatchEvent(new Event('keyup'));
}, [needle, plus]);

await page.goto(url, { waitUntil: 'load' });
await page.waitForSelector('.gnode', { timeout: 15000 });
await wait(1200);

// 1. code and graph, with the Files view open
await page.click('.tree-row[data-path="src"]').catch(() => {});
await wait(400);
await shot('graph');

// 2. the debugger, stopped in total_value
await page.click('.tree-row[data-path="src/stock.anvil"]');
await wait(700);
await page.click('#tog-graph');
await wait(300);
await page.click('.code-gutter .ln[data-line="16"]');
await page.click('.tab:first-child');
await wait(500);
await page.focus('textarea.code-input');
await key('F5');
await page.waitForSelector('.debug-bar', { timeout: 15000 });
await wait(2500);
const varRow = await page.$$('.debug-var');
if (varRow[0]) await varRow[0].click();
await wait(400);
await shot('debug');
await key('Shift+F5');
await wait(600);

// 3. source control, with the changed lines marked
await page.click('.tab:first-child');
await wait(400);
await page.click('.act-btn[data-side="git"]');
await wait(1500);
await shot('git');

// 4. tests, after running them all
await page.click('.act-btn[data-side="tests"]');
await wait(1500);
await page.click('#tests-actions button');
for (let i = 0; i < 60; i++) {
  await wait(500);
  if (!(await page.$('.test-mark.running'))) break;
}
await wait(400);
await shot('tests');

// 5. a terminal running the tests
await page.click('.act-btn[data-side="files"]');
await page.focus('textarea.code-input');
await key('Control+Backquote');
await wait(1500);
await page.keyboard.type('anvil run src/main.anvil\n');
await wait(4500);
await page.keyboard.type('git --no-pager log --oneline\n');
await wait(800);
await shot('terminal');
await key('Control+Backquote');
await wait(300);

// 6. search across files, and the references to reorder
await page.click('.tab:first-child');
await wait(300);
await key('Control+Shift+f');
await wait(300);
await page.$eval('.search-input', (el) => (el.value = ''));
await page.type('.search-input', 'reorder');
await wait(1200);
await caret('order {reorder', 8);
await key('Shift+F12');
await wait(2000);
await shot('search');

console.log(problems.length ? problems.join('\n') : 'no page errors');
await browser.close();
rmSync(work, { recursive: true, force: true });
process.exit(0);
