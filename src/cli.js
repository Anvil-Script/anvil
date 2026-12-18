// The `anvil` command.

import { readFileSync, writeFileSync, existsSync, copyFileSync, chmodSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { IS_WIN, exe } from './platform.js';
import { compile, formatDiagnostic, VERSION } from './compiler.js';
import { parse } from './parser.js';
import { print } from './printer.js';
import { buildC, compilerInfo, ROOT } from './build.js';
import { loadProgram, readSource as readSourceFile } from './modules.js';
import { findProject, initProject, fetchDependencies, mergeCDeps, saveManifest, gitUrl, isDirectory, MANIFEST } from './project.js';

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
${head('Usage:')} anvil <command> [options] [file.anvil]
       Inside a project (anvil.toml), the file defaults to its entry.

${head('Commands:')}
${cmd('run <file>', 'Compile and run a program (`anvil <file>` also works)')}
${cmd('build <file>', 'Compile to a standalone executable')}
${cmd('check <file>', 'Type-check without building')}
${cmd('test <file>', 'Run the `test` blocks in a file')}
${cmd('fmt <file>', 'Format a file in place')}
${cmd('edit [file|folder]', 'Open Anvil IDE')}
${cmd('new <name>', 'Create <name>.anvil from a template')}
${cmd('init [dir]', 'Create a project with anvil.toml')}
${cmd('add <source>', 'Add a dependency (git URL, owner/repo or folder)')}
${cmd('remove <name>', 'Remove a dependency')}
${cmd('fetch', 'Download dependencies (pinned in anvil.lock)')}
${cmd('update', 'Move dependencies to their newest commits')}
${cmd('c <file>', 'Print the generated C')}
${cmd('lsp', 'Run the language server (for editors)')}
${cmd('upgrade [--check]', 'Update Anvil itself to the newest release')}
${cmd('version', 'Show version information')}

${head('Options:')}
${cmd('--release', 'Optimize for this machine and drop overflow checks (build, run)')}
${cmd('--unchecked', 'Like --release, and also drop bounds, none and division checks (build, run)')}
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

/** the file to work on: the one named, or the entry of the project around us */
function readSource(file) {
  let project = null;
  try {
    project = findProject(file ? dirname(resolve(file)) : process.cwd());
  } catch (error) {
    fail(error.message);
  }
  if (!file) {
    if (!project) fail(`missing file argument, and no ${MANIFEST} here\n\nUsage: anvil <command> <file.anvil>, or inside a project made with \`anvil init\``);
    if (!existsSync(project.entry)) fail(`the project's entry file does not exist: ${project.entry}`);
    return { file: project.entry, src: readSourceFile(project.entry), project };
  }
  if (!existsSync(file)) {
    const withExt = file.endsWith('.anvil') ? null : file + '.anvil';
    if (withExt && existsSync(withExt)) return { file: withExt, src: readSourceFile(withExt), project };
    fail(`no such file: ${file}`);
  }
  return { file, src: readSourceFile(file), project };
}

/** read a program and everything it uses, fetching the project's packages first */
function loadAll(file, src, project) {
  let packages = null;
  if (project) {
    try {
      packages = fetchDependencies(project, { log: (m) => console.error(`${paint('1;32', '    Fetching')} ${m.replace(/^Fetching /, '')}`) });
    } catch (error) {
      fail(error.message);
    }
  }
  const loaded = loadProgram(file, src, { packages });
  if (loaded.error) {
    report([loaded.error], loaded.error.src ?? src, loaded.error.file || file);
    process.exit(1);
  }
  return loaded;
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
function frontEnd(file, src, opts = {}, project = null) {
  const loaded = loadAll(file, src, project);
  const result = compile(loaded.src, { file: basename(file), files: loaded.files, program: loaded.program, test: opts.test, emitC: opts.emitC });
  if (result.ir) result.ir.cdeps = mergeCDeps(result.ir.cdeps, project);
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
  const flags = { fast: false, unchecked: false, out: null, time: false, check: false, debug: false, rest: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flags.rest.length && flags.passThrough) {
      flags.rest.push(a);
      continue;
    }
    if (a === '--release' || a === '--fast') flags.fast = true;
    else if (a === '--unchecked') flags.fast = flags.unchecked = true;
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
  const { file, src, project } = readSource(flags.rest[0]);
  const t0 = Date.now();
  const result = frontEnd(file, src, {}, project);
  const t1 = Date.now();
  const built = build(result.c, { fast: flags.fast, unchecked: flags.unchecked, debug: flags.debug, cdeps: result.ir.cdeps });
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
  const { file, src, project } = readSource(flags.rest[0]);
  const result = frontEnd(file, src, {}, project);
  const built = build(result.c, { fast: flags.fast, unchecked: flags.unchecked, debug: flags.debug, noCache: true, cdeps: result.ir.cdeps });
  let out = flags.out;
  if (!out && project && resolve(file) === project.entry) {
    // a project's program goes to target/debug/<name> or target/release/<name>
    const dir = join(project.root, 'target', flags.fast ? 'release' : 'debug');
    mkdirSync(dir, { recursive: true });
    out = join(dir, exe(project.name));
  }
  out = out || join(dirname(file), exe(basename(file, extname(file))));
  if (IS_WIN && !extname(out)) out += '.exe';
  copyFileSync(built.path, out);
  chmodSync(out, 0o755);
  console.error(`${paint('1;32', '    Finished')} ${flags.fast ? 'release' : 'debug'} build: ${out}`);
}

function checkCommand(args) {
  const flags = parseFlags(args);
  const { file, src, project } = readSource(flags.rest[0]);
  const loaded = loadAll(file, src, project);
  const result = compile(loaded.src, { file: basename(file), files: loaded.files, program: loaded.program, emitC: false });
  const diagnostics = loaded.mapDiagnostics ? loaded.mapDiagnostics(result.diagnostics) : result.diagnostics;
  const errors = report(diagnostics, src, file);
  if (!errors) console.error(`${paint('1;32', '    Finished')} ${file}: no errors`);
  process.exit(errors ? 1 : 0);
}

function cCommand(args) {
  const flags = parseFlags(args);
  const { file, src, project } = readSource(flags.rest[0]);
  const result = frontEnd(file, src, { warnings: false }, project);
  process.stdout.write(result.c);
}

function fmtCommand(args) {
  const flags = parseFlags(args);
  if (!flags.rest[0]) {
    // in a project: every .anvil file it owns
    const project = findProject();
    if (!project) fail(`missing file argument, and no ${MANIFEST} here`);
    let bad = 0;
    for (const f of anvilFiles(project.root)) bad += formatFile(f, readSourceFile(f), flags) ? 0 : 1;
    process.exit(bad && flags.check ? 1 : 0);
  }
  const { file, src } = readSource(flags.rest[0]);
  if (!formatFile(file, src, flags) && flags.check) process.exit(1);
}

function anvilFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'target' || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...anvilFiles(p));
    else if (e.name.endsWith('.anvil')) out.push(p);
  }
  return out;
}

