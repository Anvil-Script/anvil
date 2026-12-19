// Pictures of the built site (_site/), section by section, at a desktop and a
// phone size: node tests/ui/site-shots.mjs [out-dir] [width] [height] [page]
// REDUCE=1 asks for reduced motion, as the system setting does.
import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const site = join(dirname(fileURLToPath(import.meta.url)), '../../_site');
const [outDir = '/tmp/anvil-site', W = '1440', H = '900', page0 = ''] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json' };
const server = createServer(async (req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (!p.startsWith('/anvil/')) return res.writeHead(404).end();
  p = p.slice(6);
  if (p.endsWith('/')) p += 'index.html';
  try {
    res.writeHead(200, { 'content-type': TYPES[extname(p)] || 'application/octet-stream' }).end(await readFile(join(site, p)));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await puppeteer.launch({
  browser: 'firefox', executablePath: '/usr/lib/firefox/firefox', headless: true,
  extraPrefsFirefox: process.env.REDUCE ? { 'ui.prefersReducedMotion': 1 } : {},
});
const page = await browser.newPage();
await page.setViewport({ width: Number(W), height: Number(H) });
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/api.github.com/.test(m.text()) && problems.push(m.text()));
await page.goto(`http://127.0.0.1:${server.address().port}/anvil/${page0}`, { waitUntil: 'load' });
await new Promise((r) => setTimeout(r, 800));
const targets = page0 ? [null] : ['top', 'program', 'program+1', 'program+2', 'compare', 'speed', 'errors', 'c', 'editors', 'ide', 'ide+1', 'limits', 'try', 'examples', 'download', 'changes'];
for (const t of targets) {
  if (t) {
    const [id, extra] = t.split('+');
    await page.evaluate(([id, extra]) => {
      const el = id === 'top' ? document.body : document.getElementById(id);
      const y = id === 'top' ? 0 : el.getBoundingClientRect().top + scrollY - 70 + (extra ? Number(extra) * innerHeight * 0.8 : 0);
      scrollTo({ top: y, behavior: 'instant' });
    }, [id, extra]);
    await new Promise((r) => setTimeout(r, 700));
  }
  await page.screenshot({ path: join(outDir, `${W}${process.env.REDUCE ? '-still' : ''}-${(t || page0.replace(/\W/g, '') || 'page').replace('+', '-')}.png`), fullPage: !t });
}
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
console.log('reduced motion', await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches));
console.log('overflow', overflow, 'height', await page.evaluate(() => document.documentElement.scrollHeight));
console.log(problems.length ? problems.join('\n') : 'no page errors');
await browser.close();
server.close();
