// Anvil front end: source text -> diagnostics and C. No Node APIs, so the
// editor runs the very same compiler in the browser for live checking.

import { parse, AnvilError } from './parser.js';
import { check } from './checker.js';
import { generate, VERSION } from './codegen.js';

export { VERSION };

/**
 * @param {string} src
 * @param {{file?: string, emitC?: boolean, test?: boolean, program?: object}} options
 * @returns {{ok: boolean, diagnostics: Array, ast: object|null, c: string|null, ir: object|null}}
 */
export function compile(src, options = {}) {
  const file = options.file || 'program.anvil';
  let ast = options.program || null;
  if (!ast) {
    try {
      ast = parse(src);
    } catch (error) {
      if (error instanceof AnvilError) {
        return { ok: false, ast: null, ir: null, c: null, diagnostics: [syntaxDiagnostic(error)] };
      }
      throw error;
    }
  }
  let result;
  try {
    result = check(ast, { src, file, files: options.files, mode: options.test ? 'test' : options.mode || 'run' });
  } catch (error) {
    return { ok: false, ast, ir: null, c: null, diagnostics: [internalDiagnostic(error, 'checking')] };
  }
  const out = { ok: result.ok, ast, ir: result.ir, types: result.types, refs: result.refs, bindings: result.bindings, c: null, diagnostics: result.diagnostics };
  if (result.ok && options.emitC !== false) {
    try {
      out.c = generate(result.ir, { test: options.test });
    } catch (error) {
      out.ok = false;
      out.diagnostics.push(internalDiagnostic(error, 'generating C'));
    }
  }
  return out;
}

function syntaxDiagnostic(error) {
  return { severity: 'error', message: error.message, hint: error.hint, start: error.span.start, end: error.span.end, syntax: true };
}

function internalDiagnostic(error, stage) {
  return {
    severity: 'error',
    message: `internal compiler error while ${stage}: ${error.message}`,
    hint: 'this is a bug in Anvil, not in your program; please report it with the code that triggered it',
    start: 0,
    end: 0,
    internal: true,
    stack: error.stack,
  };
}

/** line and column (1-based) of an offset */
export function position(src, offset) {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset && i < src.length; i++) {
    if (src[i] === '\n') {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, col: offset - lineStart + 1, lineStart };
}

/** a diagnostic as text in the rustc style, optionally coloured */
export function formatDiagnostic(d, src, file, color = false) {
  const c = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const { line, col, lineStart } = position(src, d.start);
  let lineEnd = src.indexOf('\n', lineStart);
  if (lineEnd < 0) lineEnd = src.length;
  const text = src.slice(lineStart, lineEnd).replace(/\t/g, '    ');
  const label = d.severity === 'warning' ? c('1;33', 'warning') : c('1;31', 'error');
  const out = [];
  out.push(`${label}${c('1', ': ' + d.message)}`);
  out.push(`  ${c('2', '-->')} ${file}:${line}:${col}`);
  if (!d.internal && lineStart < src.length) {
    const gutter = String(line).length;
    const pad = ' '.repeat(gutter);
    const width = Math.max(1, Math.min(d.end, lineEnd) - d.start);
    out.push(`${pad} ${c('2', '|')}`);
    out.push(`${c('2', String(line))} ${c('2', '|')} ${text}`);
    const before = src.slice(lineStart, d.start).replace(/\t/g, '    ');
    out.push(`${pad} ${c('2', '|')} ${' '.repeat(before.length)}${c(d.severity === 'warning' ? '33' : '31', '^'.repeat(width))}`);
  }
  if (d.hint) out.push(`  ${c('1;36', 'help:')} ${d.hint}`);
  return out.join('\n');
}