/** returns whether the file is (now) formatted */
function formatFile(file, src, flags) {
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
    else console.error(`${file} is not formatted`);
    return tidy === src;
  }
  if (tidy !== src) {
    writeFileSync(file, tidy);
    console.error(`${paint('1;32', '   Formatted')} ${file}`);
  } else console.error(`${paint('1;32', '    Finished')} ${file} is formatted`);
  return true;
}

function testCommand(args) {
  const flags = parseFlags(args);
  const { file, src, project } = readSource(flags.rest[0]);
  const result = frontEnd(file, src, { test: true }, project);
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

function initCommand(args) {
  const target = args[0] || '.';
  const dir = resolve(target);
  const name = basename(dir).replace(/[^A-Za-z0-9_-]/g, '-');
  try {
    initProject(dir, /^[A-Za-z]/.test(name) ? name : 'app-' + name);
  } catch (error) {
    fail(error.message);
  }
  console.error(`${paint('1;32', '     Created')} project \`${name}\` in ${dir}`);
  console.error(`             run it with: ${target === '.' ? '' : `cd ${target} && `}anvil run`);
}

function needProject() {
  const project = findProject();
  if (!project) fail(`no ${MANIFEST} here; create a project with \`anvil init\``);
  return project;
}

function addCommand(args) {
  const project = needProject();
  const opts = { tag: null, branch: null, rev: null, name: null };
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (['--tag', '--branch', '--rev', '--name'].includes(args[i])) opts[args[i].slice(2)] = args[++i];
    else rest.push(args[i]);
  }
  const spec = rest[0];
  if (!spec) fail('usage: anvil add <git-url | owner/repo | ./local/folder> [--name n] [--tag t | --branch b | --rev commit]');
  const local = spec.startsWith('.') || isAbsolute(spec) || isDirectory(resolve(spec));
  const name = opts.name || basename(spec.replace(/\.git$/, '').replace(/\/$/, '')).replace(/^anvil-/, '');
  const dep = local ? { path: spec } : { git: gitUrl(spec) };
  for (const k of ['tag', 'branch', 'rev']) if (opts[k]) dep[k] = opts[k];
  project.manifest.dependencies = { ...(project.manifest.dependencies || {}), [name]: dep };
  saveManifest(project);
  try {
    fetchDependencies(project, { log: (m) => console.error(`${paint('1;32', '    Fetching')} ${m.replace(/^Fetching /, '')}`) });
  } catch (error) {
    fail(error.message);
  }
  console.error(`${paint('1;32', '       Added')} ${name}; use it with \`use "${name}"\``);
}

