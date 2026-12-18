// Opens the Anvil editor in headless Firefox, reports page errors, and saves
// screenshots. Usage: node tests/ui/shot.mjs <file.anvil> <out-dir> [script.mjs]
// An optional script module exports `default async (page, helpers) => {}` to
// drive the page (click, type, drag) before more screenshots.

import puppeteer from 'puppeteer-core';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { startEditor } from '../../src/server.js';

const [file, outDir = '/tmp/anvil-shots', scriptPath] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const { url, server } = await startEditor({ file: file ? resolve(file) : null, open: false, port: 0 });

const browser = await puppeteer.launch({
  browser: 'firefox',
  executablePath: process.env.FIREFOX || '/usr/lib/firefox/firefox',
  headless: true,
  args: ['--width=1440', '--height=900'],
});
const page = await browser.newPage();
await page.setViewport({ width: Number(process.env.W || 1440), height: Number(process.env.H || 900) });
const problems = [];
page.on('console', (msg) => {
  if (msg.type() === 'error' || msg.type() === 'warn') problems.push(`console.${msg.type()}: ${msg.text()}`);
});
page.on('pageerror', (err) => problems.push('page error: ' + (err.stack || err.message || err)));

await page.goto(url, { waitUntil: 'load' });
await page.waitForSelector('.gnode', { timeout: 15000 }).catch(() => problems.push('no graph nodes rendered'));
await new Promise((r) => setTimeout(r, 600));

const helpers = {
  shot: async (name) => {
    const path = `${outDir}/${name}.png`;
    await page.screenshot({ path });
    console.log('saved', path);
  },
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  /** drag from one point to another with real pointer events */
  drag: async (from, to, steps = 12) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
    }
    await page.mouse.up();
  },
  center: async (selector) => {
    const box = await page.$eval(selector, (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, h: r.height };
    });
    return box;
  },
};

await helpers.shot('01-start');
if (scriptPath) {
  const mod = await import(resolve(scriptPath));
  await mod.default(page, helpers);
}
console.log(problems.length ? 'PROBLEMS:\n' + problems.join('\n') : 'no page errors');
await browser.close();
server.close();
process.exit(0);
