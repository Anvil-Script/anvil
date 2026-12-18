// The Anvil editor. The source text is the single truth: the code view edits
// it directly, the graph view edits it through AST operations, and both views
// are redrawn from it after every change.

import { compile } from '/src/compiler.js';
import { parseExpression } from '/src/parser.js';
import { printType, printExpr } from '/src/printer.js';
import { h, richText, clamp } from './dom.js';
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
import { prune, show } from '/src/types.js';

const config = window.ANVIL_CONFIG || { token: '', version: '?' };
const $ = (id) => document.getElementById(id);
// a file's name from its path; Windows paths use backslashes
const baseName = (p) => String(p).split(/[\\/]/).pop();
const prefs = JSON.parse(localStorage.getItem('anvil.prefs') || '{}');
const savePrefs = () => localStorage.setItem('anvil.prefs', JSON.stringify(prefs));

// what is on screen; every part can be hidden, and the choice is remembered
const layout = { graph: true, code: true, outline: true, problems: true, runInfo: true, suggest: true, agents: false, ...(prefs.layout || {}) };
if (prefs.view && !prefs.layout) {
  layout.graph = prefs.view !== 'code';
  layout.code = prefs.view !== 'graph';
}

const state = {
  path: null, // absolute path of the open file, or null for an unsaved one
  name: 'untitled.anvil',
  source: '',
  saved: '',
  program: null, // the last AST that parsed
  types: new WeakMap(),
  diagnostics: [],
  syntaxError: null,
  scopeId: 'main',
  display: new Map(),
  undo: [],
  redo: [],
  typingSince: 0,
  run: null,
  examples: [],
  recent: [],
};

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
  },
  onCursor: ({ line, col, offset }) => {
    $('status-cursor').textContent = `Ln ${line}, Col ${col}`;
    followCursor(offset);
  },
  onUndo: () => undo(),
  onRedo: () => redo(),
});

const consoleView = new OutputConsole($('panel-output'), {
  onInput: (text) => {
    if (state.run) api(`/api/run/${state.run.id}/input`, { text }).catch(() => {});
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

// ---- analysis ----

let analysisTimer = null;
function scheduleAnalysis() {
  clearTimeout(analysisTimer);
  analysisTimer = setTimeout(() => analyze(), 220);
}

function analyze({ refit = false } = {}) {
  clearTimeout(analysisTimer);
  const result = compile(state.source, { file: state.name, emitC: false });
  state.diagnostics = result.diagnostics;
  if (result.ast) {
    state.program = result.ast;
    state.types = result.types || new WeakMap();
    state.syntaxError = null;
  } else {
    state.syntaxError = result.diagnostics.find((d) => d.syntax) || result.diagnostics[0] || null;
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
  }
  crumbs.replaceChildren(...parts);
}

function renderProblems() {
  const host = $('panel-problems');
  const list = state.diagnostics;
  const errors = list.filter((d) => d.severity === 'error').length;
  const count = $('problem-count');
  count.textContent = String(list.length);
  count.classList.toggle('err', errors > 0);
  if (!list.length) {
    host.replaceChildren(h('div.out-empty', 'No problems found.'));
    return;
  }
  host.replaceChildren(...list.map((d) => {
    const line = lineOf(d.start);
    const col = d.start - state.source.lastIndexOf('\n', d.start - 1);
    return h('button.problem.' + d.severity, { onclick: () => goToDiagnostic(d) },
      icon(d.severity === 'warning' ? 'warning' : 'error'),
      h('div', h('div.p-msg', ...richText(d.message)), d.hint ? h('div.p-help', 'help: ', ...richText(d.hint)) : null),
      h('span.p-loc', `${state.name}:${line}:${col}`));
  }));
}

function renderStatus() {
  const errors = state.diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = state.diagnostics.length - errors;
  $('status-errors').replaceChildren(h('span.sev' + (errors ? '.has-err' : ''), icon('error'), String(errors)));
  $('status-warnings').replaceChildren(h('span.sev' + (warnings ? '.has-warn' : ''), icon('warning'), String(warnings)));
}

function updateTitle() {
  const dirty = state.source !== state.saved;
  $('doc-name').textContent = state.name;
  $('doc-dirty').hidden = !dirty;
  $('code-file').textContent = state.name;
  document.title = `${dirty ? '● ' : ''}${state.name} — Anvil IDE`;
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

// ---- files ----

async function confirmDiscard() {
  if (state.source === state.saved) return true;
  const choice = await ask('Unsaved changes', `${state.name} has changes that are not saved.`, [
    { label: 'Cancel', value: 'cancel' },
    { label: 'Discard', value: 'discard' },
    { label: 'Save', value: 'save', primary: true },
  ]);
  if (choice === 'save') return save();
  return choice === 'discard';
}

function load({ path, name, source }) {
  state.path = path;
  state.name = name || (path ? baseName(path) : 'untitled.anvil');
  state.source = source;
  state.saved = path ? source : '';
  state.undo = [];
  state.redo = [];
  state.display = new Map();
  state.scopeId = 'main';
  graph.offsets.clear();
  code.setValue(source);
  updateTitle();
  analyze({ refit: true });
}

async function newFile() {
  if (!(await confirmDiscard())) return;
  load({ path: null, name: 'untitled.anvil', source: '-- untitled.anvil\n\nprint("Hello from Anvil!")\n' });
  state.saved = '';
  updateTitle();
}

async function openPath(path) {
  try {
    const r = await api('/api/open', { path });
    load({ path: r.path, source: r.source });
    toast(`Opened ${r.baseName(path)}`);
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function openExample(name) {
  try {
    const r = await api(`/api/example?name=${encodeURIComponent(name)}`);
    load({ path: null, name: `${name}.anvil`, source: r.source });
    state.saved = r.source;
    updateTitle();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function openDialogFiles() {
  if (!(await confirmDiscard())) return;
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
              if (e.dir) browse(r.dir + '/' + e.name);
              else {
                close();
                openPath(r.dir + '/' + e.name);
              }
            },
          }, icon(e.dir ? 'folder' : 'file'), h('span', e.name))));
      } catch (error) {
        listing.replaceChildren(h('div.out-empty', error.message));
      }
    };
    if ((state0.recent || []).length) {
      body.append(h('div.dialog-section', 'Recent'));
      for (const p of state0.recent.slice(0, 5)) body.append(h('button.file-row', { onclick: () => { close(); openPath(p); } }, icon('file'), h('span', baseName(p)), h('span.f-detail', p)));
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
      openPath(pathInput.value.trim());
    };
    pathInput.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    foot.append(pathInput, h('button.btn.btn-primary', { onclick: go }, 'Open'));
    browse(null);
  });
}

