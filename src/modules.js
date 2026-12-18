// `use "other.anvil"`: pulls the declarations of another file (functions,
// types, enums, top-level `let`/`var` and tests) into the program (Node only).
//
// Used files are appended after the main file as if they were one long text,
// so every position stays unique; diagnostics are mapped back to their file.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve, basename, relative } from 'node:path';
import { parse, AnvilError } from './parser.js';

/** reads a source file; Windows line ends (\r\n) become \n */
export function readSource(path) {
  return normalizeNewlines(readFileSync(path, 'utf8'));
}
export const normalizeNewlines = (text) => text.replace(/\r\n?/g, '\n');

const ALLOWED = new Set(['Fn', 'Type', 'Enum', 'Let', 'Comment', 'Use', 'Test', 'Extern']);

function shift(node, base, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) shift(item, base, seen);
    return;
  }
  if (typeof node.start === 'number') node.start += base;
  if (typeof node.end === 'number') node.end += base;
  if (typeof node.offset === 'number') node.offset += base;
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (v && typeof v === 'object') shift(v, base, seen);
  }
}

/** packages: name -> library file, for `use "name"` (from the project's dependencies) */
export function loadProgram(file, src, { packages = null } = {}) {
  let program;
  try {
    program = parse(src);
  } catch (error) {
    if (error instanceof AnvilError) return { error: { severity: 'error', message: error.message, hint: error.hint, start: error.span.start, end: error.span.end, file, src } };
    throw error;
  }
  if (!program.body.some((s) => s.type === 'Use')) return { program, src, files: [{ name: basename(file), startLine: 1 }] };

  const files = [{ name: basename(file), path: resolve(file), base: 0, src, startLine: 1 }];
  let combined = src;
  const seen = new Set([resolve(file)]);
  const extra = [];

  const visit = (fromFile, body) => {
    for (const stmt of body) {
      if (stmt.type !== 'Use') continue;
      const path = resolve(dirname(fromFile), stmt.path);
      const candidates = [path, path.endsWith('.anvil') ? null : path + '.anvil'].filter(Boolean);
      const found = (packages && packages.get(stmt.path)) || candidates.find((p) => existsSync(p));
      if (!found) continue; // the checker says it wasn't found
      stmt.resolved = true;
      if (seen.has(found)) continue;
      seen.add(found);
      const text = readSource(found);
      const base = combined.length + 1;
      const startLine = combined.split('\n').length + 1;
      combined += '\n' + text;
      const info = { name: relative(dirname(resolve(file)), found) || basename(found), path: found, base, src: text, startLine };
      files.push(info);
      let used;
      try {
        used = parse(text);
      } catch (error) {
        if (error instanceof AnvilError) throw Object.assign(error, { file: info.name, fileSrc: text });
        throw error;
      }
      shift(used, base);
      for (const s of used.body) {
        if (!ALLOWED.has(s.type)) {
          const err = new AnvilError('a file loaded with `use` can only contain declarations', { start: s.start - base, end: s.end - base },
            'keep `fn`, `type`, `enum`, `extern`, `let`, `var` and `test` here; move statements that run into the main file');
          throw Object.assign(err, { file: info.name, fileSrc: text });
        }
      }
      visit(found, used.body);
      extra.push(...used.body.filter((s) => s.type !== 'Use'));
    }
  };

  try {
    visit(resolve(file), program.body);
  } catch (error) {
    if (error instanceof AnvilError) {
      return { error: { severity: 'error', message: error.message, hint: error.hint, start: error.span.start, end: error.span.end, file: error.file, src: error.fileSrc } };
    }
    throw error;
  }
  program.body = program.body.filter((s) => !(s.type === 'Use' && s.resolved)).concat(extra);

  const mapDiagnostics = (diagnostics) =>
    diagnostics.map((d) => {
      for (let i = files.length - 1; i >= 0; i--) {
        const f = files[i];
        if (d.start >= f.base) {
          if (i === 0) return d;
          return { ...d, start: d.start - f.base, end: d.end - f.base, file: f.name, src: f.src };
        }
      }
      return d;
    });
  return { program, src: combined, files: files.map((f) => ({ name: f.name, startLine: f.startLine })), mapDiagnostics };
}
