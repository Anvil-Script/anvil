// The `anvil` command.

import { readFileSync, writeFileSync, existsSync, copyFileSync, chmodSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { compile, formatDiagnostic, VERSION } from './compiler.js';
import { parse } from './parser.js';
import { print } from './printer.js';
import { buildC, compilerInfo, ROOT } from './build.js';
import { loadProgram } from './modules.js';

const isTTY = process.stderr.isTTY && !process.env.NO_COLOR;
const outTTY = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text, tty = isTTY) => (tty ? `\x1b[${code}m${text}\x1b[0m` : text);

/** the logo in block characters, with `>_` in an inverted box */
export function logo(tty = outTTY) {
  const B = (n) => (tty ? `\x1b[7m${' '.repeat(n)}\x1b[27m` : '█'.repeat(n));
  const prompt = tty ? '\x1b[7m \x1b[1m>_\x1b[22m' + ' '.repeat(15) + '\x1b[27m' : '█>_' + '█'.repeat(15);
  return [
    `      ${B(18)}`,
    ` ▀███ ${prompt} █▄`,
    `   ▀█ ${B(18)} ██▀▀`,
    `     ${' '}${B(18)} ▀`,
    '          ▄▄▄▄▄▄▄▄▄▄',
    '          ██████████',
    '         ▄██████████▄',
    '    ▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄',
    '    ██████████████████████',
  ];
}

function help() {
  const art = logo();
  const side = ['', paint('1', `Anvil ${VERSION}`, outTTY), 'A readable, statically typed language', 'compiled to native code.'];
  const lines = art.map((row, i) => (side[i] ? row.padEnd(row.length + Math.max(0, 34 - visible(row))) + side[i] : row));
  const head = (t) => paint('1;4', t, outTTY);
  const cmd = (c, d) => `  ${paint('1', c.padEnd(22), outTTY)}${d}`;
  console.log(lines.join('\n'));
  console.log(`
${head('Usage:')} anvil <command> [options] <file.anvil>

${head('Commands:')}
${cmd('run <file>', 'Compile and run a program (`anvil <file>` also works)')}
${cmd('build <file>', 'Compile to a standalone executable')}
${cmd('check <file>', 'Type-check without building')}
${cmd('test <file>', 'Run the `test` blocks in a file')}
${cmd('fmt <file>', 'Format a file in place')}
${cmd('edit [file]', 'Open the visual editor')}
${cmd('new <name>', 'Create <name>.anvil from a template')}
${cmd('c <file>', 'Print the generated C')}
${cmd('version', 'Show version information')}

${head('Options:')}
${cmd('--release', 'Optimize for this machine and drop overflow checks (build, run)')}
${cmd('-o, --out <path>', 'Output path (build)')}
${cmd('--check', 'Report files that would change, without writing (fmt)')}
${cmd('--time', 'Report check, build and run times (run)')}

Language guide: ${join(ROOT, 'docs', 'guide.md')}`);
}

function visible(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, '').length;
}

function fail(message, code = 1) {
  console.error(`${paint('1;31', 'error')}${paint('1', ': ' + message)}`);
  process.exit(code);
}

function readSource(file) {
  if (!file) fail('missing file argument\n\nUsage: anvil <command> <file.anvil>');
  if (!existsSync(file)) {
    const withExt = file.endsWith('.anvil') ? null : file + '.anvil';
    if (withExt && existsSync(withExt)) return { file: withExt, src: readFileSync(withExt, 'utf8') };
    fail(`no such file: ${file}`);
  }
  return { file, src: readFileSync(file, 'utf8') };
}