async function save({ as = false } = {}) {
  if (!state.path || as) return saveAs();
  try {
    await api('/api/save', { path: state.path, source: state.source });
    state.saved = state.source;
    updateTitle();
    toast(`Saved ${state.name}`);
    return true;
  } catch (error) {
    toast(error.message, 'error');
    return false;
  }
}

function saveAs() {
  return new Promise((resolve) => {
    openDialog('Save as', (body, foot, close) => {
      const input = h('input.text-input', { value: state.path || state.name, spellcheck: false, style: { width: '100%' } });
      const err = h('div.dialog-error');
      body.append(h('div', { style: { padding: '12px 16px', display: 'grid', gap: '8px' } }, h('label', { style: { color: 'var(--fg-2)', fontSize: '12px' } }, `File path (relative paths start in ${config.cwd || 'the current folder'})`), input, err));
      const go = async () => {
        try {
          const r = await api('/api/save', { path: input.value.trim(), source: state.source });
          state.path = r.path;
          state.name = r.baseName(path);
          state.saved = state.source;
          updateTitle();
          renderCrumbs(currentScope());
          close();
          toast(`Saved ${state.name}`);
          resolve(true);
        } catch (error) {
          err.textContent = error.message;
        }
      };
      input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
      foot.append(h('div.grow'), h('button.btn', { onclick: () => { close(); resolve(false); } }, 'Cancel'), h('button.btn.btn-primary', { onclick: go }, 'Save'));
      setTimeout(() => {
        input.focus();
        input.setSelectionRange(input.value.lastIndexOf('/') + 1, input.value.length - (input.value.endsWith('.anvil') ? 6 : 0));
      }, 0);
    }, { width: '520px' });
  });
}

function formatDocument() {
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
  $('btn-run').hidden = on;
  $('btn-stop').hidden = !on;
}

async function run() {
  if (state.run) await stop();
  showPanel('output');
  consoleView.begin(state.name);
  setRunStatus('Building…');
  setRunning(true);
  let res;
  try {
    res = await api('/api/run', { source: state.source, path: state.path });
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
  const runInfo = { id: res.id, controller: new AbortController() };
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
      consoleView.ask();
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
        consoleView.note(`Finished in ${secs}`, 'ok');
        setRunStatus(`Finished in ${secs}`, 'ok');
      } else {
        consoleView.note(`Exited with code ${ev.code} after ${secs}`, 'fail');
        setRunStatus(`Exit code ${ev.code}`, 'fail');
        if (runInfo.crashLine) revealLine(runInfo.crashLine);
      }
      break;
    }
  }
}

