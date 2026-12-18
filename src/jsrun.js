// Runs an Anvil program compiled to JavaScript. No Node APIs here: the
// playground's Web Worker uses this file as it is. src/jsnode.js gives it
// the Node versions of input, files and the shell.

import { compile } from './compiler.js';
import { generateJS } from './jsgen.js';
import { createRuntime, AnvCrash, AnvExit } from './jsruntime.js';

/**
 * Compiles Anvil source to JavaScript.
 * @returns {{ok: boolean, diagnostics: Array, js: string|null, ir: object|null}}
 */
export function compileToJS(src, options = {}) {
  const r = compile(src, { ...options, emitC: false });
  if (!r.ok) return { ok: false, diagnostics: r.diagnostics, js: null, ir: r.ir };
  try {
    return { ok: true, diagnostics: r.diagnostics, js: generateJS(r.ir, options), ir: r.ir };
  } catch (error) {
    const message = /extern block/.test(error.message) ? error.message : `internal compiler error while generating JavaScript: ${error.message}`;
    return { ok: false, diagnostics: [...r.diagnostics, { severity: 'error', message, start: 0, end: 0, internal: true }], js: null, ir: r.ir };
  }
}

/**
 * Runs compiled JavaScript. `io` is described at the top of jsruntime.js;
 * `hooks` ({line, enter, leave}) are for the debugger.
 * @returns {number} the exit code: 0, 1 after a runtime error, or exit()'s code
 */
export function runJS(js, io, hooks = {}) {
  const R = createRuntime(io);
  const noop = () => {};
  let program;
  try {
    program = new Function('R', '$dbg', '$enter', '$leave', js);
  } catch (error) {
    io.err(`internal compiler error: the generated JavaScript does not parse: ${error.message}\n`);
    return 70;
  }
  try {
    program(R, hooks.line || noop, hooks.enter || noop, hooks.leave || noop);
    R.flush();
    return 0;
  } catch (error) {
    if (error instanceof AnvExit) {
      R.flush();
      return error.code;
    }
    if (error instanceof AnvCrash) {
      R.report(error.line, error.message);
      return 1;
    }
    if (error instanceof RangeError && /call stack/i.test(error.message)) {
      R.report(hooks.lastLine ? hooks.lastLine() : 0, 'stack overflow: the recursion is too deep');
      return 1;
    }
    if (hooks.stopped && hooks.stopped(error)) {
      R.flush();
      return 130;
    }
    R.flush();
    io.err(`internal error: ${error && error.message}\n`);
    return 70;
  }
}
