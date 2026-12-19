// The Anvil editor. The source text is the single truth: the code view edits
// it directly, the graph view edits it through AST operations, and both views
// are redrawn from it after every change.

import { compile } from '/src/compiler.js';
import { composeProgram } from '/src/compose.js';
import { symbolAt, usesOf, declSpan, declKind, badName } from '/src/symbols.js';
import { parseExpression } from '/src/parser.js';
import { printType, printExpr } from '/src/printer.js';
import { h, richText, clamp, keyLabel } from './dom.js';
import { icon } from './icons.js';
import { CodeEditor } from './code-editor.js';
import { OutputConsole } from './console.js';
import { GraphView } from './graph-view.js';
import { buildGraph, scopesOf, scopeAt, pathKey } from './graph-model.js';
import * as edits from './edits.js';
import { openPalette, openMenu, openDialog, ask, toast, installTooltips, closeOverlays } from './ui.js';
import { suggestions, identifiers, MEMBERS, PROPERTIES } from './suggest.js';
import { AgentsPanel } from './agents.js';
import { Updates } from './updates.js';
import { TabBar } from './tabs.js';
import { FilesView } from './files.js';
import { SearchView } from './search.js';
import { FindBar } from './find.js';
import { GitView, lineChanges } from './git.js';
import { Debugger } from './debug.js';
import { TestsView } from './tests.js';
import { TerminalPanel } from './terminal.js';
import { prune, show } from '/src/types.js';

const config = window.ANVIL_CONFIG || { token: '', version: '?' };
const $ = (id) => document.getElementById(id);
// a file's name from its path; Windows paths use backslashes
const baseName = (p) => String(p).split(/[\\/]/).pop();
const prefs = JSON.parse(localStorage.getItem('anvil.prefs') || '{}');
const savePrefs = () => localStorage.setItem('anvil.prefs', JSON.stringify(prefs));

// what is on screen; every part can be hidden, and the choice is remembered
const layout = { graph: true, code: true, sidebar: true, activity: true, side: 'files', problems: true, runInfo: true, suggest: true, occurrences: true, agents: false, ...(prefs.layout || {}) };
if (prefs.view && !prefs.layout) {
  layout.graph = prefs.view !== 'code';
  layout.code = prefs.view !== 'graph';
}
// settings that are not about what is on screen
const settings = { saveBeforeRun: true, formatOnSave: false, ...(prefs.settings || {}) };
const saveSettings = () => {
  prefs.settings = { ...settings };
  savePrefs();
};

// older versions: the sidebar held only the outline
if (prefs.layout && 'outline' in prefs.layout && !('sidebar' in prefs.layout)) layout.sidebar = prefs.layout.outline;
delete layout.outline;

// The open documents, one per tab. `state` shows the active one: state.source,
// state.path and the other document fields read and write that document.
const DOC_FIELDS = ['path', 'name', 'source', 'saved', 'undo', 'redo', 'display', 'scopeId', 'typingSince'];
const docs = [];
let docSeq = 0;
function makeDoc({ path = null, name = null, source = '', saved = source, kind = null }) {
  name = name || (path ? baseName(path) : 'untitled.anvil');
  return {
    id: ++docSeq, path, name, source, saved, kind: kind || (name.endsWith('.anvil') ? 'anvil' : 'text'),
    undo: [], redo: [], display: new Map(), scopeId: 'main', typingSince: 0,
    offsets: new Map(), view: null, sel: [0, 0], scroll: [0, 0], missing: false, mtime: 0,
  };
}
// shown when no file is open
const EMPTY = makeDoc({ name: '', kind: 'none' });

const state = {
  doc: EMPTY,
  program: null, // the last AST that parsed
  types: new WeakMap(),
  diagnostics: [],
  syntaxError: null,
  run: null,
  examples: [],
  recent: [],
  workspace: null, // {root, name, sep, trash, git}
};
for (const key of DOC_FIELDS) {
  Object.defineProperty(state, key, { get: () => state.doc[key], set: (v) => (state.doc[key] = v), enumerable: true });
}
const isDirty = (d) => d.kind !== 'none' && d.source !== d.saved;

// ---- server ----

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-anvil-token': config.token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

// ---- views ----