async function stop() {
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
  const mode = layout.graph && layout.code ? 'split' : layout.graph ? 'graph' : 'code';
  $('editors').dataset.view = mode;
  $('tog-graph').setAttribute('aria-pressed', String(layout.graph));
  $('tog-code').setAttribute('aria-pressed', String(layout.code));
  document.querySelector('.main').classList.toggle('no-outline', !layout.outline);
  document.querySelector('.main').classList.toggle('with-agents', layout.agents);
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

function layoutMenu() {
  const r = $('btn-layout').getBoundingClientRect();
  const on = (v) => (v ? 'check' : null);
  openMenu(r.left, r.bottom + 4, [
    { label: 'Graph', icon: on(layout.graph), keys: 'Ctrl+1', run: () => toggleLayout('graph') },
    { label: 'Code', icon: on(layout.code), keys: 'Ctrl+2', run: () => toggleLayout('code') },
    { label: 'Outline', icon: on(layout.outline), keys: 'Ctrl+B', run: () => toggleLayout('outline') },
    { label: 'Agents', icon: on(layout.agents), keys: 'Ctrl+I', run: () => toggleLayout('agents') },
    { label: 'Output panel', icon: on(!$('panel').classList.contains('collapsed')), keys: 'Ctrl+J', run: () => togglePanel() },
    { label: 'Full screen', icon: on(fullScreen()), keys: 'F11', run: toggleFullScreen },
    'sep',
    { label: 'Problems tab', icon: on(layout.problems), run: () => toggleLayout('problems') },
    { label: 'Run details (timing)', icon: on(layout.runInfo), run: () => toggleLayout('runInfo') },
    { label: 'Suggestions while typing', icon: on(layout.suggest), run: () => toggleLayout('suggest') },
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
  showPanel(prefs.panelTab === 'problems' && !layout.problems ? 'output' : prefs.panelTab || 'output');
  applyLayout();
  if (prefs.panelCollapsed) togglePanel();
  updatePanelButton();
  installTooltips();
}

function setupKeys() {
  document.addEventListener('keydown', (e) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      newFile();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    const inCode = document.activeElement === code.input;
    const inInput = !inCode && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
    if (k === 's') {
      e.preventDefault();
      save({ as: e.shiftKey });
    } else if (k === 'o') {
      e.preventDefault();
      openDialogFiles();
    } else if (k === 'n' && !e.shiftKey) {
      e.preventDefault();
      newFile();
    } else if (k === 'b') {
      e.preventDefault();
      toggleLayout('outline');
    } else if (k === 'i' && !e.shiftKey) {
      e.preventDefault();
      toggleLayout('agents');
    } else if (k === 'enter') {
      e.preventDefault();
      run();
    } else if (k === 'f' && e.shiftKey) {
      e.preventDefault();
      formatDocument();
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
      goToScope();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.source !== state.saved) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

function goToScope() {
  if (!state.program) return;
  const items = scopesOf(state.program).map((sc) => ({
    group: '', label: sc.kind === 'main' ? 'Program' : sc.kind === 'method' ? `${sc.owner}.${sc.name}` : sc.name,
    detail: sc.kind === 'main' ? 'top level' : sc.detail, icon: { main: 'entry', fn: 'call', method: 'call', type: 'type', enum: 'type', test: 'test' }[sc.kind],
    run: () => openScope(sc.id),
  }));
  openPalette({ placeholder: 'Go to function, type or test…', items });
}

// ---- start ----

async function start() {
  setupChrome();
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
  if (initial && initial.file && initial.source !== null) load({ path: initial.file, source: initial.source });
  else if (initial && initial.examples.some((e) => e.name === 'shop')) await openExample('shop');
  else load({ path: null, name: 'untitled.anvil', source: '-- untitled.anvil\n\nprint("Hello from Anvil!")\n' });
  graph.host.focus({ preventScroll: true });
}

// for the desktop apps: whether closing would lose work, and opening a file from the system
window.anvilUnsaved = () => state.source !== state.saved;
window.anvilOpenPath = (path) => openPath(path);

start();
window.addEventListener('resize', () => closeOverlays());
