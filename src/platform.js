// What differs between Linux, macOS and Windows: where Anvil keeps its
// files, what programs are called, and how to open a web page.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';

/** a program's file name: `name.exe` on Windows */
export const exe = (name) => (IS_WIN ? `${name}.exe` : name);

/** folders for settings, caches and installed data; Linux keeps its XDG folders */
export function appDir(kind) {
  const home = homedir();
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const roaming = process.env.APPDATA || join(home, 'AppData', 'Roaming');
    return { config: join(roaming, 'Anvil'), cache: join(local, 'Anvil', 'cache'), data: join(local, 'Anvil') }[kind];
  }
  if (IS_MAC) {
    return { config: join(home, 'Library', 'Application Support', 'Anvil'), cache: join(home, 'Library', 'Caches', 'Anvil'), data: join(home, 'Library', 'Application Support', 'Anvil') }[kind];
  }
  const xdg = { config: process.env.XDG_CONFIG_HOME || join(home, '.config'), cache: process.env.XDG_CACHE_HOME || join(home, '.cache'), data: process.env.XDG_DATA_HOME || join(home, '.local', 'share') };
  return join(xdg[kind], 'anvil');
}

/** opens a URL in the default browser */
export function openUrl(url) {
  const [cmd, args] = IS_WIN ? ['cmd', ['/c', 'start', '""', url]] : IS_MAC ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** how to get a C compiler on this system */
export function compilerHelp() {
  if (IS_MAC) return "Anvil needs Apple's Command Line Tools for its C compiler. Install them with `xcode-select --install`.";
  if (IS_WIN) return 'Anvil needs a C compiler. The Anvil installer includes one; otherwise install LLVM-MinGW or MSYS2 and put its bin folder on PATH.';
  return 'No C compiler found. Anvil needs gcc or clang: on Arch run `sudo pacman -S gcc`, on Debian or Ubuntu `sudo apt install gcc`.';
}