/** the fields and methods of a value named in the code, from the last version that compiled */
function memberList(chain) {
  if (!state.program) return null;
  let t = null;
  const walk = (n) => {
    if (t || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if ((n.type === 'Name' && n.name === chain[0]) || (n.type === 'Self' && chain[0] === 'self') || (n.type === 'Let' && n.name === chain[0])) {
      const found = state.types.get(n);
      if (found) t = prune(found);
    }
    for (const k of Object.keys(n)) if (k !== 'start' && k !== 'end' && typeof n[k] === 'object') walk(n[k]);
  };
  walk(state.program.body);
  for (const part of chain.slice(1)) {
    const f = t && t.k === 'thing' && t.info.fieldMap ? t.info.fieldMap.get(part) : null;
    t = f ? prune(f.type) : null;
  }
  if (!t) return null;
  const out = [];
  if (t.k === 'thing' || t.k === 'enum') {
    for (const f of t.info.fields || []) out.push({ name: f.name, call: false });
    for (const name of t.info.methods.keys()) out.push({ name, call: true });
  }
  for (const m of MEMBERS[t.k] || []) out.push({ name: m, call: !PROPERTIES.has(m) });
  return out;
}

let nameCache = { text: null, names: new Map() };
function suggestFor(before) {
  if (!layout.suggest) return [];
  if (nameCache.text !== state.source) nameCache = { text: state.source, names: identifiers(state.source) };
  return suggestions(before, { names: nameCache.names, members: memberList });
}

const code = new CodeEditor($('code-host'), {
  suggest: { enabled: () => layout.suggest, provider: (before) => suggestFor(before) },
  onChange: (text) => {
    const now = Date.now();
    if (now - state.typingSince > 1200) pushUndo(state.source);
    state.typingSince = now;
    state.source = text;
    updateTitle();
    scheduleAnalysis();
    if (find.visible) find.update();
    code.setMarks('occ', null);
    refreshGitMarks();
  },
  onCursor: ({ line, col, offset }) => {
    $('status-cursor').textContent = `Ln ${line}, Col ${col}`;
    followCursor(offset);
    scheduleOccurrences(offset);
  },
  onUndo: () => undo(),
  onRedo: () => redo(),
  onGutter: (line) => {
    if (state.doc.kind === 'anvil') toggleBreakpoint(mainPath(state.doc), line);
  },
});

// find and replace in the open file
const find = new FindBar($('code-pane'), code, {
  prefs,
  savePrefs,
  apply: (text, a, b) => {
    commit(text);
    code.input.setSelectionRange(a, b);
  },
});
// Ctrl+click on a name goes to its declaration
code.input.addEventListener('click', (e) => {
  if ((e.ctrlKey || e.metaKey) && code.input.selectionStart === code.input.selectionEnd) goToDefinition(code.input.selectionStart);
});

const consoleView = new OutputConsole($('panel-output'), {
  onInput: (text) => {
    if (debug.active) debug.input(text);
    else if (state.run) api(`/api/run/${state.run.id}/input`, { text }).catch(() => {});
  },
  onLine: (line) => revealLine(line),
});

const graph = new GraphView($('graph-host'), {
  select: (sel) => onGraphSelect(sel),
  editChip: (path, text, sel) => {
    const r = edits.replaceExpr(state.program, path, text);
    if (r.error) return { ok: false, error: r.error };
    commit(r.source);
    // keep the edited input selected and on screen, even if its node grew
    if (graph.byId.has(sel.id)) {
      graph.select(sel, true);
      graph.reveal(sel.id);
    }
    return { ok: true };
  },
  remove: (sel) => removeSelection(sel),
  move: (sel, delta) => moveSelection(sel, delta),
  palette: () => openNodePalette(),
  context: (sel, x, y) => nodeMenu(sel, x, y),
  open: (node) => {
    if (node && node.kind === 'stmt' && node.span) showInCode(node.span);
  },
  suggest: (before) => suggestFor(before),
});

const updates = new Updates({ token: config.token, api, button: $('status-version'), version: config.version, prefs, savePrefs });

const agents = new AgentsPanel($('agents'), {
  token: config.token,
  api,
  program: () => ({ source: state.source, path: state.path }),
  close: () => toggleLayout('agents'),
  apply: async (source, { basedOn, path, agent }) => {
    if (path !== state.path) return toast(`${agent}'s changes were for another file, so they were not applied`, 'error');
    if (state.source !== basedOn) {
      const choice = await ask('The program changed', `The program was edited while ${agent} was working. Replace it with ${agent}'s version? Ctrl+Z brings back the current one.`, [
        { label: 'Keep mine', value: false },
        { label: 'Use the agent’s version', value: true, primary: true },
      ]);
      if (!choice) return;
    }
    commit(source);
    toast(`${agent} changed the program. Ctrl+Z undoes it.`);
  },
});

// ---- files a program uses ----

// the text of files that open programs `use`, by absolute path; null when there is no such file
const moduleTexts = new Map();
const fetching = new Set();
let packages = new Map(); // `use "name"` -> library file, for the project folder

const splitPath = (p) => p.split(/[\\/]/);
/** joins and tidies a path: `a/b/../c` is `a/c` */
function joinPath(dir, rel) {
  if (isAbs(rel)) return rel;
  const sep = SEP();
  const parts = splitPath(dir);
  for (const part of splitPath(rel)) {
    if (part === '..') parts.length > 1 && parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join(sep);
}
const dirOf = (p) => p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')));

/** where a document is, for resolving its `use` lines; unsaved files count as being in the project folder */
function mainPath(doc) {
  return doc.path || joinPath(state.workspace ? state.workspace.root : config.cwd || '/', doc.name);
}

/** `overrides`: path -> text used instead of the file (a rename tried out before it is applied) */
function moduleHost(missing, main = mainPath(state.doc), overrides = null) {
  const textOf = (p) => (overrides && overrides.has(p) ? overrides.get(p) : findDoc(p) ? findDoc(p).source : moduleTexts.get(p) || '');
  return {
    find(from, spec) {
      if (packages.has(spec)) return packages.get(spec);
      const base = joinPath(dirOf(from), spec);
      for (const p of base.endsWith('.anvil') ? [base] : [base, base + '.anvil']) {
        if (findDoc(p)) return findDoc(p).path;
        if (moduleTexts.has(p)) {
          if (moduleTexts.get(p) !== null) return p;
          continue;
        }
        missing.add(p);
      }
      return null;
    },
    // an open file is used as it is on screen, unsaved changes included
    read: textOf,
    name(p, isMain) {
      if (isMain) return main === mainPath(state.doc) ? state.name : baseName(main);
      const dir = dirOf(main) + SEP();
      return p.startsWith(dir) ? p.slice(dir.length).split(SEP()).join('/') : p;
    },
  };
}

async function fetchModules(paths) {
  const todo = [...paths].filter((p) => !fetching.has(p));
  if (!todo.length) return;
  for (const p of todo) fetching.add(p);
  await Promise.all(todo.map(async (p) => {
    try {
      moduleTexts.set(p, (await api('/api/file/read', { path: p })).text);
    } catch {
      moduleTexts.set(p, null);
    }
    fetching.delete(p);
  }));
  scheduleAnalysis();
}

async function loadPackages() {
  try {
    const r = await api('/api/packages');
    packages = new Map(Object.entries(r.packages || {}));
    state.project = r.project;
  } catch {
    packages = new Map();
  }
}

// ---- analysis ----

let analysisTimer = null;
function scheduleAnalysis() {
  clearTimeout(analysisTimer);
  analysisTimer = setTimeout(() => analyze(), 220);
}

function analyze({ refit = false } = {}) {
  clearTimeout(analysisTimer);
  if (state.doc.kind !== 'anvil') {
    // text files and the empty editor have nothing to check
    state.diagnostics = [];
    state.otherDiagnostics = [];
    state.loaded = null;
    state.result = null;
    state.program = null;
    state.types = new WeakMap();
    state.syntaxError = null;
    code.setDiagnostics([]);
    renderOutline();
    renderProblems();
    renderStatus();
    renderCrumbs(null);
    return;
  }
  // the files this one uses come in too, so their declarations are known
  const missing = new Set();
  const loaded = composeProgram(mainPath(state.doc), state.source, moduleHost(missing));
  if (missing.size) {
    // check again once the used files are here, rather than show them as not found
    fetchModules(missing);
    return;
  }
  let result;
  let all;
  if (loaded.error) {
    const own = !loaded.error.file || loaded.error.file === state.name;
    all = [{ ...loaded.error, syntax: own }];
    result = { ast: null, diagnostics: all };
  } else {
    result = compile(loaded.src, { file: state.name, files: loaded.files, program: loaded.program, emitC: false, mode: 'edit' });
    all = loaded.mapDiagnostics ? loaded.mapDiagnostics(result.diagnostics) : result.diagnostics;
  }
  state.loaded = loaded.error ? null : loaded;
  state.result = result.ast ? result : null;
  state.diagnostics = all.filter((d) => !d.file || d.file === state.name);
  state.otherDiagnostics = all.filter((d) => d.file && d.file !== state.name);
  if (result.ast) {
    // the views show this file's own statements; checking used the whole program
    state.program = { ...result.ast, body: loaded.own };
    state.types = result.types || new WeakMap();
    state.syntaxError = null;
  } else {
    state.syntaxError = state.diagnostics.find((d) => d.syntax) || null;
    if (!state.syntaxError && loaded.error) state.syntaxError = { ...loaded.error, start: 0, end: 0, message: `${loaded.error.file}: ${loaded.error.message}` };
  }
  code.setDiagnostics(state.diagnostics);
  renderOutline();
  renderProblems();
  renderStatus();
  renderGraph(refit);
}

function currentScope() {
  if (!state.program) return null;
  const scopes = scopesOf(state.program);
  return scopes.find((s) => s.id === state.scopeId) || scopes[0];
}

function renderGraph(refit = false) {
  const scope = currentScope();
  renderCrumbs(scope);
  if (!scope) {
    if (state.syntaxError) graph.setStale(syntaxMessage());
    return;
  }
  if (state.syntaxError && graph.graph) {
    graph.setStale(syntaxMessage());
    return;
  }
  if (scope.kind === 'type' || scope.kind === 'enum') {
    graph.setGraph(typeCard(scope), { refit: true });
    return;
  }
  const g = buildGraph(state.program, scope, { types: state.types, diagnostics: state.diagnostics, display: state.display });
  graph.setGraph(g, { refit, message: scope.kind === 'main' ? 'The program has no statements yet. Press Space to add one.' : 'This function is empty. Press Space to add a statement.' });
  if (state.syntaxError) graph.setStale(syntaxMessage());
}

function syntaxMessage() {
  const d = state.syntaxError;
  const line = lineOf(d.start);
  return `Line ${line}: ${d.message}. The graph shows the last version that parsed; fix the code to continue.`;
}

/** a type or enum: one card with its fields or variants; methods open from the outline */
function typeCard(scope) {
  const decl = scope.decl;
  const rows = [];
  for (const m of decl.members) {
    if (m.type === 'Field') rows.push({ kind: 'sig', name: m.name, type: (m.annot ? printType(m.annot) : '') + (m.default ? ' = ' + printExpr(m.default) : '') });
    if (m.type === 'Variant') rows.push({ kind: 'sig', name: m.name, type: m.fields.length ? '(' + m.fields.map((f) => `${f.name}: ${printType(f.annot)}`).join(', ') + ')' : '' });
    if (m.type === 'Fn') rows.push({ kind: 'sig', name: 'fn ' + m.name, type: '(' + m.params.map((p) => (p.self ? 'self' : p.name)).join(', ') + ')' + (m.returns ? ' -> ' + printType(m.returns) : '') });
  }
  const node = { id: 'entry', kind: 'entry', path: scope.path, title: [{ text: scope.kind, cls: 'g-kw' }, { text: decl.name, cls: 'g-name' }], glyph: 'type', rows, errors: state.diagnostics.filter((d) => d.start >= decl.start && d.start <= decl.end), span: { start: decl.start, end: decl.end } };
  return { nodes: [node], edges: [], entry: node, root: [], chips: [], scope };
}

// ---- outline, crumbs, problems, status ----

const KIND_LETTER = { main: 'P', fn: 'ƒ', method: 'm', type: 'T', enum: 'E', test: '✓' };

function renderOutline() {
  const host = $('outline');
  if (state.doc.kind !== 'anvil') {
    host.replaceChildren(h('div.outline-empty', state.doc.kind === 'none' ? 'No file is open.' : 'The outline shows the functions, types and tests of .anvil files.'));
    return;
  }
  if (!state.program) {
    if (!host.children.length) host.append(h('div.outline-empty', 'Fix the syntax error to see the outline.'));
    return;
  }
  const scopes = scopesOf(state.program);
  const errorsIn = (sc) => {
    const span = sc.kind === 'main' ? null : { start: sc.decl.start, end: sc.decl.end };
    return state.diagnostics.some((d) => d.severity === 'error' && (span ? d.start >= span.start && d.start <= span.end : !scopes.some((o) => o.decl && d.start >= o.decl.start && d.start <= o.decl.end)));
  };
  const item = (sc, nested) =>
    h('button.outline-item' + (nested ? '.nested' : '') + (sc.id === state.scopeId ? '.active' : ''), {
      title: sc.kind === 'main' ? 'The statements at the top level of the file' : `${sc.name}${sc.detail && sc.kind !== 'type' && sc.kind !== 'enum' ? ' ' + sc.detail : ''}`,
      onclick: () => openScope(sc.id),
    }, h('span.kind.kind-' + sc.kind, KIND_LETTER[sc.kind]), h('span.o-name', sc.kind === 'main' ? 'Program' : sc.name), errorsIn(sc) ? h('span.o-err') : null, sc.kind === 'main' ? null : h('span.o-detail', sc.detail));
  const groups = [
    ['', scopes.filter((s) => s.kind === 'main')],
    ['Functions', scopes.filter((s) => s.kind === 'fn')],
    ['Types', scopes.filter((s) => s.kind === 'type' || s.kind === 'enum')],
    ['Tests', scopes.filter((s) => s.kind === 'test')],
  ];
  const frag = document.createDocumentFragment();
  for (const [title, list] of groups) {
    if (!list.length) continue;
    if (title) frag.append(h('div.outline-group', title));
    for (const sc of list) {
      frag.append(item(sc, false));
      if (sc.kind === 'type' || sc.kind === 'enum') for (const m of scopes.filter((x) => x.kind === 'method' && x.owner === sc.name)) frag.append(item(m, true));
    }
  }
  host.replaceChildren(frag);
}

function renderCrumbs(scope) {
  const crumbs = $('crumbs');
  const parts = [h('span.crumb-file', state.name)];
  if (scope) {
    parts.push(icon('chevron-right'));
    let label = scope.name;
    if (scope.kind === 'fn' || scope.kind === 'method') label = `fn ${scope.kind === 'method' ? scope.owner + '.' : ''}${scope.name}${scope.detail}`;
    if (scope.kind === 'type' || scope.kind === 'enum') label = `${scope.kind} ${scope.name}`;
    if (scope.kind === 'test') label = `test "${scope.name}"`;
    parts.push(h('span.crumb-current', label));
    $('status-scope').textContent = scope.kind === 'main' ? 'Program' : label;
  } else $('status-scope').textContent = '';
  crumbs.replaceChildren(...parts);
}

function renderProblems() {
  const host = $('panel-problems');
  const list = [...state.diagnostics, ...(state.otherDiagnostics || [])];
  const errors = list.filter((d) => d.severity === 'error').length;
  const count = $('problem-count');
  count.textContent = String(list.length);
  count.classList.toggle('err', errors > 0);
  if (!list.length) {
    host.replaceChildren(h('div.out-empty', 'No problems found.'));
    return;
  }
  host.replaceChildren(...list.map((d) => {
    // a problem in a used file is counted in that file's text
    const text = d.file && d.src ? d.src : state.source;
    let line = 1;
    for (let i = 0; i < d.start && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
    const col = d.start - text.lastIndexOf('\n', d.start - 1);
    return h('button.problem.' + d.severity, { onclick: () => (d.file && d.path ? openFile(d.path).then((doc) => doc && revealOffset(d.start, d.end)) : goToDiagnostic(d)) },
      icon(d.severity === 'warning' ? 'warning' : 'error'),
      h('div', h('div.p-msg', ...richText(d.message)), d.hint ? h('div.p-help', 'help: ', ...richText(d.hint)) : null),
      h('span.p-loc', `${d.file || state.name}:${line}:${col}`));
  }));
}

function renderStatus() {
  const all = [...state.diagnostics, ...(state.otherDiagnostics || [])];
  const errors = all.filter((d) => d.severity === 'error').length;
  const warnings = all.length - errors;
  $('status-errors').replaceChildren(h('span.sev' + (errors ? '.has-err' : ''), icon('error'), String(errors)));
  $('status-warnings').replaceChildren(h('span.sev' + (warnings ? '.has-warn' : ''), icon('warning'), String(warnings)));
}

function updateTitle() {
  const dirty = isDirty(state.doc);
  const none = state.doc.kind === 'none';
  const where = state.workspace ? state.workspace.name : '';
  $('doc-name').textContent = none ? where || 'Anvil IDE' : state.name;
  $('doc-dirty').hidden = !dirty;
  $('code-file').textContent = state.path ? relPath(state.path) || state.path : state.name;
  document.title = none ? `${where ? where + ' — ' : ''}Anvil IDE` : `${dirty ? '● ' : ''}${state.name}${where ? ' — ' + where : ''} — Anvil IDE`;
  renderTabs();
}

// ---- navigation between views ----

function lineOf(offset) {
  let line = 1;
  const s = state.source;
  for (let i = 0; i < offset && i < s.length; i++) if (s.charCodeAt(i) === 10) line++;
  return line;
}

function offsetOfLine(line) {
  let offset = 0;
  const s = state.source;
  for (let l = 1; l < line; l++) {
    const next = s.indexOf('\n', offset);
    if (next < 0) break;
    offset = next + 1;
  }
  return offset;
}

function openScope(id, { focusNode = null } = {}) {
  state.scopeId = id;
  renderOutline();
  renderGraph(true);
  if (focusNode) {
    graph.select({ id: focusNode }, true);
    graph.reveal(focusNode);
  }
}

/** show a source range: in the code view if visible, and as a node in the graph */
function showInCode(span) {
  if (viewMode() === 'graph') setView('split');
  code.reveal(span.start, span.end);
}

function goToDiagnostic(d) {
  revealOffset(d.start, d.end);
}

function revealLine(line) {
  const start = offsetOfLine(line);
  const end = state.source.indexOf('\n', start);
  revealOffset(start, end < 0 ? state.source.length : end);
}

function revealOffset(start, end) {
  if (state.program) {
    const id = scopeAt(state.program, start);
    if (id !== state.scopeId) openScope(id);
    const n = graph.nodeAt(start);
    if (n) {
      graph.select({ id: n.id }, true);
      graph.reveal(n.id);
    }
  }
  if (viewMode() !== 'graph') code.reveal(start, end, { focus: viewMode() === 'code' });
}

let followTimer = null;
function followCursor(offset) {
  clearTimeout(followTimer);
  followTimer = setTimeout(() => {
    if (!state.program || state.syntaxError || viewMode() === 'code') return;
    if (document.activeElement !== code.input) return;
    const id = scopeAt(state.program, offset);
    if (id !== state.scopeId) openScope(id);
    const n = graph.nodeAt(offset);
    if (n) {
      graph.select({ id: n.id }, true);
      graph.reveal(n.id);
    }
  }, 150);
}

function onGraphSelect(sel) {
  if (!sel || viewMode() !== 'split') return;
  const n = graph.byId.get(sel.id);
  if (!n) return;
  let span = n.span;
  if (sel.row) {
    const r = n.rows.find((x) => x.id === sel.row);
    if (r && r.expr && r.expr.start !== undefined) span = { start: r.expr.start, end: r.expr.end };
  }
  if (span) code.reveal(span.start, span.end, { focus: false, flash: false });
}

// ---- editing ----

function pushUndo(source) {
  if (state.undo[state.undo.length - 1] === source) return;
  state.undo.push(source);
  if (state.undo.length > 300) state.undo.shift();
  state.redo = [];
}

/** a new version of the source from a graph action or a command */
function commit(source, { select = null } = {}) {
  if (source === state.source) return;
  pushUndo(state.source);
  state.typingSince = 0;
  state.source = source;
  code.setValue(source);
  updateTitle();
  analyze();
  if (find.visible) find.update();
  if (select) {
    graph.select({ id: select }, true);
    graph.reveal(select);
  }
}

function undo() {
  if (!state.undo.length) return;
  state.redo.push(state.source);
  state.source = state.undo.pop();
  state.typingSince = 0;
  code.setValue(state.source);
  updateTitle();
  analyze();
}

function redo() {
  if (!state.redo.length) return;
  state.undo.push(state.source);
  state.source = state.redo.pop();
  state.typingSince = 0;
  code.setValue(state.source);
  updateTitle();
  analyze();
}

function needProgram() {
  if (state.syntaxError || !state.program) {
    toast('Fix the syntax error in the code first', 'error');
    return false;
  }
  return true;
}

function apply(result, select) {
  if (result.error) {
    toast(result.error, 'error');
    return false;
  }
  commit(result.source, { select: select || (result.path ? pathKey(result.path) : null) });
  return true;
}

function selectedNode(sel = graph.selection) {
  return sel ? graph.byId.get(sel.id) : null;
}

function removeSelection(sel) {
  if (!needProgram()) return;
  const n = selectedNode(sel);
  if (!n) return;
  if (sel.row) {
    const r = n.rows.find((x) => x.id === sel.row);
    if (r && r.kind === 'in') apply(edits.clearInput(state.program, r.path));
    return;
  }
  if (n.kind === 'entry') return toast('Remove functions in the code view', 'error');
  if (n.path[n.path.length - 1] === 'expr' && n.kind === 'stmt') return toast('A one-line function needs its expression', 'error');
  apply(edits.deleteNode(state.program, n));
}

function moveSelection(sel, delta) {
  if (!needProgram()) return;
  const n = selectedNode(sel);
  if (!n || (n.kind !== 'stmt' && n.kind !== 'note')) return;
  apply(edits.moveNode(state.program, n, delta));
}

// ---- the node palette ----

function scopeVariables(scope) {
  const names = new Map();
  const add = (name, detail) => {
    if (name && name !== '_' && !names.has(name)) names.set(name, detail);
  };
  if (scope.decl && scope.kind !== 'test') for (const p of scope.decl.params || []) add(p.self ? 'self' : p.name, p.annot ? printType(p.annot) : 'parameter');
  const walk = (stmts) => {
    for (const s of stmts || []) {
      if (s.type === 'Let') add(s.name, s.annot ? printType(s.annot) : s.mutable ? 'var' : 'let');
      if (s.type === 'For') s.vars.forEach((v) => add(v, 'loop variable'));
      for (const key of ['body', 'else']) if (Array.isArray(s[key])) walk(s[key]);
      if (s.branches) s.branches.forEach((b) => walk(b.body));
      if (s.arms) s.arms.forEach((a) => walk(a.body));
    }
  };
  if (scope.kind === 'main') walk(state.program.body.filter((s) => !['Fn', 'Type', 'Enum', 'Test'].includes(s.type)));
  else {
    walk(scope.decl.body);
    for (const s of state.program.body) if (s.type === 'Let') add(s.name, 'top level');
  }
  return names;
}

const STATEMENTS = [
  { label: 'print', detail: 'print(value)', icon: 'output', text: () => 'print(_)' },
  { label: 'let', detail: 'let name = value', icon: 'variable', text: () => `let ${edits.freshName(state.source, 'value')} = _`, keywords: 'variable constant' },
  { label: 'var', detail: 'var name = 0', icon: 'variable', text: () => `var ${edits.freshName(state.source, 'count')} = 0`, keywords: 'variable mutable' },
  { label: 'if', detail: 'if condition', icon: 'branch', text: () => 'if _\n    -- then\n' },
  { label: 'if … else', detail: 'if condition, else', icon: 'branch', text: () => 'if _\n    -- then\nelse\n    -- else\n' },
  { label: 'for each', detail: 'for item in items', icon: 'loop', text: () => `for ${edits.freshName(state.source, 'item')} in _\n    -- body\n`, keywords: 'loop iterate' },
  { label: 'for range', detail: 'for i in 0..10', icon: 'loop', text: () => `for ${edits.freshName(state.source, 'i')} in 0..10\n    -- body\n`, keywords: 'loop count' },
  { label: 'while', detail: 'while condition', icon: 'loop', text: () => 'while _\n    -- body\n', keywords: 'loop' },
  { label: 'loop', detail: 'loop until break', icon: 'loop', text: () => 'loop\n    break\n', keywords: 'forever' },
  { label: 'match', detail: 'match value', icon: 'match', text: () => 'match _\n    _ => print(_)\n', keywords: 'switch case' },
  { label: 'return', detail: 'return value', icon: 'return', text: () => 'return _', fnOnly: true },
  { label: 'break', detail: 'leave the loop', icon: 'flag', text: () => 'break' },
  { label: 'continue', detail: 'next iteration', icon: 'flag', text: () => 'continue' },
  { label: 'assert', detail: 'assert condition', icon: 'check', text: () => 'assert _' },
  { label: 'comment', detail: '-- note', icon: 'note', text: () => '-- note' },
];

// `$` is the input's current expression; `_` is a new empty input
const EXPRESSIONS = [
  ['Values', 'number', '0', 'value'], ['Values', 'decimal', '0.0', 'value'], ['Values', 'text', '""', 'value'], ['Values', 'true', 'true', 'value'],
  ['Values', 'false', 'false', 'value'], ['Values', 'none', 'none', 'value'], ['Values', 'list', '[]', 'value'], ['Values', 'range', '0..10', 'value'],
  ['Operators', 'add', '$ + _', 'call', '+'], ['Operators', 'subtract', '$ - _', 'call', '-'], ['Operators', 'multiply', '$ * _', 'call', '*'],
  ['Operators', 'divide', '$ / _', 'call', '/'], ['Operators', 'integer divide', '$ // _', 'call', '//'], ['Operators', 'remainder', '$ % _', 'call', '% mod'],
  ['Operators', 'power', '$ ** _', 'call', '** pow'], ['Operators', 'equals', '$ == _', 'call', '=='], ['Operators', 'not equal', '$ != _', 'call', '!='],
  ['Operators', 'less than', '$ < _', 'call', '<'], ['Operators', 'at most', '$ <= _', 'call', '<='], ['Operators', 'greater than', '$ > _', 'call', '>'],
  ['Operators', 'at least', '$ >= _', 'call', '>='], ['Operators', 'and', '$ and _', 'call'], ['Operators', 'or', '$ or _', 'call'], ['Operators', 'not', 'not $', 'call'],
  ['Operators', 'negate', '-$', 'call'], ['Operators', 'if … then … else', 'if $ then _ else _', 'branch', 'conditional ternary'],
  ['Conversions', 'as int', '$ as int', 'call'], ['Conversions', 'as float', '$ as float', 'call'], ['Conversions', 'as str', '$ as str', 'call', 'string text'],
  ['Collections', '.len', '$.len', 'call', 'length size'], ['Collections', 'map', 'map($, x => x)', 'call', 'transform'], ['Collections', 'filter', 'filter($, x => true)', 'call', 'where select'],
  ['Collections', 'fold', 'fold($, 0, (total, x) => total + x)', 'call', 'reduce'], ['Collections', 'sum', 'sum($)', 'call'], ['Collections', 'count', 'count($, x => true)', 'call'],
  ['Collections', 'any', 'any($, x => true)', 'call'], ['Collections', 'all', 'all($, x => true)', 'call'], ['Collections', 'sort', 'sort($)', 'call'],
  ['Collections', 'sort_by', 'sort_by($, x => x)', 'call'], ['Collections', 'min', 'min($)', 'call'], ['Collections', 'max', 'max($)', 'call'],
  ['Collections', 'first', 'first($)', 'call'], ['Collections', 'last', 'last($)', 'call'], ['Collections', 'take', 'take($, 3)', 'call'], ['Collections', 'skip', 'skip($, 1)', 'call'],
  ['Collections', 'join', 'join($, ", ")', 'call', 'concat strings'], ['Collections', 'reverse', 'reverse($)', 'call'], ['Collections', 'collect', 'collect($)', 'call', 'range to list'],
  ['Text', '.upper()', '$.upper()', 'call'], ['Text', '.lower()', '$.lower()', 'call'], ['Text', '.trim()', '$.trim()', 'call', 'strip'],
  ['Text', '.split()', '$.split(" ")', 'call'], ['Text', '.replace()', '$.replace(_, _)', 'call'], ['Text', '.contains()', '$.contains(_)', 'call'],
  ['Text', 'prompt', 'prompt("")', 'call', 'input read'], ['Text', 'style', 'style($, "bold")', 'call', 'color'],
  ['Math', 'abs', 'abs($)', 'call'], ['Math', 'sqrt', 'sqrt($)', 'call'], ['Math', 'round', 'round($)', 'call'], ['Math', 'floor', 'floor($)', 'call'],
  ['Math', 'ceil', 'ceil($)', 'call'], ['Math', 'min of two', 'min($, _)', 'call'], ['Math', 'max of two', 'max($, _)', 'call'],
  ['Math', 'random_int', 'random_int(1, 6)', 'call', 'dice random'], ['Math', 'random_float', 'random_float()', 'call'],
];

function openNodePalette() {
  if (!needProgram()) return;
  const scope = currentScope();
  if (scope.kind === 'type' || scope.kind === 'enum') return toast('Pick a function or the program to add nodes', 'error');
  const sel = graph.selection;
  const node = selectedNode();
  if (sel && sel.row && node) {
    const row = node.rows.find((r) => r.id === sel.row);
    if (row && row.kind === 'in') return expressionPalette(scope, node, row);
  }
  statementPalette(scope, node && (node.kind === 'stmt' || node.kind === 'note' || node.kind === 'entry') ? node : null);
}

function statementPalette(scope, after) {
  const items = [];
  const insert = (text) => apply(edits.insertStatements(state.program, scope, after, text));
  for (const s of STATEMENTS) {
    if (s.fnOnly && scope.kind === 'main') continue;
    items.push({ group: 'Statements', label: s.label, detail: s.detail, icon: s.icon, keywords: s.keywords, run: () => insert(s.text()) });
  }
  const vars = scopeVariables(scope);
  for (const [name, detail] of vars) {
    if (detail === 'let' || detail === 'loop variable' || detail === 'parameter') continue;
    items.push({ group: 'Assign', label: `set ${name}`, detail: `${name} = value`, icon: 'variable', run: () => insert(`${name} = _`) });
  }
  for (const s of state.program.body) {
    if (s.type !== 'Fn') continue;
    const args = s.params.map(() => '_').join(', ');
    items.push({ group: 'Call a function', label: s.name, detail: `${s.name}(${s.params.map((p) => p.name).join(', ')})`, icon: 'call', run: () => insert(`${s.name}(${args})`) });
  }
  const where = after ? (after.kind === 'entry' ? ['Insert at the start of ', h('b', scope.kind === 'main' ? 'the program' : scope.name)] : ['Insert after ', h('b', titleText(after))]) : ['Append to ', h('b', scope.kind === 'main' ? 'the program' : scope.name)];
  openPalette({ placeholder: 'Add a statement…', context: where, items });
}

function expressionPalette(scope, node, row) {
  const current = row.chip && !row.chip.empty ? row.chip.text : row.expr && !(row.expr.type === 'Name' && row.expr.name === '_') ? printExpr(row.expr) : '_';
  const put = (text, asNode) => {
    const r = edits.replaceExpr(state.program, row.path, text);
    if (r.error) return toast(r.error, 'error');
    if (asNode) state.display.set(pathKey(row.path), 'node');
    commit(r.source, { select: node.id });
    graph.select({ id: node.id, row: row.id }, true);
  };
  const items = [];
  for (const [name, detail] of scopeVariables(scope)) items.push({ group: 'Variables', label: name, detail, icon: 'variable', run: () => put(name, false) });
  for (const s of state.program.body) {
    if (s.type === 'Fn') items.push({ group: 'Functions', label: s.name, detail: `${s.name}(${s.params.map((p) => p.name).join(', ')})`, icon: 'call', run: () => put(`${s.name}(${s.params.map(() => '_').join(', ')})`, true) });
    if (s.type === 'Type') {
      const fields = s.members.filter((m) => m.type === 'Field' && !m.default);
      items.push({ group: 'Types', label: s.name, detail: `${s.name}(${fields.map((f) => f.name).join(', ')})`, icon: 'type', run: () => put(`${s.name}(${fields.map(() => '_').join(', ')})`, true) });
    }
    if (s.type === 'Enum') {
      for (const v of s.members.filter((m) => m.type === 'Variant')) {
        items.push({ group: 'Types', label: v.name, detail: `${s.name}.${v.name}${v.fields.length ? '(' + v.fields.map((f) => f.name).join(', ') + ')' : ''}`, icon: 'type', run: () => put(v.fields.length ? `${v.name}(${v.fields.map(() => '_').join(', ')})` : v.name, v.fields.length > 0) });
      }
    }
  }
  for (const [group, label, template, ic, keywords] of EXPRESSIONS) {
    items.push({ group, label, detail: template.replace(/\$/g, '_'), icon: ic, keywords, run: () => put(wrap(template, current), group !== 'Values') });
  }
  openPalette({ placeholder: 'Insert into this input…', context: ['Input ', h('b', row.label || 'value'), ' of ', h('b', titleText(node)), current !== '_' ? ' · ' : '', current !== '_' ? h('b', current.length > 40 ? current.slice(0, 39) + '…' : current) : ''], items });
}

/** put the input's current expression where `$` is, adding parentheses when it needs them */
function wrap(template, current) {
  if (!template.includes('$')) return template;
  let value = current;
  const complex = current !== '_' && /\s/.test(current) && !/^\(.*\)$/.test(current) && !/^".*"$/.test(current);
  if (complex) {
    try {
      const e = parseExpression(current);
      const atomic = ['Call', 'Name', 'Field', 'Index', 'List', 'Str', 'Int', 'Float'].includes(e.type);
      if (!atomic) value = `(${current})`;
    } catch {
      value = `(${current})`;
    }
  }
  return template.replace('$', value);
}

function titleText(node) {
  return (node.title || []).map((p) => p.text).join(' ') || node.text || 'node';
}

// ---- menus ----

function nodeMenu(sel, x, y) {
  const n = selectedNode(sel);
  const stale = !!state.syntaxError;
  if (!n) {
    openMenu(x, y, [
      { label: 'Add statement…', icon: 'plus', keys: 'Space', run: () => openNodePalette(), disabled: stale },
      'sep',
      { label: 'Tidy layout', icon: 'layout', run: () => graph.resetLayout() },
      { label: 'Fit to view', icon: 'fit', keys: 'F', run: () => graph.fit() },
    ]);
    return;
  }
  if (sel.row) {
    const r = n.rows.find((x2) => x2.id === sel.row);
    const leaf = !r.expr || ['Int', 'Float', 'Str', 'Bool', 'None', 'Name', 'Self', 'It', 'Lambda'].includes(r.expr.type);
    openMenu(x, y, [
      { label: 'Edit value', icon: 'code', keys: 'Enter', disabled: !r.chip || stale, run: () => graph.editChip(n, r) },
      { label: 'Insert expression…', icon: 'plus', keys: 'Space', disabled: stale, run: () => openNodePalette() },
      { label: 'Show as nodes', icon: 'graph', disabled: !r.chip || leaf, run: () => { state.display.set(pathKey(r.path), 'node'); renderGraph(); } },
      { label: 'Show in code', icon: 'eye', disabled: !r.expr, run: () => r.expr && showInCode({ start: r.expr.start, end: r.expr.end }) },
      'sep',
      { label: 'Clear input', icon: 'x', keys: 'Delete', danger: true, disabled: !r.expr || stale, run: () => removeSelection(sel) },
    ]);
    return;
  }
  const items = [];
  if (n.kind !== 'expr') items.push({ label: n.kind === 'entry' ? 'Add statement at start…' : 'Add statement after…', icon: 'plus', keys: 'Space', disabled: stale, run: () => openNodePalette() });
  if (n.kind === 'stmt' || n.kind === 'note') {
    items.push({ label: 'Move up', icon: 'arrow-up', keys: 'Alt+↑', disabled: stale, run: () => moveSelection(sel, -1) });
    items.push({ label: 'Move down', icon: 'arrow-down', keys: 'Alt+↓', disabled: stale, run: () => moveSelection(sel, 1) });
  }
  if (n.kind === 'stmt' && n.ast && n.ast.type === 'Let') items.push('sep', { label: 'Rename variable…', icon: 'variable', disabled: stale, run: () => renameDialog(n) });
  if (n.kind === 'expr') items.push('sep', { label: 'Show as text', icon: 'code', run: () => { state.display.set(pathKey(n.path), 'chip'); renderGraph(); } });
  items.push('sep', { label: 'Show in code', icon: 'eye', disabled: !n.span, run: () => n.span && showInCode(n.span) });
  if (n.kind !== 'entry') items.push('sep', { label: 'Delete', icon: 'trash', keys: 'Delete', danger: true, disabled: stale, run: () => removeSelection(sel) });
  openMenu(x, y, items);
}

function renameDialog(n) {
  openDialog('Rename variable', (body, foot, close) => {
    const input = h('input.text-input', { value: n.ast.name, spellcheck: false, style: { width: '100%' } });
    const err = h('div.dialog-error');
    body.append(h('div', { style: { padding: '12px 16px', display: 'grid', gap: '8px' } }, h('label', { style: { color: 'var(--fg-2)', fontSize: '12px' } }, `New name for ${n.ast.name}`), input, err));
    const go = () => {
      const r = edits.renameVariable(state.program, currentScope(), n, input.value.trim());
      if (r.error) {
        err.textContent = r.error;
        return;
      }
      close();
      commit(r.source);
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    foot.append(h('div.grow'), h('button.btn', { onclick: close }, 'Cancel'), h('button.btn.btn-primary', { onclick: go }, 'Rename'));
    setTimeout(() => input.select(), 0);
  }, { width: '420px' });
}

// ---- files and tabs ----

const SEP = () => (state.workspace && state.workspace.sep) || '/';
const isAbs = (p) => /^([\\/]|[A-Za-z]:[\\/])/.test(p);
/** an absolute path for a path relative to the project folder */
function absPath(p) {
  if (!p || isAbs(p) || !state.workspace) return p;
  return state.workspace.root + SEP() + p.split('/').join(SEP());
}
/** the path inside the project folder, with forward slashes; null when outside */
function relPath(abs) {
  if (!abs || !state.workspace) return null;
  const root = state.workspace.root + SEP();
  if (!abs.startsWith(root)) return null;
  return abs.slice(root.length).split(SEP()).join('/');
}
const samePath = (a, b) => (SEP() === '\\' ? a.toLowerCase() === b.toLowerCase() : a === b);

// the tab bar hands back the small objects it draws; these find the documents
const docOf = (t) => docs.find((d) => d.id === t.id);
const tabs = new TabBar($('tabs-host'), {
  select: (t) => docOf(t) && activate(docOf(t)),
  close: (t) => docOf(t) && closeDoc(docOf(t)),
  move: (t, index) => {
    const d = docOf(t);
    if (!d) return;
    const from = docs.indexOf(d);
    docs.splice(from, 1);
    docs.splice(index > from ? index - 1 : index, 0, d);
    renderTabs();
    saveSession();
  },
  menu: (t, x, y) => {
    const d = docOf(t);
    if (!d) return;
    const i = docs.indexOf(d);
    openMenu(x, y, [
      { label: 'Close', icon: 'x', keys: 'Alt+W', run: () => closeDoc(d) },
      { label: 'Close others', run: () => closeDocs(docs.filter((o) => o !== d)) },
      { label: 'Close to the right', disabled: i === docs.length - 1, run: () => closeDocs(docs.slice(i + 1)) },
      { label: 'Close saved', run: () => closeDocs(docs.filter((o) => !isDirty(o))) },
      { label: 'Close all', run: () => closeDocs([...docs]) },
      'sep',
      { label: 'Copy path', icon: 'copy', disabled: !d.path, run: () => copyText(d.path) },
      { label: 'Copy relative path', icon: 'copy', disabled: !relPath(d.path), run: () => copyText(relPath(d.path)) },
      { label: 'Show in Files', icon: 'files', disabled: !relPath(d.path), run: () => revealInFiles(d) },
    ]);
  },
});

function renderTabs() {
  tabs.render(docs.map((d) => ({ id: d.id, name: d.name, path: d.path, dirty: isDirty(d), kind: d.kind, missing: d.missing })), state.doc.id);
}

function copyText(text) {
  navigator.clipboard.writeText(text).then(() => toast('Copied'), () => toast('The browser did not allow copying', 'error'));
}

/** keeps where the cursor and the graph were, so switching back returns there */
function stashView() {
  const d = state.doc;
  if (d === EMPTY) return;
  d.sel = [code.input.selectionStart, code.input.selectionEnd];
  d.scroll = [code.input.scrollTop, code.input.scrollLeft];
  d.offsets = graph.offsets;
  d.view = { ...graph.view };
}

function activate(doc, { focus = false } = {}) {
  if (state.doc !== doc) {
    stashView();
    closeOverlays();
    state.doc = doc;
    graph.offsets = doc.offsets;
    code.setLanguage(doc.kind === 'anvil' ? 'anvil' : 'text');
    code.input.value = doc.source;
    code.input.setSelectionRange(Math.min(doc.sel[0], doc.source.length), Math.min(doc.sel[1], doc.source.length));
    code.input.scrollTop = doc.scroll[0];
    code.input.scrollLeft = doc.scroll[1];
    code.render();
  }
  applyLayout();
  updateTitle();
  analyze({ refit: !doc.view });
  if (doc.view) {
    graph.view = { ...doc.view };
    graph.applyView();
  }
  files.setActive(relPath(doc.path));
  updateRunButton();
  code.setMarks('occ', null);
  code.setBand(pausedAt && samePath(pausedAt.path, mainPath(doc)) ? pausedAt.line : 0, 'paused');
  if (find.visible) find.update(false);
  saveSession();
  onDocShown(doc);
  if (focus) focusEditor();
}

function focusEditor() {
  if (state.doc.kind === 'none') return;
  if (viewMode() === 'graph') graph.host.focus({ preventScroll: true });
  else code.focus();
}

/** adds a document after the active one */
function addDoc(doc) {
  const at = docs.indexOf(state.doc);
  docs.splice(at < 0 ? docs.length : at + 1, 0, doc);
  return doc;
}

function findDoc(path) {
  const abs = absPath(path);
  return docs.find((d) => d.path && samePath(d.path, abs)) || null;
}

/** opens a file in a tab, or shows its tab; `line` puts the cursor there */
async function openFile(path, { focus = true, line = null, quiet = false } = {}) {
  let doc = findDoc(path);
  if (!doc) {
    let r;
    try {
      r = await api('/api/file/read', { path: absPath(path) });
    } catch (error) {
      if (!quiet) toast(error.message, 'error');
      return null;
    }
    doc = findDoc(r.path) || addDoc(makeDoc({ path: r.path, source: r.text }));
    doc.mtime = r.mtime;
  }
  activate(doc, { focus });
  if (line) revealLine(line);
  return doc;
}

async function openPath(path) {
  return openFile(path);
}

let untitledCount = 0;
function newFile() {
  untitledCount++;
  const name = untitledCount === 1 && !docs.some((d) => d.name === 'untitled.anvil') ? 'untitled.anvil' : `untitled-${untitledCount}.anvil`;
  const doc = addDoc(makeDoc({ name, source: '', saved: '' }));
  activate(doc, { focus: true });
}

async function openExample(name) {
  try {
    const r = await api(`/api/example?name=${encodeURIComponent(name)}`);
    const doc = docs.find((d) => !d.path && d.name === `${name}.anvil` && d.source === r.source) || addDoc(makeDoc({ name: `${name}.anvil`, source: r.source }));
    activate(doc, { focus: true });
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** asks about unsaved changes; resolves to false when the user cancels */
async function confirmClose(doc) {
  if (!isDirty(doc)) return true;
  if (state.doc !== doc) activate(doc);
  const choice = await ask('Unsaved changes', `${doc.name} has changes that are not saved.`, [
    { label: 'Cancel', value: 'cancel' },
    { label: 'Don’t save', value: 'discard' },
    { label: 'Save', value: 'save', primary: true },
  ]);
  if (choice === 'save') return save({ doc });
  return choice === 'discard';
}

async function closeDoc(doc) {
  if (!(await confirmClose(doc))) return false;
  const i = docs.indexOf(doc);
  if (i < 0) return true;
  docs.splice(i, 1);
  if (state.doc === doc) {
    const next = docs[i] || docs[i - 1];
    if (next) activate(next);
    else {
      state.doc = EMPTY;
      code.input.value = '';
      activate(EMPTY);
    }
  } else renderTabs();
  saveSession();
  return true;
}

async function closeDocs(list) {
  for (const d of list) if (!(await closeDoc(d))) return false;
  return true;
}

function cycleTab(step) {
  if (docs.length < 2) return;
  const i = docs.indexOf(state.doc);
  activate(docs[(i + step + docs.length) % docs.length], { focus: true });
}

function revealInFiles(doc = state.doc) {
  const rel = relPath(doc.path);
  if (!rel) return;
  showSide('files');
  files.reveal(rel);
}

// ---- names: definition, occurrences, references, rename ----

/** the name at an offset of the open program: {sym, name, path, start, end} with the declaration's place */
function targetAt(offset) {
  const r = state.result;
  const loaded = state.loaded;
  if (!r || !loaded) return null;
  const sym = symbolAt(r.ast, r, offset);
  if (!sym) return null;
  const d = declSpan(sym.decl);
  const name = sym.decl.name || state.source.slice(sym.span.start, sym.span.end);
  if (!d) return { sym, name, path: null };
  const at = locate(loaded, d.start);
  return { sym, name, path: at.file.path, start: at.offset, end: at.offset + (d.end - d.start), inMain: at.file === loaded.files[0] };
}

const locate = (loaded, offset) => (loaded.locate ? loaded.locate(offset) : { file: loaded.files[0], offset });

let occTimer = null;
function scheduleOccurrences(offset) {
  clearTimeout(occTimer);
  occTimer = setTimeout(() => {
    if (!layout.occurrences || state.doc.kind !== 'anvil' || !state.result || code.input.selectionStart !== code.input.selectionEnd) return code.setMarks('occ', null);
    const t = targetAt(offset);
    if (!t) return code.setMarks('occ', null);
    const spans = [...(t.inMain ? [{ start: t.start, end: t.end }] : []), ...usesOf(state.result, t.sym.decl)];
    const own = spans.filter((sp) => locate(state.loaded, sp.start).file === state.loaded.files[0]);
    code.setMarks('occ', own.length > 1 || t.inMain ? own.map((sp) => ({ start: sp.start, end: sp.end, cls: 'occ' })) : null);
  }, 120);
}

/** goes to where the name under the cursor is declared, in this file or another */
async function goToDefinition(offset = code.input.selectionStart) {
  if (state.doc.kind !== 'anvil') return;
  if (!state.result) return toast('Fix the errors in this file first', 'error');
  const t = targetAt(offset);
  if (!t) return toast('No name here to go to', 'error');
  if (!t.path) return toast(`\`${t.name}\` has no place in the code to go to`, 'error');
  if (t.inMain) return revealOffset(t.start, t.end);
  const doc = await openFile(t.path, { focus: true });
  if (doc) revealOffset(t.start, t.end);
}

async function textOfFile(path) {
  const doc = findDoc(path);
  if (doc) return doc.source;
  if (moduleTexts.has(path) && moduleTexts.get(path) !== null) return moduleTexts.get(path);
  try {
    const text = (await api('/api/file/read', { path })).text;
    moduleTexts.set(path, text);
    return text;
  } catch {
    return null;
  }
}

/** composes the program of a file, fetching the files it uses */
async function composeAt(path, text, overrides = null) {
  for (let i = 0; i < 8; i++) {
    const missing = new Set();
    const loaded = composeProgram(path, text, moduleHost(missing, path, overrides));
    if (!missing.size) return loaded;
    await Promise.all([...missing].map(async (p) => {
      if (moduleTexts.has(p)) return;
      try {
        moduleTexts.set(p, (await api('/api/file/read', { path: p })).text);
      } catch {
        moduleTexts.set(p, null);
      }
    }));
  }
  return null;
}

/**
 * Every place in the project that names the declaration `t`: the open program,
 * and every .anvil file whose program includes the declaring file.
 */
async function projectReferences(t) {
  const out = new Map();
  const collect = (loaded, r) => {
    const f = loaded.files.find((x) => samePath(x.path, t.path));
    if (!f) return;
    const sym = symbolAt(r.ast, r, f.base + t.start);
    const d = sym && declSpan(sym.decl);
    if (!d || d.start !== f.base + t.start) return;
    for (const sp of [d, ...usesOf(r, sym.decl)]) {
      const at = locate(loaded, sp.start);
      out.set(at.file.path + ':' + at.offset, { path: at.file.path, start: at.offset, end: at.offset + (sp.end - sp.start) });
    }
  };
  if (state.loaded && state.result) collect(state.loaded, state.result);
  if (state.workspace) {
    let list = [];
    try {
      list = (await api('/api/files')).files.filter((f) => f.endsWith('.anvil')).slice(0, 400);
    } catch {}
    for (const rel of list) {
      const path = absPath(rel);
      if (samePath(path, mainPath(state.doc))) continue;
      const text = await textOfFile(path);
      // a file that never writes the name cannot use it
      if (text === null || !text.includes(t.name)) continue;
      const loaded = await composeAt(path, text);
      if (!loaded || loaded.error || !loaded.files.some((x) => samePath(x.path, t.path))) continue;
      const r = compile(loaded.src, { file: baseName(path), files: loaded.files, program: loaded.program, emitC: false, mode: 'edit' });
      if (r.ast) collect(loaded, r);
    }
  }
  return [...out.values()].sort((a, b) => (a.path === b.path ? a.start - b.start : a.path.localeCompare(b.path)));
}

/** line, column and the line's text for an offset in a text */
function lineAt(text, offset) {
  const start = text.lastIndexOf('\n', offset - 1) + 1;
  let end = text.indexOf('\n', offset);
  if (end < 0) end = text.length;
  let line = 1;
  for (let i = 0; i < start; i++) if (text.charCodeAt(i) === 10) line++;
  return { line, col: offset - start + 1, text: text.slice(start, end), lineStart: start };
}

async function findReferences(offset = code.input.selectionStart) {
  if (state.doc.kind !== 'anvil') return;
  if (!state.result) return toast('Fix the errors in this file first', 'error');
  const t = targetAt(offset);
  if (!t || !t.path) return toast('No name here to find', 'error');
  setReferences({ busy: true, name: t.name });
  const refs = await projectReferences(t);
  const groups = new Map();
  for (const r of refs) {
    if (!groups.has(r.path)) groups.set(r.path, []);
    groups.get(r.path).push(r);
  }
  const files = [];
  for (const [path, list] of groups) {
    const text = (await textOfFile(path)) || '';
    files.push({ path, items: list.map((r) => ({ ...r, at: lineAt(text, r.start), decl: samePath(path, t.path) && r.start === t.start })) });
  }
  setReferences({ name: t.name, kind: declKind(t.sym.decl), files, count: refs.length });
}

function setReferences(data) {
  $('tab-references').hidden = false;
  showPanel('references');
  const host = $('panel-references');
  $('ref-count').textContent = data.busy ? '…' : String(data.count);
  if (data.busy) return host.replaceChildren(h('div.out-empty', `Finding the places that use ${data.name}…`));
  const head = h('div.ref-head', `${data.count} place${data.count === 1 ? '' : 's'} name the ${data.kind || 'name'} `, h('code', data.name));
  host.replaceChildren(head, ...data.files.flatMap((f) => [
    h('div.ref-file', icon('code', 'tree-icon'), h('span', relPath(f.path) || f.path), h('span.sr-count', String(f.items.length))),
    ...f.items.map((r) => {
      const at = r.at;
      const a = r.start - at.lineStart;
      const b = r.end - at.lineStart;
      return h('button.ref-row' + (r.decl ? '.decl' : ''), {
        title: r.decl ? 'The declaration' : '',
        onclick: async () => {
          const doc = findDoc(f.path) && findDoc(f.path) === state.doc ? state.doc : await openFile(f.path, { focus: true });
          if (doc) revealOffset(r.start, r.end);
        },
      }, h('span.sr-line', String(at.line)), h('span.sr-text', at.text.slice(0, a).trimStart(), h('mark', at.text.slice(a, b)), at.text.slice(b)), r.decl ? h('span.ref-tag', 'declaration') : null);
    }),
  ]));
}

function renameSymbol(offset = code.input.selectionStart) {
  if (state.doc.kind !== 'anvil') return;
  if (!state.result) return toast('Fix the errors in this file first', 'error');
  const t = targetAt(offset);
  if (!t) return toast('Put the cursor on a name to rename it', 'error');
  if (!t.path) return toast(`\`${t.name}\` is built in and cannot be renamed`, 'error');
  openDialog(`Rename ${declKind(t.sym.decl) || 'name'}`, (body, foot, close) => {
    const input = h('input.text-input', { value: t.name, spellcheck: false, style: { width: '100%' } });
    const err = h('div.dialog-error');
    const note = h('div', { style: { color: 'var(--fg-2)', fontSize: '12px' } }, 'Every place in the project that names it changes. Files that are not open come up as unsaved tabs.');
    body.append(h('div', { style: { padding: '12px 16px', display: 'grid', gap: '8px' } }, h('label', { style: { color: 'var(--fg-2)', fontSize: '12px' } }, `New name for ${t.name}`), input, note, err));
    const go = async (force = false) => {
      const name = input.value.trim();
      if (name === t.name) return close();
      const bad = badName(name, t.sym.decl);
      if (bad) {
        err.textContent = bad;
        return;
      }
      err.textContent = '';
      goBtn.disabled = true;
      try {
        const done = await applyRename(t, name, force);
        if (done === 'ask') {
          goBtn.disabled = false;
          goBtn.textContent = 'Rename anyway';
          goBtn.onclick = () => go(true);
          return;
        }
        if (done) close();
      } catch (error) {
        err.textContent = error.message;
        goBtn.disabled = false;
      }
    };
    const goBtn = h('button.btn.btn-primary', { onclick: () => go() }, 'Rename');
    input.addEventListener('keydown', (e) => e.key === 'Enter' && go(goBtn.textContent === 'Rename anyway'));
    foot.append(h('div.grow'), h('button.btn', { onclick: close }, 'Cancel'), goBtn);
    setTimeout(() => input.select(), 0);
    renameError = err;
  }, { width: '460px' });
}
let renameError = null;

/** renames every place; returns 'ask' when the renamed program would have new errors */
async function applyRename(t, name, force) {
  const refs = await projectReferences(t);
  const byPath = new Map();
  for (const r of refs) {
    if (!byPath.has(r.path)) byPath.set(r.path, []);
    byPath.get(r.path).push(r);
  }
  const next = new Map();
  for (const [path, list] of byPath) {
    const text = await textOfFile(path);
    if (text === null) throw new Error(`${baseName(path)} could not be read`);
    let out = text;
    for (const r of [...list].sort((a, b) => b.start - a.start)) {
      if (out.slice(r.start, r.end) !== t.name) throw new Error(`${baseName(path)} changed; check it and try again`);
      out = out.slice(0, r.start) + name + out.slice(r.end);
    }
    next.set(path, out);
  }
  if (!force) {
    // try the renamed program before changing anything
    const main = mainPath(state.doc);
    const loaded = await composeAt(main, next.has(main) ? next.get(main) : state.source, next);
    if (loaded && !loaded.error) {
      const r = compile(loaded.src, { file: state.name, files: loaded.files, program: loaded.program, emitC: false, mode: 'edit' });
      const before = [...state.diagnostics, ...(state.otherDiagnostics || [])].filter((d) => d.severity === 'error').length;
      const after = r.diagnostics.filter((d) => d.severity === 'error');
      if (after.length > before) {
        if (renameError) renameError.textContent = `After the rename the program has ${after.length - before} new error${after.length - before === 1 ? '' : 's'}: ${after[0].message}`;
        return 'ask';
      }
    }
  }
  let files = 0;
  for (const [path, text] of next) {
    files++;
    let doc = findDoc(path);
    if (!doc) {
      // a file that is not open comes up as an unsaved tab
      const saved = (await textOfFile(path)) || '';
      doc = makeDoc({ path, source: saved, saved });
      docs.push(doc);
    }
    if (doc === state.doc) commit(text);
    else {
      doc.undo.push(doc.source);
      doc.source = text;
    }
  }
  renderTabs();
  analyze();
  toast(`Renamed ${refs.length} place${refs.length === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}${files > 1 ? '; save the changed files to keep them' : ''}`);
  return true;
}

// ---- the session: open tabs per project folder ----

function saveSession() {
  if (!state.workspace || restoring) return;
  const open = docs.filter((d) => d.path).map((d) => d.path);
  prefs.sessions = { ...(prefs.sessions || {}), [state.workspace.root]: { open, active: state.doc.path } };
  // keep the ten most recent folders
  const keys = Object.keys(prefs.sessions);
  if (keys.length > 10) delete prefs.sessions[keys[0]];
  savePrefs();
}

let restoring = false;
async function restoreSession() {
  const session = (prefs.sessions || {})[state.workspace.root];
  if (!session) return false;
  restoring = true;
  let any = false;
  try {
    for (const p of session.open || []) {
      let r;
      try {
        r = await api('/api/file/read', { path: p });
      } catch {
        continue;
      }
      if (findDoc(r.path)) continue;
      const doc = makeDoc({ path: r.path, source: r.text });
      doc.mtime = r.mtime;
      docs.push(doc);
      any = true;
    }
  } finally {
    restoring = false;
  }
  if (!any) return false;
  activate(docs.find((d) => d.path === session.active) || docs[0]);
  return true;
}

// ---- files changed on disk ----

async function onDiskChange(paths) {
  files.refresh(paths);
  const changed = new Set(paths);
  // forget used files that changed; the program using them is checked again
  let used = false;
  for (const rel of paths) {
    const abs = absPath(rel);
    if (moduleTexts.has(abs)) {
      moduleTexts.delete(abs);
      used = true;
    }
    if (rel === 'anvil.toml' || rel.startsWith('.anvil/')) loadPackages().then(scheduleAnalysis);
  }
  if (used) scheduleAnalysis();
  for (const doc of docs) {
    const rel = relPath(doc.path);
    if (rel && changed.has(rel)) await reloadFromDisk(doc);
  }
  onFilesChanged(paths);
}

async function reloadFromDisk(doc) {
  let r;
  try {
    r = await api('/api/file/read', { path: doc.path });
  } catch {
    if (!doc.missing) {
      doc.missing = true;
      renderTabs();
    }
    return;
  }
  const wasMissing = doc.missing;
  doc.missing = false;
  doc.mtime = r.mtime;
  if (r.text === doc.saved) {
    if (wasMissing) renderTabs();
    return;
  }
  if (isDirty(doc)) {
    // the unsaved version wins; saving writes it over the new file
    doc.saved = r.text;
    toast(`${doc.name} changed on disk. Your unsaved changes are kept; saving replaces the file.`);
    renderTabs();
    return;
  }
  doc.saved = r.text;
  if (doc === state.doc) commit(r.text);
  else {
    doc.undo.push(doc.source);
    doc.source = r.text;
  }
  renderTabs();
}

function watchDisk() {
  const events = new EventSource(`/api/watch?token=${encodeURIComponent(config.token)}`);
  events.onmessage = (e) => {
    try {
      onDiskChange(JSON.parse(e.data).paths);
    } catch {}
  };
  // a system without file watching still sees changes when the window gets focus
  window.addEventListener('focus', () => {
    for (const doc of docs) if (doc.path) reloadFromDisk(doc);
    files.refresh();
    onFilesChanged(null);
  });
}

// ---- the project folder ----

async function setWorkspace(info) {
  state.workspace = info;
  moduleTexts.clear();
  await loadPackages();
  $('files-title').textContent = info.name;
  $('files-title').title = info.root;
  await files.setRoot(info).catch((error) => toast(error.message, 'error'));
  updateTitle();
  onWorkspace(info);
}

async function openFolderDialog() {
  openDialog('Open folder', (body, foot, close) => {
    const listing = h('div');
    const pathRow = h('div.dialog-path');
    let dir = state.workspace ? state.workspace.root : null;
    const browse = async (d) => {
      try {
        const r = await api(`/api/browse?folders=1${d ? `&dir=${encodeURIComponent(d)}` : ''}`);
        dir = r.dir;
        pathRow.replaceChildren(r.parent ? h('button.icon-btn.small', { 'aria-label': 'Parent folder', onclick: () => browse(r.parent) }, icon('arrow-left')) : '', h('span', r.dir));
        const folders = r.entries.filter((e) => e.dir);
        listing.replaceChildren(...(folders.length ? folders.map((e) => h('button.file-row', { onclick: () => browse(r.dir + SEP() + e.name) }, icon('folder'), h('span', e.name))) : [h('div.out-empty', 'No folders here.')]));
      } catch (error) {
        listing.replaceChildren(h('div.out-empty', error.message));
      }
    };
    body.append(h('div.dialog-section', 'Folder'), pathRow, listing);
    const go = async () => {
      if (!dir) return;
      if (!(await closeDocs([...docs]))) return;
      try {
        const info = await api('/api/workspace', { dir });
        close();
        await setWorkspace(info);
        if (!(await restoreSession())) activate(EMPTY);
      } catch (error) {
        toast(error.message, 'error');
      }
    };
    foot.append(h('div.grow'), h('button.btn', { onclick: close }, 'Cancel'), h('button.btn.btn-primary', { onclick: go }, 'Open this folder'));
    browse(dir);
  }, { width: '560px' });
}

async function quickOpen() {
  let list = [];
  let truncated = false;
  try {
    const r = await api('/api/files');
    list = r.files;
    truncated = r.truncated;
  } catch (error) {
    toast(error.message, 'error');
  }
  const items = [];
  const shown = new Set();
  for (const d of docs) {
    const rel = relPath(d.path);
    if (rel) shown.add(rel);
    items.push({ group: 'Open', label: d.name, detail: rel ? rel : d.path || 'not saved', keywords: rel || d.name, icon: d.kind === 'anvil' ? 'code' : 'file', run: () => activate(d, { focus: true }) });
  }
  for (const rel of list) {
    if (shown.has(rel)) continue;
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    items.push({ group: 'Files', label: name, detail: rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '', keywords: rel, icon: name.endsWith('.anvil') ? 'code' : 'file', run: () => openFile(rel) });
  }
  openPalette({ placeholder: 'Open a file by name…', context: truncated ? ['The folder is large; only the first files are listed.'] : null, items, emptyText: 'No file matches' });
}

async function save({ as = false, doc = state.doc, quiet = false } = {}) {
  if (doc.kind === 'none') return false;
  if (!doc.path || as) return saveAs(doc);
  if (settings.formatOnSave && doc.kind === 'anvil') {
    try {
      const tidy = edits.format(doc.source);
      if (tidy !== doc.source) {
        if (doc === state.doc) commit(tidy);
        else {
          doc.undo.push(doc.source);
          doc.source = tidy;
        }
      }
    } catch {
      // a file that does not parse is saved as it is
    }
  }
  try {
    const r = await api('/api/file/write', { path: doc.path, text: doc.source });
    doc.saved = doc.source;
    doc.mtime = r.mtime;
    doc.missing = false;
    updateTitle();
    if (!quiet) toast(`Saved ${doc.name}`);
    onSaved(doc);
    return true;
  } catch (error) {
    toast(error.message, 'error');
    return false;
  }
}

async function saveAll() {
  for (const d of docs) if (isDirty(d) && !(await save({ doc: d }))) return false;
  return true;
}

function saveAs(doc = state.doc) {
  return new Promise((resolve) => {
    openDialog('Save as', (body, foot, close) => {
      const initial = doc.path ? relPath(doc.path) || doc.path : doc.name;
      const input = h('input.text-input', { value: initial, spellcheck: false, style: { width: '100%' } });
      const err = h('div.dialog-error');
      const where = state.workspace ? state.workspace.root : config.cwd || 'the current folder';
      body.append(h('div', { style: { padding: '12px 16px', display: 'grid', gap: '8px' } }, h('label', { style: { color: 'var(--fg-2)', fontSize: '12px' } }, `File path (relative paths start in ${where})`), input, err));
      const go = async (replace = false) => {
        const target = input.value.trim();
        if (!target) return;
        const full = absPath(target);
        const own = doc.path && samePath(full, doc.path);
        try {
          let r;
          try {
            r = await api('/api/file/write', { path: full, text: doc.source, mustBeNew: !own && !replace });
          } catch (error) {
            if (!/already exists/.test(error.message)) throw error;
            const yes = await ask('Replace the file?', `${baseName(full)} already exists. Replace it with this document?`, [{ label: 'Cancel', value: false }, { label: 'Replace', value: true, primary: true }]);
            if (!yes) return;
            r = await api('/api/file/write', { path: full, text: doc.source });
          }
          const other = findDoc(r.path);
          if (other && other !== doc) docs.splice(docs.indexOf(other), 1);
          doc.path = r.path;
          doc.name = baseName(r.path);
          doc.kind = doc.name.endsWith('.anvil') ? 'anvil' : 'text';
          doc.saved = doc.source;
          doc.mtime = r.mtime;
          doc.missing = false;
          close();
          if (doc === state.doc) {
            code.setLanguage(doc.kind === 'anvil' ? 'anvil' : 'text');
            activate(doc);
          }
          updateTitle();
          files.refresh();
          saveSession();
          toast(`Saved ${doc.name}`);
          onSaved(doc);
          resolve(true);
        } catch (error) {
          err.textContent = error.message;
        }
      };
      input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
      foot.append(h('div.grow'), h('button.btn', { onclick: () => { close(); resolve(false); } }, 'Cancel'), h('button.btn.btn-primary', { onclick: () => go() }, 'Save'));
      setTimeout(() => {
        input.focus();
        const slash = Math.max(input.value.lastIndexOf('/'), input.value.lastIndexOf('\\'));
        const dot = input.value.lastIndexOf('.');
        input.setSelectionRange(slash + 1, dot > slash ? dot : input.value.length);
      }, 0);
    }, { width: '520px' });
  });
}

async function openDialogFiles() {
  let state0 = {};
  try {
    state0 = await api('/api/state');
  } catch {
    // the lists stay empty
  }
  openDialog('Open', (body, foot, close) => {
    const listing = h('div');
    const pathRow = h('div.dialog-path');
    const browse = async (dir) => {
      try {
        const r = await api(`/api/browse${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`);
        pathRow.replaceChildren(r.parent ? h('button.icon-btn.small', { 'aria-label': 'Parent folder', onclick: () => browse(r.parent) }, icon('arrow-left')) : '', h('span', r.dir));
        listing.replaceChildren(...(r.entries.length ? r.entries : [{ none: true }]).map((e) =>
          e.none ? h('div.out-empty', 'No .anvil files here.') : h('button.file-row', {
            onclick: () => {
              if (e.dir) browse(r.dir + SEP() + e.name);
              else {
                close();
                openFile(r.dir + SEP() + e.name);
              }
            },
          }, icon(e.dir ? 'folder' : 'file'), h('span', e.name))));
      } catch (error) {
        listing.replaceChildren(h('div.out-empty', error.message));
      }
    };
    if ((state0.recent || []).length) {
      body.append(h('div.dialog-section', 'Recent'));
      for (const p of state0.recent.slice(0, 5)) body.append(h('button.file-row', { onclick: () => { close(); openFile(p); } }, icon('file'), h('span', baseName(p)), h('span.f-detail', p)));
    }
    body.append(h('div.dialog-section', 'Folder'), pathRow, listing);
    if ((state0.examples || []).length) {
      body.append(h('div.dialog-section', 'Examples'));
      for (const ex of state0.examples) body.append(h('button.file-row', { onclick: () => { close(); openExample(ex.name); } }, icon('file'), h('span', ex.title), h('span.f-detail', ex.about)));
    }
    const pathInput = h('input.text-input', { placeholder: 'path/to/file.anvil', spellcheck: false, style: { flex: '1' } });
    const go = () => {
      if (!pathInput.value.trim()) return;
      close();
      openFile(pathInput.value.trim());
    };
    pathInput.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    foot.append(pathInput, h('button.btn.btn-primary', { onclick: go }, 'Open'));
    browse(state.workspace ? state.workspace.root : null);
  });
}

function formatDocument() {
  if (state.doc.kind !== 'anvil') return;
  if (!needProgram()) return;
  try {
    const tidy = edits.format(state.source);
    if (tidy === state.source) toast('Already formatted');
    else commit(tidy);
  } catch (error) {
    toast(error.message, 'error');
  }
}

// ---- running ----

function setRunStatus(text, cls = '') {
  const el = $('run-status');
  el.textContent = text;
  el.className = 'run-status' + (cls ? ' ' + cls : '');
}

function setRunning(on) {
  $('btn-run').closest('.run-split').hidden = on;
  $('btn-stop').hidden = !on;
}

// ---- run options, kept for each file ----

const RUN_DEFAULTS = { args: '', input: '', mode: 'normal', stats: false };
function runOptionsFor(doc) {
  return { ...RUN_DEFAULTS, ...((prefs.runOptions || {})[mainPath(doc)] || {}) };
}
function setRunOptions(doc, opts) {
  prefs.runOptions = { ...(prefs.runOptions || {}), [mainPath(doc)]: opts };
  savePrefs();
  updateRunButton();
}
function updateRunButton() {
  const opts = runOptionsFor(state.doc);
  $('run-label').textContent = opts.mode === 'normal' ? 'Run' : opts.mode === 'release' ? 'Run release' : 'Run unchecked';
}

/** command-line words: spaces separate them, quotes keep spaces in */
function parseArgs(text) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (const ch of String(text || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (cur || started) out.push(cur);
      cur = '';
      started = false;
    } else cur += ch;
  }
  if (cur || started) out.push(cur);
  return out;
}

const mb = (bytes) => (bytes >= 10 * 1024 * 1024 ? `${Math.round(bytes / 1048576)} MB` : `${(bytes / 1048576).toFixed(1)} MB`);
function statsText(stats) {
  if (!stats) return '';
  const cpu = stats.cpu < 1 ? `${Math.round(stats.cpu * 1000)} ms` : `${stats.cpu.toFixed(2)} s`;
  return ` · ${cpu} CPU · ${mb(stats.peak)} memory at most${stats.heap ? ` (${mb(stats.heap)} of it collected heap)` : ''}`;
}

function openRunOptions({ thenRun = false } = {}) {
  if (state.doc.kind !== 'anvil') return toast('Open an .anvil file first', 'error');
  const doc = state.doc;
  const opts = runOptionsFor(doc);
  openDialog(`Run options · ${doc.name}`, (body, foot, close) => {
    const args = h('input.text-input', { value: opts.args, spellcheck: false, placeholder: 'input.txt --verbose "two words"' });
    const input = h('input.text-input', { value: opts.input, spellcheck: false, placeholder: 'data/input.txt (empty: type input in the Output panel)' });
    const mode = h('select.text-input', ...[
      ['normal', 'Normal: every check on'],
      ['release', 'Release: optimized for this computer, no overflow checks'],
      ['unchecked', 'Unchecked: no checks at all (only for tested code)'],
    ].map(([v, label]) => h('option', { value: v, selected: opts.mode === v }, label)));
    const stats = h('input', { type: 'checkbox', checked: opts.stats });
    const field = (label, el, help) => h('label.run-field', h('span.run-label', label), el, help ? h('span.setting-help', help) : null);
    body.append(h('div.run-options',
      field('Arguments', args, 'What args() returns; quotes keep spaces in one argument'),
      field('Input from a file', input, 'Read by prompt() and input_lines(); relative paths start in the project folder'),
      field('Build', mode, null),
      h('label.setting', stats, h('span', h('span.setting-label', 'Show time and memory'), h('span.setting-help', 'CPU time and the most memory the program used, after it ends')))));
    const save = () => {
      setRunOptions(doc, { args: args.value, input: input.value.trim(), mode: mode.value, stats: stats.checked });
      close();
    };
    foot.append(h('button.btn', { onclick: () => { args.value = ''; input.value = ''; mode.value = 'normal'; stats.checked = false; } }, 'Reset'), h('div.grow'),
      h('button.btn', { onclick: save }, 'Save'),
      h('button.btn.btn-primary', { onclick: () => { save(); if (state.doc === doc) run(); } }, icon('play'), 'Save and run'));
    setTimeout(() => (thenRun ? null : args.focus()), 0);
  }, { width: '560px' });
}

function runMenu() {
  const r = $('btn-run-more').getBoundingClientRect();
  const opts = runOptionsFor(state.doc);
  const anvil = state.doc.kind === 'anvil';
  const pick = (mode) => () => setRunOptions(state.doc, { ...opts, mode });
  openMenu(r.right - 260, r.bottom + 4, [
    { label: 'Run', icon: 'play', keys: 'Ctrl+Enter', disabled: !anvil, run },
    { label: 'Start debugging', icon: 'bug', keys: 'F5', disabled: !anvil, run: () => debug.start() },
    { label: 'Run all tests', icon: 'test', run: () => { showSide('tests'); testsView.runAll(); } },
    'sep',
    { label: 'Normal build', icon: opts.mode === 'normal' ? 'check' : null, disabled: !anvil, run: pick('normal') },
    { label: 'Release build', icon: opts.mode === 'release' ? 'check' : null, disabled: !anvil, run: pick('release') },
    { label: 'Unchecked build', icon: opts.mode === 'unchecked' ? 'check' : null, disabled: !anvil, run: pick('unchecked') },
    { label: 'Show time and memory', icon: opts.stats ? 'check' : null, disabled: !anvil, run: () => setRunOptions(state.doc, { ...opts, stats: !opts.stats }) },
    'sep',
    { label: 'Run options…', icon: 'sliders', disabled: !anvil, run: () => openRunOptions() },
  ]);
}

async function run() {
  if (state.doc.kind !== 'anvil') return toast(state.doc.kind === 'none' ? 'Open an .anvil file to run it' : `${state.name} is not an Anvil program`, 'error');
  if (state.run) await stop();
  if (debug.active) debug.stop(true);
  // the program runs from the editor, but the files it uses are read from disk
  if (settings.saveBeforeRun) for (const d of docs) if (d !== state.doc && d.path && isDirty(d)) await save({ doc: d, quiet: true });
  showPanel('output');
  consoleView.begin(state.name);
  const opts = runOptionsFor(state.doc);
  setRunStatus(opts.mode === 'normal' ? 'Building…' : `Building (${opts.mode})…`);
  setRunning(true);
  let res;
  try {
    res = await api('/api/run', { source: state.source, path: state.path, args: parseArgs(opts.args), input: opts.input ? absPath(opts.input) : null, mode: opts.mode, stats: opts.stats });
  } catch (error) {
    consoleView.note(error.message, 'fail');
    setRunStatus('Failed', 'fail');
    setRunning(false);
    return;
  }
  if (!res.ok) {
    setRunning(false);
    if (res.diagnostics) {
      const n = res.diagnostics.filter((d) => d.severity === 'error').length;
      if (layout.problems) {
        consoleView.note(`Build failed: ${n} error${n === 1 ? '' : 's'}. See Problems.`, 'fail');
        showPanel('problems');
      } else {
        consoleView.note(`Build failed: ${n} error${n === 1 ? '' : 's'}`, 'fail');
        for (const d of res.diagnostics.filter((x) => x.severity === 'error')) consoleView.diagnostic(d, state.name, lineOf(d.start));
      }
      setRunStatus('Build failed', 'fail');
    } else {
      consoleView.note(res.error || 'Build failed', 'fail');
      setRunStatus('Build failed', 'fail');
    }
    return;
  }
  setRunStatus(res.build.cached ? 'Running' : `Built in ${res.build.ms} ms · running`);
  const runInfo = { id: res.id, controller: new AbortController(), typed: res.typed !== false, stats: null };
  state.run = runInfo;
  try {
    const stream = await fetch(`/api/run/${res.id}/events`, { headers: { 'x-anvil-token': config.token }, signal: runInfo.controller.signal });
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (line) handleEvent(JSON.parse(line.slice(6)), runInfo);
      }
    }
  } catch (error) {
    if (error.name !== 'AbortError') consoleView.note(error.message, 'fail');
  }
  if (state.run === runInfo) {
    state.run = null;
    setRunning(false);
  }
}

function handleEvent(ev, runInfo) {
  switch (ev.type) {
    case 'out':
      consoleView.write(ev.data);
      break;
    case 'err':
      consoleView.write(ev.data, true);
      break;
    case 'ask':
      // input from a file needs no typing
      if (runInfo.typed) consoleView.ask();
      break;
    case 'stats':
      runInfo.stats = ev;
      break;
    case 'crash':
      runInfo.crashLine = ev.line;
      break;
    case 'note':
      consoleView.note(ev.text);
      break;
    case 'exit': {
      consoleView.end();
      const secs = ev.ms < 1000 ? `${ev.ms} ms` : `${(ev.ms / 1000).toFixed(2)} s`;
      if (ev.signal) {
        consoleView.note(`Stopped after ${secs}`, '');
        setRunStatus('Stopped');
      } else if (ev.code === 0) {
        consoleView.note(`Finished in ${secs}${statsText(runInfo.stats)}`, 'ok');
        setRunStatus(`Finished in ${secs}`, 'ok');
      } else {
        consoleView.note(`Exited with code ${ev.code} after ${secs}${statsText(runInfo.stats)}`, 'fail');
        setRunStatus(`Exit code ${ev.code}`, 'fail');
        if (runInfo.crashLine) revealLine(runInfo.crashLine);
      }
      break;
    }
  }
}

async function stop() {
  if (debug.active) return debug.stop();
  const r = state.run;
  if (!r) return;
  // the UI stops at once; closing the event stream also makes the server kill the program
  state.run = null;
  setRunning(false);
  r.controller.abort();
  consoleView.end();
  consoleView.note('Stopped');
  setRunStatus('Stopped');
  api(`/api/run/${r.id}/stop`, {}).catch(() => {});
}

// ---- layout chrome ----

function viewMode() {
  return $('editors').dataset.view;
}

function applyLayout() {
  if (!layout.graph && !layout.code) layout.graph = true;
  // the graph is for Anvil programs; other files open in the code view
  const anvil = state.doc.kind === 'anvil';
  const mode = !anvil ? 'code' : layout.graph && layout.code ? 'split' : layout.graph ? 'graph' : 'code';
  $('editors').dataset.view = mode;
  $('tog-graph').setAttribute('aria-pressed', String(layout.graph && anvil));
  $('tog-code').setAttribute('aria-pressed', String(layout.code || !anvil));
  $('tog-graph').disabled = !anvil;
  $('tog-code').disabled = !anvil;
  const none = state.doc.kind === 'none';
  $('no-editor').hidden = !none;
  if (none) $('status-cursor').textContent = '';
  $('btn-run').disabled = !anvil;
  $('btn-save').disabled = none;
  $('btn-format').disabled = !anvil;
  const main = document.querySelector('.main');
  main.classList.toggle('no-sidebar', !layout.sidebar);
  main.classList.toggle('no-activity', !layout.activity);
  for (const el of document.querySelectorAll('.side-view')) el.hidden = el.dataset.side !== layout.side;
  for (const b of document.querySelectorAll('.act-btn[data-side]')) b.setAttribute('aria-selected', String(layout.sidebar && b.dataset.side === layout.side));
  main.classList.toggle('with-agents', layout.agents);
  $('btn-agents').setAttribute('aria-pressed', String(layout.agents));
  $('tab-problems').hidden = !layout.problems;
  if (!layout.problems && prefs.panelTab === 'problems') showPanel('output');
  consoleView.quiet = !layout.runInfo;
  consoleView.root.classList.toggle('quiet', !layout.runInfo);
  $('run-status').hidden = !layout.runInfo;
  prefs.layout = { ...layout };
  delete prefs.view;
  savePrefs();
  requestAnimationFrame(() => {
    if (mode !== 'code' && graph.graph) graph.applyView();
    code.render();
  });
}

function toggleLayout(key) {
  layout[key] = !layout[key];
  if (!layout.graph && !layout.code) layout[key === 'graph' ? 'code' : 'graph'] = true;
  applyLayout();
  if (key === 'agents') {
    if (layout.agents) agents.show().then(() => agents.focus());
    else graph.host.focus({ preventScroll: true });
  }
}

function setView(mode) {
  layout.graph = mode !== 'code';
  layout.code = mode !== 'graph';
  applyLayout();
}

/** shows a sidebar view; `toggle` hides the sidebar when that view is already showing */
function showSide(view, { toggle = false, focus = true } = {}) {
  if (toggle && layout.sidebar && layout.side === view) {
    layout.sidebar = false;
    applyLayout();
    focusEditor();
    return;
  }
  layout.side = view;
  layout.sidebar = true;
  applyLayout();
  const hook = sideViews[view];
  if (hook && hook.shown) hook.shown(focus);
}

function layoutMenu() {
  const r = $('btn-layout').getBoundingClientRect();
  const on = (v) => (v ? 'check' : null);
  openMenu(r.left, r.bottom + 4, [
    { label: 'Graph', icon: on(layout.graph), keys: 'Ctrl+1', run: () => toggleLayout('graph') },
    { label: 'Code', icon: on(layout.code), keys: 'Ctrl+2', run: () => toggleLayout('code') },
    { label: 'Sidebar', icon: on(layout.sidebar), keys: 'Ctrl+B', run: () => toggleLayout('sidebar') },
    { label: 'Activity bar', icon: on(layout.activity), run: () => toggleLayout('activity') },
    { label: 'Agents', icon: on(layout.agents), keys: 'Ctrl+I', run: () => toggleLayout('agents') },
    { label: 'Output panel', icon: on(!$('panel').classList.contains('collapsed')), keys: 'Ctrl+J', run: () => togglePanel() },
    { label: 'Full screen', icon: on(fullScreen()), keys: 'F11', run: toggleFullScreen },
    'sep',
    { label: 'Problems tab', icon: on(layout.problems), run: () => toggleLayout('problems') },
    { label: 'Run details (timing)', icon: on(layout.runInfo), run: () => toggleLayout('runInfo') },
    { label: 'Suggestions while typing', icon: on(layout.suggest), run: () => toggleLayout('suggest') },
    { label: 'Highlight the name under the cursor', icon: on(layout.occurrences), run: () => toggleLayout('occurrences') },
    'sep',
    { label: 'Check for updates…', run: () => updates.open(true) },
    { label: 'Check for updates on start', icon: on(updates.auto), run: () => (updates.auto = !updates.auto) },
  ]);
}

// the desktop app fullscreens its own window; in a browser the page asks the browser
const nativeApp = () => window.webkit?.messageHandlers?.anvil;
let nativeFull = false;
function fullScreen() {
  return nativeApp() ? nativeFull : !!document.fullscreenElement;
}
function toggleFullScreen() {
  if (nativeApp()) {
    nativeApp().postMessage('fullscreen');
    nativeFull = !nativeFull;
  } else if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => toast('The browser did not allow full screen; press F11', 'error'));
}
// F11 in the app goes to the window directly; keep the menu's tick honest
window.addEventListener('resize', () => {
  if (nativeApp()) nativeFull = window.innerWidth >= screen.width && window.innerHeight >= screen.height;
});

function showPanel(which) {
  if (which === 'terminal') setTimeout(() => terminalPanel.shown(), 0);
  const panel = $('panel');
  panel.classList.remove('collapsed');
  for (const t of document.querySelectorAll('.panel-tab')) t.setAttribute('aria-selected', String(t.dataset.panel === which));
  for (const b of document.querySelectorAll('.panel-body')) b.hidden = b.dataset.panel !== which;
  prefs.panelCollapsed = false;
  prefs.panelTab = which;
  savePrefs();
  updatePanelButton();
}

function togglePanel() {
  const panel = $('panel');
  panel.classList.toggle('collapsed');
  prefs.panelCollapsed = panel.classList.contains('collapsed');
  savePrefs();
  updatePanelButton();
}

function updatePanelButton() {
  const collapsed = $('panel').classList.contains('collapsed');
  const b = $('btn-panel');
  b.replaceChildren(icon(collapsed ? 'chevron-up' : 'chevron-down'));
  b.dataset.tip = collapsed ? 'Show panel' : 'Hide panel';
}

function splitter(el, axis, onMove) {
  el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    el.classList.add('dragging');
    document.body.classList.add(axis === 'x' ? 'resizing-col' : 'resizing-row');
    const move = (ev) => onMove(ev);
    const up = () => {
      el.classList.remove('dragging');
      document.body.classList.remove('resizing-col', 'resizing-row');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      savePrefs();
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

function setupChrome() {
  const setIcon = (id, name) => $(id).prepend(icon(name));
  setIcon('btn-new', 'file-plus');
  setIcon('btn-open', 'folder-open');
  setIcon('btn-save', 'save');
  setIcon('btn-undo', 'undo');
  setIcon('btn-redo', 'redo');
  setIcon('btn-format', 'wand');
  setIcon('btn-add', 'plus');
  setIcon('btn-relayout', 'layout');
  setIcon('btn-fit', 'fit');
  setIcon('btn-clear', 'clear');
  $('btn-run').querySelector('.btn-icon').append(icon('play'));
  $('btn-run-more').append(icon('chevron-down'));
  $('btn-run-more').addEventListener('click', runMenu);
  $('btn-stop').querySelector('.btn-icon').append(icon('stop'));
  $('tog-graph').prepend(icon('graph'));
  $('tog-code').prepend(icon('code'));
  $('tog-graph').addEventListener('click', () => toggleLayout('graph'));
  $('tog-code').addEventListener('click', () => toggleLayout('code'));
  setIcon('btn-layout', 'panel');
  setIcon('btn-agents', 'chat');
  $('btn-agents').addEventListener('click', () => toggleLayout('agents'));
  $('btn-layout').addEventListener('click', layoutMenu);
  for (const [el, k] of [[$('btn-run'), 'Ctrl+Enter'], [$('btn-save'), 'Ctrl+S']]) el.dataset.keys = k;

  $('btn-new').addEventListener('click', newFile);
  $('btn-open').addEventListener('click', openDialogFiles);
  $('btn-save').addEventListener('click', () => save());
  $('btn-undo').addEventListener('click', undo);
  $('btn-redo').addEventListener('click', redo);
  $('btn-format').addEventListener('click', formatDocument);
  $('btn-run').addEventListener('click', run);
  $('btn-stop').addEventListener('click', stop);
  $('btn-add').addEventListener('click', () => openNodePalette());
  $('btn-relayout').addEventListener('click', () => graph.resetLayout());
  $('btn-fit').addEventListener('click', () => graph.fit());
  $('btn-clear').addEventListener('click', () => consoleView.clear());
  $('btn-panel').addEventListener('click', togglePanel);
  $('status-problems').addEventListener('click', () => {
    if (layout.problems) showPanel('problems');
    else if (state.diagnostics.length) goToDiagnostic(state.diagnostics[0]);
  });
  for (const t of document.querySelectorAll('.panel-tab')) t.addEventListener('click', () => showPanel(t.dataset.panel));

  const root = document.documentElement;
  if (prefs.sideW) root.style.setProperty('--side-w', `${prefs.sideW}px`);
  if (prefs.panelH) root.style.setProperty('--panel-h', `${prefs.panelH}px`);
  if (prefs.split) root.style.setProperty('--split', `${prefs.split}fr`);
  if (prefs.agentsW) root.style.setProperty('--agents-w', `${prefs.agentsW}px`);
  splitter($('split-agents'), 'x', (e) => {
    prefs.agentsW = clamp(window.innerWidth - e.clientX, 280, Math.max(280, window.innerWidth - 520));
    root.style.setProperty('--agents-w', `${prefs.agentsW}px`);
  });
  splitter($('split-side'), 'x', (e) => {
    prefs.sideW = clamp(e.clientX, 160, 420);
    root.style.setProperty('--side-w', `${prefs.sideW}px`);
  });
  splitter($('split-panel'), 'y', (e) => {
    const content = document.querySelector('.content').getBoundingClientRect();
    prefs.panelH = clamp(content.bottom - e.clientY, 80, content.height - 160);
    root.style.setProperty('--panel-h', `${prefs.panelH}px`);
    $('panel').classList.remove('collapsed');
    updatePanelButton();
  });
  splitter($('split-editors'), 'x', (e) => {
    const r = $('editors').getBoundingClientRect();
    const left = clamp(e.clientX - r.left, 240, r.width - 240);
    prefs.split = +(left / (r.width - left)).toFixed(3);
    root.style.setProperty('--split', `${prefs.split}fr`);
  });

  $('status-compiler').textContent = config.compiler || 'no C compiler found';
  showPanel((prefs.panelTab === 'problems' && !layout.problems) || prefs.panelTab === 'references' ? 'output' : prefs.panelTab || 'output');
  applyLayout();
  if (prefs.panelCollapsed) togglePanel();
  updatePanelButton();
  installTooltips();
}

function setupKeys() {
  document.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    // Ctrl+` shows or hides the terminal; Ctrl+Shift+` opens another
    if (e.ctrlKey && (e.code === 'Backquote' || e.key === '`')) {
      e.preventDefault();
      if (e.shiftKey) {
        showPanel('terminal');
        setTimeout(() => terminalPanel.create(), 0);
      } else toggleTerminal();
      return;
    }
    // inside a terminal every other key belongs to the shell
    if (document.activeElement && document.activeElement.closest && document.activeElement.closest('.term-panel')) return;
    const inCodeView = document.activeElement === code.input;
    // names: only from the code view, so F2 in the file tree still renames a file
    if (inCodeView && !mod && !e.altKey) {
      if (e.key === 'F12') {
        e.preventDefault();
        if (e.shiftKey) findReferences();
        else goToDefinition();
        return;
      }
      if (e.key === 'F2' && !e.shiftKey) {
        e.preventDefault();
        renameSymbol();
        return;
      }
    }
    // debugging: F5, F9, F10, F11 (F11 is full screen when not debugging)
    if (!mod && !e.altKey) {
      if (e.key === 'F5') {
        e.preventDefault();
        if (e.shiftKey) debug.stop();
        else if (debug.active) debug.resume();
        else debug.start();
        return;
      }
      if (e.key === 'F9' && inCodeView && state.doc.kind === 'anvil') {
        e.preventDefault();
        toggleBreakpoint(mainPath(state.doc), lineOf(code.input.selectionStart));
        return;
      }
      if (debug.active && e.key === 'F10') {
        e.preventDefault();
        debug.stepOver();
        return;
      }
      if (debug.active && e.key === 'F11') {
        e.preventDefault();
        if (e.shiftKey) debug.stepOut();
        else debug.stepInto();
        return;
      }
    }
    if (mod && e.shiftKey && e.key === 'F5') {
      e.preventDefault();
      if (debug.active) debug.restart();
      return;
    }
    if (e.key === 'F3' && find.visible) {
      e.preventDefault();
      find.step(e.shiftKey ? -1 : 1);
      return;
    }
    if (mod && !e.shiftKey && !e.altKey && (k === 'f' || k === 'h') && state.doc.kind !== 'none') {
      e.preventDefault();
      if (viewMode() === 'graph') toggleLayout('code');
      find.open({ replace: k === 'h' });
      return;
    }
    // Alt combinations: browsers keep Ctrl+N and Ctrl+W for themselves
    if (e.altKey && !mod && !e.shiftKey) {
      if (k === 'n') {
        e.preventDefault();
        newFile();
        return;
      }
      if (k === 'w') {
        e.preventDefault();
        if (state.doc.kind !== 'none') closeDoc(state.doc);
        return;
      }
      if (/^[1-9]$/.test(e.key)) {
        e.preventDefault();
        const d = e.key === '9' ? docs[docs.length - 1] : docs[Number(e.key) - 1];
        if (d) activate(d, { focus: true });
        return;
      }
    }
    if (e.altKey && e.shiftKey && !mod && (k === 'f' || e.code === 'KeyF')) {
      e.preventDefault();
      formatDocument();
      return;
    }
    if (!mod) return;
    const inCode = document.activeElement === code.input;
    const inInput = !inCode && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
    if (k === 'tab') {
      e.preventDefault();
      cycleTab(e.shiftKey ? -1 : 1);
    } else if (k === 'pagedown' || k === 'pageup') {
      e.preventDefault();
      cycleTab(k === 'pagedown' ? 1 : -1);
    } else if (k === 's') {
      e.preventDefault();
      if (e.altKey) saveAll();
      else save({ as: e.shiftKey });
    } else if (k === 'o' && e.shiftKey) {
      e.preventDefault();
      goToScope();
    } else if (k === 'o') {
      e.preventDefault();
      openDialogFiles();
    } else if (k === 'w' && !e.shiftKey) {
      e.preventDefault();
      if (state.doc.kind !== 'none') closeDoc(state.doc);
    } else if (k === 'n' && !e.shiftKey) {
      e.preventDefault();
      newFile();
    } else if (k === 'b') {
      e.preventDefault();
      toggleLayout('sidebar');
    } else if (k === 'e' && e.shiftKey) {
      e.preventDefault();
      showSide('files');
    } else if (k === 'f' && e.shiftKey) {
      e.preventDefault();
      showSide('search');
    } else if (k === 'g' && e.shiftKey) {
      e.preventDefault();
      showSide('git');
    } else if (k === 'd' && e.shiftKey) {
      e.preventDefault();
      showSide('debug');
    } else if (k === 'i' && !e.shiftKey) {
      e.preventDefault();
      toggleLayout('agents');
    } else if (k === 'enter') {
      e.preventDefault();
      run();
    } else if (k === '1' || k === '2') {
      e.preventDefault();
      toggleLayout(k === '1' ? 'graph' : 'code');
    } else if (k === 'j') {
      e.preventDefault();
      togglePanel();
    } else if ((k === 'z' || k === 'y') && !inCode && !inInput) {
      e.preventDefault();
      if (k === 'y' || e.shiftKey) redo();
      else undo();
    } else if (k === 'p' && !e.shiftKey) {
      e.preventDefault();
      quickOpen();
    } else if (k === 'p' && e.shiftKey) {
      e.preventDefault();
      openCommandPalette();
    } else if (k === ',') {
      e.preventDefault();
      openSettings();
    } else if (k === 'g' && !e.shiftKey && state.doc.kind !== 'none') {
      e.preventDefault();
      goToLine();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (docs.some(isDirty)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

// ---- every command, for the palette (Ctrl+Shift+P) ----

function commandList() {
  const anvil = state.doc.kind === 'anvil';
  const open = state.doc.kind !== 'none';
  const cmd = (group, label, run, { keys = '', icon: ic = null, when = true } = {}) => (when ? { group, label, detail: keys ? keyLabel(keys) : '', keys, icon: ic, run } : null);
  return [
    cmd('File', 'New file', newFile, { keys: 'Alt+N', icon: 'file-plus' }),
    cmd('File', 'Open a file in this folder…', quickOpen, { keys: 'Ctrl+P', icon: 'search' }),
    cmd('File', 'Open…', openDialogFiles, { keys: 'Ctrl+O', icon: 'folder-open' }),
    cmd('File', 'Open folder…', openFolderDialog, { icon: 'folder' }),
    cmd('File', 'Save', () => save(), { keys: 'Ctrl+S', icon: 'save', when: open }),
    cmd('File', 'Save as…', () => save({ as: true }), { keys: 'Ctrl+Shift+S', when: open }),
    cmd('File', 'Save all', saveAll, { keys: 'Ctrl+Alt+S' }),
    cmd('File', 'Close tab', () => closeDoc(state.doc), { keys: 'Alt+W', icon: 'x', when: open }),
    cmd('File', 'Close all tabs', () => closeDocs([...docs]), { when: docs.length > 0 }),
    cmd('File', 'Show the file in Files', () => revealInFiles(), { icon: 'files', when: !!relPath(state.path) }),
    cmd('Edit', 'Undo', undo, { keys: 'Ctrl+Z', icon: 'undo', when: open }),
    cmd('Edit', 'Redo', redo, { keys: 'Ctrl+Shift+Z', icon: 'redo', when: open }),
    cmd('Edit', 'Find', () => find.open(), { keys: 'Ctrl+F', icon: 'search', when: open }),
    cmd('Edit', 'Replace', () => find.open({ replace: true }), { keys: 'Ctrl+H', icon: 'replace', when: open }),
    cmd('Edit', 'Find in files', () => showSide('search'), { keys: 'Ctrl+Shift+F', icon: 'search' }),
    cmd('Edit', 'Format document', formatDocument, { keys: 'Shift+Alt+F', icon: 'wand', when: anvil }),
    cmd('Edit', 'Go to line…', goToLine, { keys: 'Ctrl+G', when: open }),
    cmd('Code', 'Go to definition', () => goToDefinition(), { keys: 'F12', when: anvil }),
    cmd('Code', 'Find references', () => findReferences(), { keys: 'Shift+F12', when: anvil }),
    cmd('Code', 'Rename symbol…', () => renameSymbol(), { keys: 'F2', when: anvil }),
    cmd('Code', 'Go to a function, type or test…', goToScope, { keys: 'Ctrl+Shift+O', when: anvil }),
    cmd('Code', 'Add a node', () => openNodePalette(), { keys: 'Space', icon: 'plus', when: anvil }),
    cmd('Run', 'Run', run, { keys: 'Ctrl+Enter', icon: 'play', when: anvil }),
    cmd('Run', 'Run options…', () => openRunOptions(), { icon: 'sliders', when: anvil }),
    cmd('Run', 'Stop', stop, { icon: 'stop', when: !!state.run || debug.active }),
    cmd('Run', 'Start debugging', () => debug.start(), { keys: 'F5', icon: 'bug', when: anvil && !debug.active }),
    cmd('Run', 'Run all tests', () => { showSide('tests'); testsView.runAll(); }, { icon: 'test' }),
    cmd('Run', 'Continue', () => debug.resume(), { keys: 'F5', icon: 'continue', when: debug.active }),
    cmd('Run', 'Step over', () => debug.stepOver(), { keys: 'F10', icon: 'step-over', when: debug.active }),
    cmd('Run', 'Step into', () => debug.stepInto(), { keys: 'F11', icon: 'step-into', when: debug.active }),
    cmd('Run', 'Step out', () => debug.stepOut(), { keys: 'Shift+F11', icon: 'step-out', when: debug.active }),
    cmd('Run', 'Toggle a breakpoint on this line', () => toggleBreakpoint(mainPath(state.doc), lineOf(code.input.selectionStart)), { keys: 'F9', when: anvil }),
    cmd('Run', 'Clear the output', () => consoleView.clear(), { icon: 'clear' }),
    cmd('View', 'Terminal', toggleTerminal, { keys: 'Ctrl+`', icon: 'terminal' }),
    cmd('View', 'New terminal', () => { showPanel('terminal'); setTimeout(() => terminalPanel.create(), 0); }, { keys: 'Ctrl+Shift+`', icon: 'terminal' }),
    cmd('View', 'Files', () => showSide('files'), { keys: 'Ctrl+Shift+E', icon: 'files' }),
    cmd('View', 'Search', () => showSide('search'), { keys: 'Ctrl+Shift+F', icon: 'search' }),
    cmd('View', 'Source control', () => showSide('git'), { keys: 'Ctrl+Shift+G', icon: 'git' }),
    cmd('View', 'Run and debug', () => showSide('debug'), { keys: 'Ctrl+Shift+D', icon: 'bug' }),
    cmd('View', 'Tests', () => showSide('tests'), { icon: 'test' }),
    cmd('View', 'Outline', () => showSide('outline'), { icon: 'list' }),
    cmd('View', `${layout.graph ? 'Hide' : 'Show'} the graph`, () => toggleLayout('graph'), { keys: 'Ctrl+1', icon: 'graph' }),
    cmd('View', `${layout.code ? 'Hide' : 'Show'} the code`, () => toggleLayout('code'), { keys: 'Ctrl+2', icon: 'code' }),
    cmd('View', `${layout.sidebar ? 'Hide' : 'Show'} the sidebar`, () => toggleLayout('sidebar'), { keys: 'Ctrl+B' }),
    cmd('View', `${layout.activity ? 'Hide' : 'Show'} the activity bar`, () => toggleLayout('activity')),
    cmd('View', 'Show or hide the panel', togglePanel, { keys: 'Ctrl+J', icon: 'panel' }),
    cmd('View', 'Agents', () => toggleLayout('agents'), { keys: 'Ctrl+I', icon: 'chat' }),
    cmd('View', 'Full screen', toggleFullScreen, { keys: 'F11' }),
    cmd('View', 'Next tab', () => cycleTab(1), { keys: 'Ctrl+Tab', when: docs.length > 1 }),
    cmd('View', 'Previous tab', () => cycleTab(-1), { keys: 'Ctrl+Shift+Tab', when: docs.length > 1 }),
    cmd('Anvil IDE', 'Settings', openSettings, { keys: 'Ctrl+,', icon: 'gear' }),
    cmd('Anvil IDE', 'Check for updates…', () => updates.open(true)),
  ].filter(Boolean);
}

function toggleTerminal() {
  const showing = prefs.panelTab === 'terminal' && !$('panel').classList.contains('collapsed');
  if (showing) {
    togglePanel();
    focusEditor();
  } else {
    showPanel('terminal');
    setTimeout(() => terminalPanel.focus(), 50);
  }
}

function openCommandPalette() {
  openPalette({ placeholder: 'Run a command…', items: commandList(), emptyText: 'No command matches' });
}

function goToLine() {
  const lines = state.source.split('\n').length;
  openPalette({
    placeholder: `Line number, 1 to ${lines}`,
    items: [],
    emptyText: 'Type a line number and press Enter',
    onEnter: (text) => {
      const n = Number.parseInt(text, 10);
      if (!(n >= 1)) return false;
      if (viewMode() === 'graph') toggleLayout('code');
      revealLine(Math.min(n, lines));
      code.focus();
      return true;
    },
  });
}

// ---- settings ----

function openSettings() {
  openDialog('Settings', (body, foot, close) => {
    const row = (label, help, get, set) => {
      const box = h('input', { type: 'checkbox', checked: get() });
      box.addEventListener('change', () => set(box.checked));
      return h('label.setting', box, h('span', h('span.setting-label', label), help ? h('span.setting-help', help) : null));
    };
    const view = (key, label, help) => row(label, help, () => layout[key], (v) => {
      if (layout[key] !== v) toggleLayout(key);
    });
    const opt = (key, label, help) => row(label, help, () => settings[key], (v) => {
      settings[key] = v;
      saveSettings();
    });
    body.append(h('div.settings',
      h('div.settings-group', 'Editing'),
      view('suggest', 'Suggestions while typing', 'A strip of likely next words under the cursor; Tab takes the first'),
      view('occurrences', 'Highlight the name under the cursor', 'Marks every place in the file that names the same thing'),
      opt('formatOnSave', 'Format on save', 'Tidies .anvil files the way Format document does'),
      h('div.settings-group', 'Running'),
      opt('saveBeforeRun', 'Save files before running', 'A program reads the files it uses from disk'),
      h('div.settings-group', 'Layout'),
      view('graph', 'Graph', null),
      view('code', 'Code', null),
      view('sidebar', 'Sidebar', null),
      view('activity', 'Activity bar', null),
      view('problems', 'Problems tab', null),
      view('runInfo', 'Run details (timing)', null),
      h('div.settings-group', 'Updates'),
      row('Check for updates on start', null, () => updates.auto, (v) => (updates.auto = v))));
    foot.append(h('div.grow'), h('button.btn.btn-primary', { onclick: close }, 'Done'));
  }, { width: '520px' });
}

function goToScope() {
  if (!state.program) return;
  const items = scopesOf(state.program).map((sc) => ({
    group: '', label: sc.kind === 'main' ? 'Program' : sc.kind === 'method' ? `${sc.owner}.${sc.name}` : sc.name,
    detail: sc.kind === 'main' ? 'top level' : sc.detail, icon: { main: 'entry', fn: 'call', method: 'call', type: 'type', enum: 'type', test: 'test' }[sc.kind],
    run: () => openScope(sc.id),
  }));
  openPalette({ placeholder: 'Go to a function, type or test in this file…', items });
}

// ---- start ----

// ---- sidebar views ----

const files = new FilesView($('files-body'), {
  api,
  prefs,
  savePrefs,
  actions: {
    open: (rel, { focus = false } = {}) => openFile(rel, { focus }),
    run: async (rel) => {
      const doc = await openFile(rel);
      if (doc) run();
    },
    renamed: (from, to) => {
      for (const d of docs) {
        if (!d.path) continue;
        if (samePath(d.path, from) || d.path.startsWith(from + SEP())) {
          d.path = to + d.path.slice(from.length);
          d.name = baseName(d.path);
          d.kind = d.name.endsWith('.anvil') ? 'anvil' : 'text';
          if (d === state.doc) {
            code.setLanguage(d.kind === 'anvil' ? 'anvil' : 'text');
            applyLayout();
            analyze();
          }
        }
      }
      updateTitle();
      saveSession();
    },
    removed: (abs) => {
      for (const d of docs) if (d.path && (samePath(d.path, abs) || d.path.startsWith(abs + SEP()))) d.missing = true;
      renderTabs();
    },
    search: (dir) => {
      showSide('search');
      if (sideViews.search && sideViews.search.within) sideViews.search.within(dir);
    },
    abs: (rel) => absPath(rel),
  },
});

// views add themselves here: {shown(focus)}
const search = new SearchView($('search-body'), {
  api,
  prefs,
  savePrefs,
  openAt: async (rel, line, col, length) => {
    const doc = await openFile(rel, { focus: true });
    if (!doc) return;
    const start = offsetOfLine(line) + col - 1;
    revealOffset(start, start + length);
  },
  openDocs: () => docs.map((d) => ({ rel: relPath(d.path), doc: d })),
  replaceInDoc: (doc, text) => {
    if (doc === state.doc) commit(text);
    else {
      doc.undo.push(doc.source);
      doc.source = text;
      renderTabs();
    }
  },
});

/** the selected text, when it is short enough to search for */
function selectedText() {
  if (document.activeElement !== code.input) return '';
  const t = code.input.value.slice(code.input.selectionStart, code.input.selectionEnd);
  return t && !t.includes('\n') && t.length < 200 ? t : '';
}

// other parts of the IDE follow these events (see onDocShown and the rest below)
const listeners = { doc: [], files: [], saved: [], workspace: [] };

// ---- source control ----

const git = new GitView($('git-body'), $('git-actions'), {
  api,
  prefs,
  savePrefs,
  open: (rel) => openFile(rel, { focus: true }),
  decorate: (map) => files.setDecorations(map),
  badge: (n) => setBadge('git', n),
  refreshDocs: () => {
    for (const d of docs) if (d.path) reloadFromDisk(d);
    files.refresh();
    baseTexts.clear();
    refreshGitMarks(0);
  },
});

/** a number on an activity bar button (changed files, failed tests) */
function setBadge(view, n) {
  const b = document.querySelector(`.act-btn[data-side="${view}"]`);
  if (!b) return;
  let badge = b.querySelector('.act-badge');
  if (!n) return badge && badge.remove();
  if (!badge) b.append((badge = h('span.act-badge')));
  badge.textContent = n > 99 ? '99+' : String(n);
}

// the committed text of open files, for change marks in the gutter
const baseTexts = new Map();
let gutterChanges = [];
let gitMarkTimer = null;
function refreshGitMarks(delay = 350) {
  clearTimeout(gitMarkTimer);
  gitMarkTimer = setTimeout(async () => {
    const doc = state.doc;
    if (!doc.path || !state.workspace || !state.workspace.git) {
      gutterChanges = [];
      return applyGutter();
    }
    if (!baseTexts.has(doc.path)) {
      try {
        baseTexts.set(doc.path, (await api('/api/git/base', { path: doc.path })).text);
      } catch {
        baseTexts.set(doc.path, null);
      }
    }
    if (doc !== state.doc) return;
    const base = baseTexts.get(doc.path);
    const titles = { add: 'Added since the last commit', mod: 'Changed since the last commit', del: 'Lines removed here since the last commit' };
    gutterChanges = base === null ? [] : lineChanges(base, doc.source).map((c) => ({ line: c.line, cls: 'chg-' + c.kind, title: titles[c.kind] }));
    applyGutter();
  }, delay);
}
// other gutter marks (breakpoints) join these
const gutterSources = [() => gutterChanges];
function applyGutter() {
  code.setDecorations(gutterSources.flatMap((f) => f()));
}

let gitTimer = null;
function scheduleGit(delay = 600) {
  clearTimeout(gitTimer);
  gitTimer = setTimeout(() => git.refresh(), delay);
}
listeners.doc.push(() => refreshGitMarks(0));
listeners.saved.push(() => scheduleGit(300));
listeners.files.push((paths) => {
  // a commit, checkout or pull changes what the gutter compares with
  if (!paths || paths.some((p) => p === '.git/index' || p.startsWith('.git/HEAD'))) baseTexts.clear();
  scheduleGit();
  refreshGitMarks();
});
listeners.workspace.push(() => {
  baseTexts.clear();
  git.refresh();
});

// ---- breakpoints and the debugger ----

// file path -> Map(line -> {off}); unsaved files use the path they would have in the folder
const breakpoints = new Map(Object.entries(prefs.breakpoints || {}).map(([p, list]) => [p, new Map(list.map((b) => [b.line, { off: !!b.off }]))]));
function saveBreakpoints() {
  prefs.breakpoints = Object.fromEntries([...breakpoints].filter(([, m]) => m.size).map(([p, m]) => [p, [...m].map(([line, b]) => ({ line, off: b.off }))]));
  savePrefs();
}
function breakpointList() {
  return [...breakpoints].flatMap(([path, m]) => [...m].map(([line, b]) => ({ path, line, off: b.off }))).sort((a, b) => (a.path === b.path ? a.line - b.line : a.path.localeCompare(b.path)));
}
/** how: 'toggle', 'on', 'off' or 'remove' */
function toggleBreakpoint(path, line, how = 'toggle') {
  let m = breakpoints.get(path);
  if (!m) breakpoints.set(path, (m = new Map()));
  if (how === 'remove' || (how === 'toggle' && m.has(line))) m.delete(line);
  else m.set(line, { off: how === 'off' });
  if (!m.size) breakpoints.delete(path);
  saveBreakpoints();
  applyGutter();
  debug.syncBreakpoints();
  debug.render();
}

let pausedAt = null; // {path, line}
gutterSources.push(() => {
  const key = mainPath(state.doc);
  const m = breakpoints.get(key);
  const out = m ? [...m].map(([line, b]) => ({ line, cls: b.off ? 'bp-off' : 'bp', title: b.off ? 'Breakpoint (off)' : 'Breakpoint' })) : [];
  if (pausedAt && samePath(pausedAt.path, key)) out.push({ line: pausedAt.line, cls: 'paused', title: 'Paused here' });
  return out;
});

async function showPaused(at, reason) {
  pausedAt = at;
  if (!at) {
    code.setBand(0);
    applyGutter();
    return;
  }
  if (!samePath(at.path, mainPath(state.doc))) await openFile(at.path, { focus: false });
  if (layout.side !== 'debug' || !layout.sidebar) showSide('debug', { focus: false });
  if (viewMode() === 'graph') toggleLayout('code');
  const start = offsetOfLine(at.line);
  code.setBand(at.line, reason === 'error' ? 'error' : reason === 'frame' ? 'frame' : 'paused');
  code.reveal(start, start, { focus: false, flash: false });
  applyGutter();
}

const debug = new Debugger($('debug-body'), {
  token: config.token,
  console: consoleView,
  prepare: async () => {
    if (state.doc.kind !== 'anvil') {
      toast('Open an .anvil file to debug it', 'error');
      return null;
    }
    const main = mainPath(state.doc);
    const loaded = await composeAt(main, state.source);
    if (!loaded || loaded.error) {
      toast(loaded && loaded.error ? `${loaded.error.file || state.name}: ${loaded.error.message}` : 'The files this program uses could not be read', 'error');
      return null;
    }
    showPanel('output');
    const lines = loaded.src.split('\n');
    return { name: state.name, main, src: loaded.src, files: loaded.files, program: loaded.program, lines, lineCount: lines.length, args: parseArgs(runOptionsFor(state.doc).args) };
  },
  fileOfLine: (job, line) => {
    let f = job.files[0];
    for (const x of job.files) if (line >= x.startLine) f = x;
    return { path: f.path, line: line - f.startLine + 1 };
  },
  lineOf: (job, path, line) => {
    const f = job.files.find((x) => samePath(x.path, path));
    return f ? f.startLine + line - 1 : 0;
  },
  breakpoints: breakpointList,
  toggleBreakpoint,
  showPaused,
  open: async (path, line) => {
    const doc = samePath(path, mainPath(state.doc)) ? state.doc : await openFile(path, { focus: true });
    if (doc) revealLine(line);
  },
  onState: (on) => {
    setRunning(on);
    setRunStatus(on ? 'Debugging' : '');
  },
});

// ---- the terminal ----

const terminalPanel = new TerminalPanel($('panel-terminal'), {
  api,
  token: config.token,
  visible: () => prefs.panelTab === 'terminal' && !$('panel').classList.contains('collapsed'),
});

// ---- tests ----

const testsView = new TestsView($('tests-body'), $('tests-actions'), {
  api,
  files: async () => {
    try {
      return (await api('/api/files')).files;
    } catch {
      return [];
    }
  },
  text: (path) => textOfFile(path),
  abs: (rel) => absPath(rel),
  rel: (abs) => relPath(abs),
  // an open file's tests run as they are on screen
  source: (path) => (findDoc(path) ? findDoc(path).source : undefined),
  open: async (path, line) => {
    const doc = samePath(path, mainPath(state.doc)) ? state.doc : await openFile(path, { focus: true });
    if (doc) revealLine(line);
  },
  badge: (n) => setBadge('tests', n),
  beforeRun: async () => {
    if (settings.saveBeforeRun) for (const d of docs) if (d.path && isDirty(d)) await save({ doc: d, quiet: true });
  },
});
listeners.saved.push((doc) => doc.path && testsView.rescanFile(doc.path, doc.source));

const sideViews = {
  tests: { shown: () => testsView.show() },
  debug: { shown: () => debug.render() },
  git: { shown: (focus) => git.show(focus) },
  files: { shown: (focus) => focus && files.list.focus() },
  search: { shown: (focus) => search.shown(focus, selectedText()), within: (dir) => search.within(dir) },
  outline: { shown: () => {} },
};

// other parts of the IDE follow these events
function onDocShown(doc) {
  for (const fn of listeners.doc) fn(doc);
}
function onFilesChanged(paths) {
  for (const fn of listeners.files) fn(paths);
}
function onSaved(doc) {
  for (const fn of listeners.saved) fn(doc);
}
function onWorkspace(info) {
  for (const fn of listeners.workspace) fn(info);
}

function renderNoEditor() {
  const keys = [
    ['New file', 'Alt+N', newFile],
    ['Open a file in this folder', 'Ctrl+P', quickOpen],
    ['Open…', 'Ctrl+O', openDialogFiles],
    ['Open folder…', '', openFolderDialog],
    ['Find in files', 'Ctrl+Shift+F', () => showSide('search')],
  ];
  $('no-editor').replaceChildren(h('div.no-editor-box',
    h('div.brand-mark', document.querySelector('.brand svg').cloneNode(true)),
    h('div.no-editor-keys', ...keys.flatMap(([label, k, fn]) => [h('button', { onclick: fn }, label), k ? h('kbd', keyLabel(k)) : h('span')]))));
}

function setupViews() {
  for (const b of document.querySelectorAll('.act-btn[data-side]')) {
    b.prepend(icon({ files: 'files', search: 'search', git: 'git', debug: 'bug', tests: 'test', outline: 'list' }[b.dataset.side]));
    b.addEventListener('click', () => showSide(b.dataset.side, { toggle: true }));
  }
  $('btn-settings').prepend(icon('gear'));
  $('btn-settings').addEventListener('click', openSettings);
  const btn = (id, name, fn) => {
    $(id).prepend(icon(name));
    $(id).addEventListener('click', fn);
  };
  btn('files-new', 'file-plus', () => files.startNew(undefined, false));
  btn('files-new-folder', 'folder-plus', () => files.startNew(undefined, true));
  btn('files-refresh', 'refresh', () => files.refresh());
  btn('files-collapse', 'collapse', () => files.collapseAll());
  btn('files-open-folder', 'folder-open', openFolderDialog);
  renderNoEditor();
}

async function start() {
  setupChrome();
  setupViews();
  setupKeys();
  let initial = null;
  try {
    initial = await api('/api/state');
    state.examples = initial.examples || [];
    state.recent = initial.recent || [];
  } catch (error) {
    toast(`Cannot reach the Anvil server: ${error.message}`, 'error');
  }
  // the desktop launchers stop the server when no window is connected
  if (config.exitWhenClosed) new EventSource(`/api/alive?token=${encodeURIComponent(config.token)}`);
  if (layout.agents) agents.show();
  updates.start();
  if (initial && initial.workspace) {
    await setWorkspace(initial.workspace);
    watchDisk();
  }
  const restored = initial && initial.workspace ? await restoreSession() : false;
  if (initial && initial.file && initial.source !== null) await openFile(initial.file, { focus: false });
  else if (!restored && initial && initial.examples.some((e) => e.name === 'shop')) await openExample('shop');
  else if (!restored) activate(EMPTY);
  if (state.doc.kind === 'anvil' && layout.graph) graph.host.focus({ preventScroll: true });
  else focusEditor();
}

// for the desktop apps: whether closing would lose work, and opening a file from the system
window.anvilUnsaved = () => docs.some(isDirty);
window.anvilOpenPath = (path) => openPath(path);

start();
window.addEventListener('resize', () => closeOverlays());
