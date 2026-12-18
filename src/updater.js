// Updates for installed releases of Anvil.
//
// Every update downloads the newest release from GitHub and checks it against
// the release's SHA256SUMS before anything changes. Then, by kind of install:
//
// - Linux (`release`): installs live in ~/.local/share/anvil/versions/<version>,
//   with ~/.local/share/anvil/current pointing at the one in use. The new
//   version is unpacked beside the others and its install.sh moves `current`.
// - macOS (`macos-app`): the new Anvil IDE.app is unpacked beside the running
//   one, its signature is checked, and it takes the old one's place.
// - Windows (`windows-installer`): the new installer runs silently; it closes
//   Anvil IDE, installs, and opens it again.
//
// The version in use keeps running until it is restarted. A git checkout is
// never touched; it is updated with `git pull`.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, readdirSync, renameSync, writeFileSync, readFileSync, realpathSync, statSync, accessSync, constants } from 'node:fs';
import { join, dirname, basename, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT } from './build.js';
import { VERSION } from './compiler.js';
import { appDir, IS_MAC, IS_WIN } from './platform.js';

export const REPO = 'Anvil-Script/anvil';
const API = () => process.env.ANVIL_UPDATE_API || `https://api.github.com/repos/${REPO}/releases/latest`;

/** the release file each kind of install updates from */
export const ASSETS = {
  release: 'anvil-linux-x86_64.tar.gz',
  'macos-app': 'anvil-macos-universal.zip',
  'windows-installer': 'anvil-windows-x86_64-setup.exe',
};
export const ASSET = ASSETS.release;

export const anvilHome = () => process.env.ANVIL_HOME || appDir('data');

const realRoot = () => {
  try {
    return realpathSync(ROOT);
  } catch {
    return ROOT;
  }
};

/** the running Anvil IDE.app, when this copy of Anvil is inside one */
const macApp = () => {
  const m = realRoot().match(/^(.*\.app)\/Contents\/Resources\/anvil$/);
  return m ? m[1] : null;
};

/** how this copy of Anvil was installed: 'release', 'macos-app', 'windows-installer', 'git' or 'manual' */
export function installKind() {
  if (IS_MAC && macApp()) return 'macos-app';
  if (IS_WIN && existsSync(join(ROOT, '..', 'Anvil IDE.exe')) && existsSync(join(ROOT, '..', 'unins000.exe'))) return 'windows-installer';
  const versions = join(anvilHome(), 'versions');
  if (existsSync(versions) && (realRoot() + sep).startsWith(realpathSync(versions) + sep)) return 'release';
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

async function download(url, onProgress) {
  const res = await fetch(url, { headers: { 'User-Agent': 'anvil-updater' }, signal: AbortSignal.timeout(600000) });
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status}): ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const chunks = [];
  let got = 0;
  for await (const chunk of res.body) {
    chunks.push(chunk);
    got += chunk.length;
    onProgress({ step: 'download', got, total });
  }
  return Buffer.concat(chunks);
}

/** downloads a release file and checks it against the release's SHA256SUMS */
async function fetchVerified(info, name, onProgress) {
  const url = info.assets[name];
  const sumsUrl = info.assets.SHA256SUMS;
  if (!url || !sumsUrl) throw new Error(`release ${info.latest} has no ${name} or SHA256SUMS`);
  const sums = await (await fetch(sumsUrl, { headers: { 'User-Agent': 'anvil-updater' }, signal: AbortSignal.timeout(30000) })).text();
  const expected = (sums.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] && p[1].replace(/^\*/, '') === name) || [])[0];
  if (!/^[0-9a-f]{64}$/.test(expected || '')) throw new Error(`SHA256SUMS has no checksum for ${name}`);
  const data = await download(url, onProgress);
  onProgress({ step: 'verify' });
  if (createHash('sha256').update(data).digest('hex') !== expected) throw new Error('the download does not match its checksum; nothing was changed');
  return data;
}

const packedVersion = (dir) => {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
  } catch {
    return '';
  }
};

function sameVersion(info, packed) {
  if (packed !== info.latest) throw new Error(`the release is tagged ${info.latest} but contains Anvil ${packed || 'of no version'}; nothing was changed`);
}

/**
 * Installs the newest release. onProgress receives {step, ...}:
 * check, download {got, total}, verify, unpack, install, done {version}.
 * Resolves to {updated, version, restarting}; `restarting` means Anvil IDE
 * is about to close and open again (Windows).
 */
