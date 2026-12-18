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
  'release-lang': 'anvil-lang.tar.gz',
  'macos-app': 'anvil-macos-universal.zip',
  'windows-installer': 'anvil-windows-x86_64-setup.exe',
};
export const ASSET = ASSETS.release;

/** the full download has Anvil IDE (editor/); the language-only one does not */
const hasIDE = (dir) => existsSync(join(dir, 'editor', 'index.html'));

/** a version installed by this process, which takes effect when Anvil restarts */
let installedVersion = null;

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

/**
 * Compares versions the way semantic versioning does: 1 if a is newer, -1 if
 * older, 0 if equal. A pre-release comes before its release (1.0.0-rc.1 < 1.0.0).
 */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre] = String(v).replace(/^v/, '').split('+')[0].split(/-(.*)/s);
    return { core: core.split('.').map((x) => Number.parseInt(x, 10) || 0), pre: pre ? pre.split('.') : [] };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length, 3); i++) {
    const d = (x.core[i] || 0) - (y.core[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) > Number(q) ? 1 : -1;
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p > q ? 1 : -1;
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
    installed: installedVersion,
    latest,
    newer: compareVersions(latest, installedVersion || VERSION) > 0,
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
  if (!info.newer) return { updated: false, version: info.installed || info.current };
  const asset = kind === 'release' && !hasIDE(ROOT) ? ASSETS['release-lang'] : ASSETS[kind];
  const data = await fetchVerified(info, asset, onProgress);
  const warnings = [];
  const result =
    kind === 'windows-installer'
      ? await runWindowsInstaller(info, data, onProgress)
      : kind === 'macos-app'
        ? await replaceMacApp(info, data, onProgress, warnings)
        : await installLinuxRelease(info, data, onProgress, asset, warnings);
  installedVersion = info.latest;
  for (const message of warnings) onProgress({ step: 'warning', message });
  onProgress({ step: 'done', version: info.latest, restarting: !!result.restarting });
  return { ...result, warnings };
}

/** removes a folder; after a successful update a failure here is only a warning */
function tidy(path, warnings) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    warnings.push(`could not remove ${path}: ${error.message}`);
  }
}

async function installLinuxRelease(info, data, onProgress, asset, warnings) {
  const home = anvilHome();
  const work = join(home, 'tmp', `update-${process.pid}-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  try {
    const tar = join(work, asset);
    writeFileSync(tar, data);
    onProgress({ step: 'unpack' });
    const unpacked = join(work, 'unpacked');
    mkdirSync(unpacked);
    const t = spawnSync('tar', ['--no-same-owner', '-xzf', tar, '-C', unpacked], { encoding: 'utf8' });
    if (t.status !== 0) throw new Error(`could not unpack the release: ${t.stderr}`);
    const top = readdirSync(unpacked).filter((n) => statSync(join(unpacked, n)).isDirectory());
    if (top.length !== 1 || !existsSync(join(unpacked, top[0], 'install.sh'))) throw new Error('the release archive does not have the expected layout');
    sameVersion(info, packedVersion(join(unpacked, top[0])));
    // the same folder name install.sh uses: <version>, or <version>-lang without Anvil IDE
    const folder = hasIDE(join(unpacked, top[0])) ? info.latest : `${info.latest}-lang`;
    const target = join(home, 'versions', folder);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(dirname(target), { recursive: true });
    renameSync(join(unpacked, top[0]), target);

    onProgress({ step: 'install' });
    const inst = spawnSync('sh', [join(target, 'install.sh')], { encoding: 'utf8', env: { ...process.env, ANVIL_HOME: home } });
    if (inst.status !== 0) throw new Error(`install.sh failed:\n${(inst.stderr || inst.stdout).slice(-2000)}`);
    pruneVersions(home, folder, warnings);
    return { updated: true, version: info.latest };
  } finally {
    tidy(work, warnings);
  }
}

async function replaceMacApp(info, data, onProgress, warnings) {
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
    return { updated: true, version: info.latest };
  } finally {
    // the running app keeps its open files after this
    tidy(work, warnings);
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
  return { updated: true, version: info.latest, restarting: true };
}

/**
 * Keeps the new version, the newest one before it and the one running now,
 * and removes older versions of the same download (full or language-only).
 * Paths are compared after resolving links (/home may be a link, as on Fedora
 * Silverblue). Anything that can't be removed is reported as a warning.
 */
function pruneVersions(home, keep, warnings) {
  let dir;
  try {
    dir = realpathSync(join(home, 'versions'));
  } catch {
    return;
  }
  const lang = keep.endsWith('-lang');
  const versionOf = (folder) => folder.replace(/-lang$/, '');
  const same = readdirSync(dir).filter((f) => f.endsWith('-lang') === lang);
  const ordered = same.sort((a, b) => compareVersions(versionOf(b), versionOf(a)));
  const keepSet = new Set([keep, ...ordered.filter((f) => f !== keep).slice(0, 1)]);
  const running = realRoot();
  for (const folder of ordered) {
    const full = join(dir, folder);
    let real = full;
    try {
      real = realpathSync(full);
    } catch {
      // gone already
    }
    if (keepSet.has(folder) || real === running) continue;
    tidy(full, warnings);
  }
}
