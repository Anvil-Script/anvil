// Updates for installed releases of Anvil.
//
// A release install lives in ~/.local/share/anvil/versions/<version>, with
// ~/.local/share/anvil/current pointing at the one in use. An update downloads
// the newest release from GitHub, checks it against the release's SHA256SUMS,
// unpacks it beside the current version and runs its install.sh, which moves
// `current` over. The version in use keeps running until it is restarted.
// A git checkout is never touched; it is updated with `git pull`.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, readdirSync, renameSync, writeFileSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ROOT } from './build.js';
import { VERSION } from './compiler.js';

export const REPO = 'Anvil-Script/anvil';
const API = () => process.env.ANVIL_UPDATE_API || `https://api.github.com/repos/${REPO}/releases/latest`;
export const ASSET = 'anvil-linux-x86_64.tar.gz';

export const anvilHome = () => process.env.ANVIL_HOME || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'anvil');

/** how this copy of Anvil was installed: 'release', 'git' or 'manual' */
export function installKind() {
  const versions = join(anvilHome(), 'versions');
  let root = ROOT;
  try {
    root = realpathSync(ROOT);
  } catch {
    // keep the path as it is
  }
  if (existsSync(versions) && (root + sep).startsWith(realpathSync(versions) + sep)) return 'release';
  if (existsSync(join(ROOT, '.git'))) return 'git';
  return 'manual';
}

/** compares dotted versions: 1 if a is newer, -1 if older, 0 if equal */
export function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'anvil-updater' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${url}`);
  return res.json();
}

/** the newest release and whether it is newer than this copy */
export async function checkForUpdate() {
  const release = await getJson(API());
  const latest = String(release.tag_name || '').replace(/^v/, '');
  if (!latest) throw new Error('the latest release has no version tag');
  const assets = Object.fromEntries((release.assets || []).map((a) => [a.name, a.browser_download_url]));
  return {
    current: VERSION,
    latest,
    newer: compareVersions(latest, VERSION) > 0,
    notes: String(release.body || '').slice(0, 8000),
    url: release.html_url,
    kind: installKind(),
    assets,
  };
}

async function download(url, file, onProgress) {
  const res = await fetch(url, { headers: { 'User-Agent': 'anvil-updater' }, signal: AbortSignal.timeout(300000) });
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status}): ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const chunks = [];
  let got = 0;
  for await (const chunk of res.body) {
    chunks.push(chunk);
    got += chunk.length;
    if (onProgress) onProgress({ step: 'download', got, total });
  }
  const data = Buffer.concat(chunks);
  writeFileSync(file, data);
  return data;
}

/**
 * Installs the newest release. onProgress receives {step, ...}:
 * check, download {got, total}, verify, unpack, install, done {version}.
 */
export async function upgrade({ onProgress = () => {} } = {}) {
  const kind = installKind();
  if (kind === 'git') throw Object.assign(new Error(`This copy of Anvil is a git checkout. Update it with \`git pull\` in ${ROOT}.`), { code: 'GIT' });
  if (kind === 'manual') throw Object.assign(new Error('This copy of Anvil was not installed from a release, so it cannot update itself. Download the latest release and run its install.sh.'), { code: 'MANUAL' });
  onProgress({ step: 'check' });
  const info = await checkForUpdate();
  if (!info.newer) return { updated: false, version: info.current };
  const tarUrl = info.assets[ASSET];
  const sumsUrl = info.assets.SHA256SUMS;
  if (!tarUrl || !sumsUrl) throw new Error(`release ${info.latest} has no ${ASSET} or SHA256SUMS`);

  const home = anvilHome();
  const work = join(home, 'tmp', `update-${process.pid}-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  try {
    const sums = Buffer.from(await (await fetch(sumsUrl, { headers: { 'User-Agent': 'anvil-updater' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()).toString('utf8');
    const expected = (sums.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] && p[1].replace(/^\*/, '') === ASSET) || [])[0];
    if (!/^[0-9a-f]{64}$/.test(expected || '')) throw new Error(`SHA256SUMS has no checksum for ${ASSET}`);
    const tar = join(work, ASSET);
    const data = await download(tarUrl, tar, onProgress);
    onProgress({ step: 'verify' });
    const actual = createHash('sha256').update(data).digest('hex');
    if (actual !== expected) throw new Error('the download does not match its checksum; nothing was changed');

    onProgress({ step: 'unpack' });
    const unpacked = join(work, 'unpacked');
    mkdirSync(unpacked);
    const t = spawnSync('tar', ['--no-same-owner', '-xzf', tar, '-C', unpacked], { encoding: 'utf8' });
    if (t.status !== 0) throw new Error(`could not unpack the release: ${t.stderr}`);
    const top = readdirSync(unpacked).filter((n) => statSync(join(unpacked, n)).isDirectory());
    if (top.length !== 1 || !existsSync(join(unpacked, top[0], 'install.sh'))) throw new Error('the release archive does not have the expected layout');
    let packed = '';
    try {
      packed = JSON.parse(readFileSync(join(unpacked, top[0], 'package.json'), 'utf8')).version;
    } catch {
      // checked just below
    }
    if (packed !== info.latest) throw new Error(`the release is tagged ${info.latest} but contains Anvil ${packed || 'of no version'}; nothing was changed`);
    const target = join(home, 'versions', info.latest);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(dirname(target), { recursive: true });
    renameSync(join(unpacked, top[0]), target);

    onProgress({ step: 'install' });
    const inst = spawnSync('sh', [join(target, 'install.sh')], { encoding: 'utf8', env: { ...process.env, ANVIL_HOME: home } });
    if (inst.status !== 0) throw new Error(`install.sh failed:\n${(inst.stderr || inst.stdout).slice(-2000)}`);
    pruneVersions(home, info.latest);
    onProgress({ step: 'done', version: info.latest });
    return { updated: true, version: info.latest };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** keeps the new version and the one before it; the one in use stays too */
function pruneVersions(home, keep) {
  const dir = join(home, 'versions');
  const inUse = (() => {
    try {
      return realpathSync(ROOT);
    } catch {
      return '';
    }
  })();
  const all = readdirSync(dir).sort((a, b) => compareVersions(b, a));
  const keepSet = new Set([keep, ...all.filter((v) => v !== keep).slice(0, 1)]);
  for (const v of all) {
    const full = join(dir, v);
    if (keepSet.has(v) || full === inUse) continue;
    rmSync(full, { recursive: true, force: true });
  }
}