function removeCommand(args) {
  const project = needProject();
  const name = args[0];
  if (!name || !project.manifest.dependencies || !(name in project.manifest.dependencies)) fail(`no dependency named \`${name ?? ''}\``);
  delete project.manifest.dependencies[name];
  saveManifest(project);
  console.error(`${paint('1;32', '     Removed')} ${name}`);
}

function fetchCommand(update) {
  const project = needProject();
  try {
    const packages = fetchDependencies(project, { update, log: (m) => console.error(`${paint('1;32', '    Fetching')} ${m.replace(/^Fetching /, '')}`) });
    console.error(`${paint('1;32', '    Finished')} ${packages.size} package${packages.size === 1 ? '' : 's'} ready`);
  } catch (error) {
    fail(error.message);
  }
}

function version() {
  const info = compilerInfo();
  console.log(`Anvil ${VERSION}`);
  console.log(`C compiler: ${info.cc ? info.version : 'none found'}`);
  console.log(`Garbage collector: ${info.gc ? 'Boehm GC' : 'none (memory is never freed)'}`);
  console.log(`Node: ${process.version}`);
}

async function upgradeCommand(args) {
  const { checkForUpdate, upgrade } = await import('./updater.js');
  let info;
  try {
    info = await checkForUpdate();
  } catch (error) {
    console.error(`${paint('1;31', 'error')}: could not check for updates: ${error.message}`);
    process.exit(1);
  }
  if (!info.newer) {
    console.log(`Anvil ${info.current} is the newest release.`);
    return;
  }
  console.log(`Anvil ${info.latest} is available (this is ${info.current}).`);
  if (args.includes('--check')) return;
  if (info.kind === 'git') {
    console.log(`This copy is a git checkout. Update it with: git -C ${ROOT} pull`);
    return;
  }
  let shown = -1;
  try {
    const result = await upgrade({
      onProgress: (p) => {
        if (p.step === 'download') {
          const pct = p.total ? Math.floor((p.got / p.total) * 100) : -1;
          if (pct >= 0 && pct >= shown + 10) {
            shown = pct;
            process.stdout.write(`\r    Download ${pct}%`);
          }
        } else if (p.step !== 'check' && p.step !== 'done' && p.step !== 'warning') {
          if (shown >= 0 && shown < 1000) process.stdout.write('\n'); // end the progress line once
          shown = 1000;
          console.log(`    ${{ verify: 'Checking the download', unpack: 'Unpacking', install: 'Installing' }[p.step] || p.step}`);
        }
      },
    });
    for (const w of result.warnings || []) console.log(`${paint('1;33', 'warning')}: ${w}`);
    if (result.restarting) console.log(`${paint('1;32', '  Installing')} Anvil ${result.version}. The installer closes Anvil IDE if it is open and opens it again.`);
    else if (result.updated) console.log(`${paint('1;32', '    Updated')} to Anvil ${result.version}. Restart Anvil IDE if it is open.`);
    else console.log(`Anvil ${result.version} is the newest release.`);
  } catch (error) {
    console.error(`${paint('1;31', 'error')}: ${error.message}`);
    process.exit(1);
  }
}

async function editCommand(args) {
  if (!existsSync(join(ROOT, 'editor', 'index.html'))) {
    console.error('Anvil IDE is not part of this download. Get the full Anvil repository for `anvil edit`;');
    console.error('every other command works without it. See docs/editors.md for VS Code, Neovim and others.');
    process.exit(1);
  }
  const { startEditor } = await import('./server.js');
  const flags = parseFlags(args);
  const target = flags.rest[0] ? resolve(flags.rest[0]) : null;
  // `anvil edit folder` opens the folder as the project; `anvil edit file.anvil` opens the file in its project
  const isFolder = target && existsSync(target) && statSync(target).isDirectory();
  await startEditor({ file: isFolder ? null : target, folder: isFolder ? target : null, open: !process.env.ANVIL_NO_OPEN });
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
    case 'init': return initCommand(args);
    case 'add': return addCommand(args);
    case 'remove': return removeCommand(args);
    case 'fetch':
    case 'install': return fetchCommand(false);
    case 'update': return fetchCommand(true);
    case 'upgrade':
    case 'self-update':
      return upgradeCommand(args);
    case 'lsp': {
      const { startLsp } = await import('./lsp.js');
      startLsp();
      return;
    }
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
