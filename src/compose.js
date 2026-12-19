// `use "other.anvil"`: pulls the declarations of another file (functions,
// types, enums, top-level `let`/`var` and tests) into the program. No Node
// APIs here: a host finds and reads files, so the CLI (src/modules.js) and
// Anvil IDE in the browser compose programs the same way.
//
// Used files are appended after the main file as if they were one long text,
// so every position stays unique; diagnostics are mapped back to their file.

import { parse, AnvilError } from './parser.js';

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

/** the `use` paths of a program, in order */
export function usesOf(program) {
  return program.body.filter((s) => s.type === 'Use').map((s) => s.path);
}

/**
 * host: {
 *   find(fromPath, spec) -> the path of the file `use spec` means, or null when there is none
 *   read(path) -> its text
 *   name(path) -> how diagnostics name it (relative to the main file)
 * }
 * Returns {program, src, files, mapDiagnostics} or {error}.
 */
export function composeProgram(file, src, host) {
  let program;
  try {
    program = parse(src);
  } catch (error) {
    if (error instanceof AnvilError) return { error: { severity: 'error', message: error.message, hint: error.hint, start: error.span.start, end: error.span.end, file, src } };
    throw error;
  }
  const mainName = host.name(file, true);
  // `own`: this file's statements, `use` lines included, for views that show one file
  if (!program.body.some((s) => s.type === 'Use')) return { program, own: program.body, src, files: [{ name: mainName, path: file, base: 0, startLine: 1 }] };

  const files = [{ name: mainName, path: file, base: 0, src, startLine: 1 }];
  let combined = src;
  const seen = new Set([file]);
  const extra = [];

  const visit = (fromFile, body) => {
    for (const stmt of body) {
      if (stmt.type !== 'Use') continue;
      const found = host.find(fromFile, stmt.path);
      if (!found) continue; // the checker says it wasn't found
      stmt.resolved = true;
      if (seen.has(found)) continue;
      seen.add(found);
      const text = host.read(found);
      const base = combined.length + 1;
      const startLine = combined.split('\n').length + 1;
      combined += '\n' + text;
      const info = { name: host.name(found, false), path: found, base, src: text, startLine };
      files.push(info);
      let used;
      try {
        used = parse(text);
      } catch (error) {
        if (error instanceof AnvilError) throw Object.assign(error, { file: info.name, fileSrc: text, filePath: found });
        throw error;
      }
      shift(used, base);
      for (const s of used.body) {
        if (!ALLOWED.has(s.type)) {
          const err = new AnvilError('a file loaded with `use` can only contain declarations', { start: s.start - base, end: s.end - base },
            'keep `fn`, `type`, `enum`, `extern`, `let`, `var` and `test` here; move statements that run into the main file');
          throw Object.assign(err, { file: info.name, fileSrc: text, filePath: found });
        }
      }
      visit(found, used.body);
      extra.push(...used.body.filter((s) => s.type !== 'Use'));
    }
  };

  try {
    visit(file, program.body);
  } catch (error) {
    if (error instanceof AnvilError) {
      return { error: { severity: 'error', message: error.message, hint: error.hint, start: error.span.start, end: error.span.end, file: error.file, src: error.fileSrc, path: error.filePath } };
    }
    throw error;
  }
  const own = program.body;
  program.body = program.body.filter((s) => !(s.type === 'Use' && s.resolved)).concat(extra);

  const shown = files.map((f) => ({ name: f.name, path: f.path, base: f.base, startLine: f.startLine }));
  /** a position in the combined text: {file (one of the returned `files`), offset in that file} */
  const locate = (offset) => {
    for (let i = files.length - 1; i >= 0; i--) if (offset >= files[i].base) return { file: shown[i], offset: offset - files[i].base };
    return { file: shown[0], offset };
  };
  const mapDiagnostics = (diagnostics) =>
    diagnostics.map((d) => {
      const at = locate(d.start);
      if (at.file === shown[0]) return d;
      const f = files[shown.indexOf(at.file)];
      return { ...d, start: at.offset, end: d.end - f.base, file: f.name, path: f.path, src: f.src };
    });
  return { program, own, src: combined, files: shown, mapDiagnostics, locate };
}