function report(diagnostics, src, file, { warnings = true } = {}) {
  let errors = 0;
  for (const d of diagnostics) {
    if (d.severity === 'warning' && !warnings) continue;
    if (d.severity === 'error') errors++;
    const where = d.file || file;
    const text = d.src !== undefined ? d.src : src;
    console.error(formatDiagnostic(d, text, where, isTTY) + '\n');
  }
  if (errors) {
    console.error(`${paint('1;31', 'error')}${paint('1', `: could not compile \`${basename(file)}\` due to ${errors === 1 ? 'the previous error' : `${errors} previous errors`}`)}`);
  }
  return errors;
}

/** parse, follow `use`, check and generate C; exits on mistakes */
function frontEnd(file, src, opts = {}) {
  const loaded = loadProgram(file, src);
  if (loaded.error) {
    report([loaded.error], loaded.error.src ?? src, loaded.error.file || file);
    process.exit(1);
  }
  const result = compile(loaded.src, { file: basename(file), files: loaded.files, program: loaded.program, test: opts.test, emitC: opts.emitC });
  const diagnostics = loaded.mapDiagnostics ? loaded.mapDiagnostics(result.diagnostics) : result.diagnostics;
  if (!result.ok) {
    report(diagnostics, src, file);
    process.exit(1);
  }
  if (opts.warnings !== false) report(diagnostics.filter((d) => d.severity === 'warning'), src, file);
  return result;
}

function build(c, opts) {
  try {
    return buildC(c, opts);
  } catch (error) {
    fail(error.message);
  }
}

/** flags anywhere; for `run`, everything after the file is passed to the program */
function parseFlags(args, { forward = false } = {}) {
  const flags = { fast: false, out: null, time: false, check: false, debug: false, rest: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flags.rest.length && flags.passThrough) {
      flags.rest.push(a);
      continue;
    }
    if (a === '--release' || a === '--fast') flags.fast = true;
    else if (a === '--time') flags.time = true;
    else if (a === '--check') flags.check = true;
    else if (a === '--debug') flags.debug = true;
    else if (a === '-o' || a === '--out') flags.out = args[++i];
    else if (a === '--') flags.passThrough = true;
    else {
      flags.rest.push(a);
      if (forward && flags.rest.length === 1) flags.passThrough = true;
    }
  }
  return flags;
}

function run(args) {
  const flags = parseFlags(args, { forward: true });
  const { file, src } = readSource(flags.rest[0]);
  const t0 = Date.now();
  const result = frontEnd(file, src);
  const t1 = Date.now();
  const built = build(result.c, { fast: flags.fast, debug: flags.debug, cdeps: result.ir.cdeps });
  const t2 = Date.now();
  const child = spawnSync(built.path, flags.rest.slice(1), { stdio: 'inherit' });
  const t3 = Date.now();
  if (flags.time) {
    console.error(paint('2', `\n[check ${t1 - t0} ms · build ${built.cached ? 'cached' : t2 - t1 + ' ms'} · run ${t3 - t2} ms]`));
  }
  if (child.error) fail(`could not start the program: ${child.error.message}`);
  if (child.signal === 'SIGSEGV') fail('the program crashed with a segmentation fault; this is a bug in Anvil, please report it');
  process.exit(child.status ?? 1);
}

function buildCommand(args) {
  const flags = parseFlags(args);
  const { file, src } = readSource(flags.rest[0]);
  const result = frontEnd(file, src);
  const built = build(result.c, { fast: flags.fast, debug: flags.debug, noCache: true, cdeps: result.ir.cdeps });
  const out = flags.out || join(dirname(file), basename(file, extname(file)));
  copyFileSync(built.path, out);
  chmodSync(out, 0o755);
  console.error(`${paint('1;32', '    Finished')} ${flags.fast ? 'release' : 'debug'} build: ${out}`);
}

function checkCommand(args) {
  const flags = parseFlags(args);
  const { file, src } = readSource(flags.rest[0]);
  const loaded = loadProgram(file, src);
  if (loaded.error) {
    report([loaded.error], loaded.error.src ?? src, loaded.error.file || file);
    process.exit(1);
  }
  const result = compile(loaded.src, { file: basename(file), files: loaded.files, program: loaded.program, emitC: false });
  const diagnostics = loaded.mapDiagnostics ? loaded.mapDiagnostics(result.diagnostics) : result.diagnostics;
  const errors = report(diagnostics, src, file);
  if (!errors) console.error(`${paint('1;32', '    Finished')} ${file}: no errors`);
  process.exit(errors ? 1 : 0);
}

function cCommand(args) {
  const flags = parseFlags(args);
  const { file, src } = readSource(flags.rest[0]);
  const result = frontEnd(file, src, { warnings: false });
  process.stdout.write(result.c);
}

function fmtCommand(args) {
  const flags = parseFlags(args);
  const { file, src } = readSource(flags.rest[0]);
  let ast;
  try {
    ast = parse(src);
  } catch (error) {
    report([{ severity: 'error', message: error.message, hint: error.hint, start: error.span.start, end: error.span.end }], src, file);
    process.exit(1);
  }
  const tidy = print(ast);
  if (flags.check) {
    if (tidy === src) console.error(`${paint('1;32', '    Finished')} ${file} is formatted`);
    else {
      console.error(`${file} is not formatted`);
      process.exit(1);
    }
    return;
  }
  if (tidy !== src) {
    writeFileSync(file, tidy);
    console.error(`${paint('1;32', '   Formatted')} ${file}`);
  } else console.error(`${paint('1;32', '    Finished')} ${file} is formatted`);
}

function testCommand(args) {
  const flags = parseFlags(args);
  const { file, src } = readSource(flags.rest[0]);
  const result = frontEnd(file, src, { test: true });
  if (!result.ir.tests.length) fail(`no tests found in ${file}\n\nA test looks like:\n\n    test "adding works"\n        assert 1 + 1 == 2`);
  const built = build(result.c, { cdeps: result.ir.cdeps });
  const child = spawnSync(built.path, [], { stdio: 'inherit' });
  process.exit(child.status ?? 1);
}

const TEMPLATE = `-- %FILE%.anvil
-- Run with: anvil run %FILE%.anvil

fn greet(name: str) -> str = "Hello, {name}!"

let name = prompt("What's your name? ").trim()
print(greet(if name.is_empty then "world" else name))

test "greet"
    assert greet("Ada") == "Hello, Ada!"
`;

function newCommand(args) {
  const name = (args[0] || 'hello').replace(/\.anvil$/, '');
  const file = name + '.anvil';
  if (existsSync(file)) fail(`${file} already exists`);
  writeFileSync(file, TEMPLATE.replaceAll('%FILE%', basename(name)));
  console.error(`${paint('1;32', '     Created')} ${file} (run it with \`anvil run ${file}\`)`);
}

function version() {
  const info = compilerInfo();
  console.log(`Anvil ${VERSION}`);
  console.log(`C compiler: ${info.cc ? info.version : 'none found'}`);
  console.log(`Garbage collector: ${info.gc ? 'Boehm GC' : 'none (memory is never freed)'}`);
  console.log(`Node: ${process.version}`);
}

async function editCommand(args) {
  const { startEditor } = await import('./server.js');
  const flags = parseFlags(args);
  await startEditor({ file: flags.rest[0] ? resolve(flags.rest[0]) : null, open: !process.env.ANVIL_NO_OPEN });
}

export async function main(argv) {
  const [command, ...args] = argv;
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      help();
      return;
    case 'run': return run(args);
    case 'build': return buildCommand(args);
    case 'check': return checkCommand(args);
    case 'c': return cCommand(args);
    case 'fmt': return fmtCommand(args);
    case 'test': return testCommand(args);
    case 'new': return newCommand(args);
    case 'edit':
    case 'editor':
      return editCommand(args);
    case 'version':
    case '--version':
    case '-v':
      return version();
    default:
      if (command.endsWith('.anvil') || existsSync(command + '.anvil')) return run([command, ...args]);
      fail(`unknown command \`${command}\`; see \`anvil help\``);
  }
}
