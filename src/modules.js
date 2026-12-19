// Reading Anvil source files in Node, and `use` with files on disk
// (src/compose.js does the composing).

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve, basename, relative, sep } from 'node:path';
import { composeProgram } from './compose.js';

/** reads a source file; Windows line ends (\r\n) become \n */
export function readSource(path) {
  return normalizeNewlines(readFileSync(path, 'utf8'));
}
export const normalizeNewlines = (text) => text.replace(/\r\n?/g, '\n');

/** packages: name -> library file, for `use "name"` (from the project's dependencies) */
export function loadProgram(file, src, { packages = null } = {}) {
  const main = resolve(file);
  return composeProgram(main, src, {
    find(fromFile, spec) {
      if (packages && packages.get(spec)) return packages.get(spec);
      const path = resolve(dirname(fromFile), spec);
      return [path, path.endsWith('.anvil') ? null : path + '.anvil'].filter(Boolean).find((p) => existsSync(p)) || null;
    },
    read: (path) => readSource(path),
    // written with / on every system, as `use` paths are in the code
    name: (path, isMain) => (isMain ? basename(file) : (relative(dirname(main), path) || basename(path)).split(sep).join('/')),
  });
}