export async function upgrade({ onProgress = () => {} } = {}) {
  const kind = installKind();
  if (kind === 'git') throw Object.assign(new Error(`This copy of Anvil is a git checkout. Update it with \`git pull\` in ${ROOT}.`), { code: 'GIT' });
  if (kind === 'manual') throw Object.assign(new Error('This copy of Anvil was not installed from a release, so it cannot update itself. Download the latest release from https://anvil-script.github.io/anvil/.'), { code: 'MANUAL' });
  onProgress({ step: 'check' });
  const info = await checkForUpdate();
  if (!info.newer) return { updated: false, version: info.current };
  const data = await fetchVerified(info, ASSETS[kind], onProgress);
  if (kind === 'windows-installer') return runWindowsInstaller(info, data, onProgress);
  if (kind === 'macos-app') return replaceMacApp(info, data, onProgress);
  return installLinuxRelease(info, data, onProgress);
}

async function installLinuxRelease(info, data, onProgress) {
  const home = anvilHome();
  const work = join(home, 'tmp', `update-${process.pid}-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  try {
    const tar = join(work, ASSETS.release);
    writeFileSync(tar, data);
    onProgress({ step: 'unpack' });
    const unpacked = join(work, 'unpacked');
    mkdirSync(unpacked);
    const t = spawnSync('tar', ['--no-same-owner', '-xzf', tar, '-C', unpacked], { encoding: 'utf8' });
    if (t.status !== 0) throw new Error(`could not unpack the release: ${t.stderr}`);
    const top = readdirSync(unpacked).filter((n) => statSync(join(unpacked, n)).isDirectory());
    if (top.length !== 1 || !existsSync(join(unpacked, top[0], 'install.sh'))) throw new Error('the release archive does not have the expected layout');
    sameVersion(info, packedVersion(join(unpacked, top[0])));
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

async function replaceMacApp(info, data, onProgress) {
  const app = macApp();
  const folder = dirname(app);
  try {
    accessSync(folder, constants.W_OK);
  } catch {
    throw new Error(`Anvil IDE cannot replace itself in ${folder}. Download the new version from https://anvil-script.github.io/anvil/ instead.`);
  }
  // unpacked in the same folder, so the swap is a rename on one disk
  const work = join(folder, `.anvil-update-${process.pid}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work);
  try {
    const zip = join(work, ASSETS['macos-app']);
    writeFileSync(zip, data);
    onProgress({ step: 'unpack' });
    const unzip = spawnSync('ditto', ['-x', '-k', zip, work], { encoding: 'utf8' });
    if (unzip.status !== 0) throw new Error(`could not unpack the update: ${unzip.stderr}`);
    const fresh = join(work, 'Anvil IDE.app');
    if (!existsSync(fresh)) throw new Error('the update does not contain Anvil IDE.app');
    sameVersion(info, packedVersion(join(fresh, 'Contents', 'Resources', 'anvil')));
    const check = spawnSync('codesign', ['--verify', '--deep', '--strict', fresh], { encoding: 'utf8' });
    if (check.status !== 0) throw new Error(`the update's signature is not valid; nothing was changed\n${check.stderr}`);

    onProgress({ step: 'install' });
    const old = join(work, `old-${basename(app)}`);
    renameSync(app, old);
    try {
      renameSync(fresh, app);
    } catch (error) {
      renameSync(old, app);
      throw error;
    }
    onProgress({ step: 'done', version: info.latest });
    return { updated: true, version: info.latest };
  } finally {
    // the running app keeps its open files after this
    rmSync(work, { recursive: true, force: true });
  }
}

async function runWindowsInstaller(info, data, onProgress) {
  const setup = join(tmpdir(), `anvil-${info.latest}-setup.exe`);
  writeFileSync(setup, data);
  onProgress({ step: 'install' });
  // the installer closes this server and Anvil IDE, installs, then opens Anvil IDE again
  const child = spawn(setup, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CLOSEAPPLICATIONS', '/RELAUNCH=1'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
  onProgress({ step: 'done', version: info.latest, restarting: true });
  return { updated: true, version: info.latest, restarting: true };
}

/** keeps the new version and the one before it; the one in use stays too */
function pruneVersions(home, keep) {
  const dir = join(home, 'versions');
  const inUse = realRoot();
  const all = readdirSync(dir).sort((a, b) => compareVersions(b, a));
  const keepSet = new Set([keep, ...all.filter((v) => v !== keep).slice(0, 1)]);
  for (const v of all) {
    const full = join(dir, v);
    if (keepSet.has(v) || full === inUse) continue;
    rmSync(full, { recursive: true, force: true });
  }
}
