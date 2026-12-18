// `anvil lsp`: a Language Server Protocol server over stdin/stdout, so any
// editor with LSP support gets Anvil's diagnostics, hover types, go to
// definition, completion, formatting and an outline.

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile, VERSION } from './compiler.js';
import { parse } from './parser.js';
import { print, printType, printExpr } from './printer.js';
import { show, prune } from './types.js';
import { loadProgram, normalizeNewlines } from './modules.js';
import { findProject, installedPackages } from './project.js';
import { KEYWORDS } from './lexer.js';
import { BUILTINS } from './checker.js';

const METHODS = {
  list: ['push', 'pop', 'insert', 'remove_at', 'remove', 'clear', 'sort', 'reverse', 'shuffle', 'contains', 'index_of', 'extend', 'copy', 'pick', 'len', 'is_empty', 'first', 'last'],
  text: ['upper', 'lower', 'trim', 'split', 'lines', 'chars', 'contains', 'starts_with', 'ends_with', 'replace', 'find', 'count', 'repeat', 'reversed', 'is_number', 'parse_int', 'parse_float', 'len', 'is_empty'],
  map: ['get', 'has', 'remove', 'keys', 'values', 'clear', 'copy', 'len', 'is_empty'],
  set: ['add', 'remove', 'has', 'clear', 'copy', 'to_list', 'union', 'intersect', 'minus', 'len', 'is_empty'],
};
const PROPERTIES = new Set(['len', 'is_empty', 'first', 'last']);

// ---- positions ----

function lineStarts(text) {
  const out = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) out.push(i + 1);
  return out;
}

function toPosition(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, character: offset - starts[lo] };
}

function toOffset(starts, pos, length) {
  const line = Math.min(pos.line, starts.length - 1);
  return Math.min(length, starts[line] + pos.character);
}

const range = (starts, start, end) => ({ start: toPosition(starts, start), end: toPosition(starts, Math.max(end, start + 1)) });

// ---- the AST ----

/** every AST node, children before nothing in particular; with the path of parents */
function* walk(node, parents = []) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const x of node) yield* walk(x, parents);
    return;
  }
  if (node.type) yield { node, parents };
  const next = node.type ? [...parents, node] : parents;
  for (const key of Object.keys(node)) {
    if (key === 'start' || key === 'end' || key === 'nameSpan') continue;
    const v = node[key];
    if (v && typeof v === 'object') yield* walk(v, next);
  }
}

/** the smallest node (with a type, when `typed`) whose source covers `offset` */
function nodeAt(program, offset, types, typed = false) {
  let best = null;
  for (const { node, parents } of walk(program.body)) {
    if (typeof node.start !== 'number' || offset < node.start || offset > node.end) continue;
    if (typed && !types.get(node)) continue;
    if (!best || node.end - node.start <= best.node.end - best.node.start) best = { node, parents };
  }
  return best;
}

function signature(fn, owner) {
  const params = fn.params.map((p) => (p.self ? 'self' : p.name + (p.annot ? ': ' + printType(p.annot) : '') + (p.default ? ' = ' + printExpr(p.default) : '')));
  return `fn ${owner ? owner + '.' : ''}${fn.name}(${params.join(', ')})${fn.returns ? ' -> ' + printType(fn.returns) : ''}`;
}

/** declarations visible at `offset`: the enclosing function's own, then the top level */
function declarations(program, offset) {
  const out = [];
  const top = program.body;
  for (const s of top) {
    if (s.type === 'Fn') out.push({ name: s.name, kind: 'function', span: s.nameSpan || s, detail: signature(s) });
    if (s.type === 'Type' || s.type === 'Enum') {
      out.push({ name: s.name, kind: s.type === 'Type' ? 'type' : 'enum', span: s.nameSpan || s, detail: `${s.type === 'Type' ? 'type' : 'enum'} ${s.name}` });
      for (const m of s.members) if (m.type === 'Variant') out.push({ name: m.name, kind: 'variant', span: m, detail: `${s.name}.${m.name}` });
    }
    if (s.type === 'Let' && s.name) out.push({ name: s.name, kind: 'variable', span: s.nameSpan || s, detail: `${s.mutable ? 'var' : 'let'} ${s.name}` });
    if (s.type === 'Let' && s.names) for (const n of s.names) out.push({ name: n, kind: 'variable', span: s, detail: `${s.mutable ? 'var' : 'let'} ${n}` });
    if (s.type === 'Extern') for (const f of s.fns) out.push({ name: f.name, kind: 'function', span: f.nameSpan || f, detail: 'extern ' + signature(f) });
  }
  // locals of the enclosing function (or the top level), declared before the offset
  let fn = null;
  for (const s of top) {
    if (s.type === 'Fn' && offset >= s.start && offset <= s.end) fn = { decl: s, owner: null };
    if ((s.type === 'Type' || s.type === 'Enum') && offset >= s.start && offset <= s.end) {
      for (const m of s.members) if (m.type === 'Fn' && offset >= m.start && offset <= m.end) fn = { decl: m, owner: s.name };
    }
  }
  const scope = fn ? fn.decl : { body: top };
  if (fn) for (const p of fn.decl.params) out.push({ name: p.self ? 'self' : p.name, kind: 'parameter', span: p, detail: p.self ? `self: ${fn.owner}` : `${p.name}${p.annot ? ': ' + printType(p.annot) : ''}` });
  for (const { node } of walk(scope.body || [])) {
    if (node.start > offset) continue;
    if (node.type === 'Let' && node.name) out.push({ name: node.name, kind: 'variable', span: node.nameSpan || node, detail: `${node.mutable ? 'var' : 'let'} ${node.name}`, node });
    if (node.type === 'Let' && node.names) for (const n of node.names) out.push({ name: n, kind: 'variable', span: node, detail: n });
    if (node.type === 'For') for (const v of [...node.vars, ...(node.pattern || [])]) out.push({ name: v, kind: 'variable', span: node, detail: `loop variable ${v}` });
  }
  return out;
}

// ---- the server ----

export function startLsp() {
  const docs = new Map(); // uri -> {text, version, starts, good: {ast, types, starts, text}}
  let buffer = Buffer.alloc(0);

  const send = (msg) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
  };
  const reply = (id, result) => send({ id, result });
  const notify = (method, params) => send({ method, params });

  const analyze = (uri) => {
    const doc = docs.get(uri);
    if (!doc) return;
    const text = doc.text;
    doc.starts = lineStarts(text);
    let file;
    try {
      file = fileURLToPath(uri);
    } catch {
      file = 'untitled.anvil';
    }
    let packages = null;
    try {
      const project = findProject(dirname(file));
      if (project) packages = installedPackages(project);
    } catch {
      // packages not fetched yet: `use` of them reports an error below
    }
    const diagnostics = [];
    const add = (d) => diagnostics.push({ range: range(doc.starts, d.start, d.end), severity: d.severity === 'warning' ? 2 : 1, source: 'anvil', message: d.message + (d.hint ? `\nhelp: ${d.hint}` : '') });
    let loaded;
    try {
      loaded = loadProgram(file, text, { packages });
    } catch (error) {
      loaded = { error: { severity: 'error', message: error.message, start: 0, end: 1 } };
    }
    if (loaded.error) {
      if (!loaded.error.file) add(loaded.error);
      else add({ severity: 'error', message: `in ${loaded.error.file}: ${loaded.error.message}`, start: 0, end: 1 });
    } else {
      const result = compile(loaded.src, { file, files: loaded.files, program: loaded.program, emitC: false });
      const ds = loaded.mapDiagnostics ? loaded.mapDiagnostics(result.diagnostics) : result.diagnostics;
      for (const d of ds) if (!d.file && d.start <= text.length) add(d);
      if (result.ast) doc.good = { ast: result.ast, types: result.types || new WeakMap(), starts: doc.starts, text };
    }
    notify('textDocument/publishDiagnostics', { uri, version: doc.version, diagnostics });
  };

  const timers = new Map();
  const schedule = (uri) => {
    clearTimeout(timers.get(uri));
    timers.set(uri, setTimeout(() => analyze(uri), 150));
  };

  const hover = (doc, pos) => {
    const g = doc.good;
    if (!g) return null;
    const offset = toOffset(g.starts, pos, g.text.length);
    const code = (s) => ({ contents: { kind: 'markdown', value: '```anvil\n' + s + '\n```' } });
    // on a declaration's name
    for (const d of declarations(g.ast, offset)) {
      if (d.span && d.span.start <= offset && offset <= d.span.end && d.kind !== 'variable') return code(d.detail);
    }
    const hit = nodeAt(g.ast, offset, g.types, true);
    if (!hit) return null;
    const n = hit.node;
    const t = g.types.get(n);
    if (n.type === 'Name') {
      const fn = g.ast.body.find((s) => s.type === 'Fn' && s.name === n.name);
      if (fn) return code(signature(fn));
      return code(`${n.name}: ${show(t)}`);
    }
    if (n.type === 'Call' && n.callee.type === 'Name') {
      const fn = g.ast.body.find((s) => s.type === 'Fn' && s.name === n.callee.name);
      if (fn) return code(signature(fn) + `\n-- returns ${show(t)}`);
    }
    if (n.type === 'Field') return code(`.${n.name}: ${show(t)}`);
    const text = printExpr(n);
    return code(`${text.length > 60 ? text.slice(0, 57) + '...' : text}: ${show(t)}`);
  };

  const definition = (uri, doc, pos) => {
    const g = doc.good;
    if (!g) return null;
    const offset = toOffset(g.starts, pos, g.text.length);
    const hit = nodeAt(g.ast, offset, g.types, false);
    if (!hit) return null;
    let n = hit.node;
    if (n.type === 'Call') n = n.callee;
    const loc = (span) => (span && span.start <= g.text.length ? { uri, range: range(g.starts, span.start, span.end) } : null);
    if (n.type === 'Name') {
      const decls = declarations(g.ast, offset).filter((d) => d.name === n.name);
      const local = decls.filter((d) => d.kind === 'variable' || d.kind === 'parameter').pop();
      return loc((local || decls[0] || {}).span);
    }
    if (n.type === 'Field') {
      const t = prune(g.types.get(n.obj));
      if (t && (t.k === 'thing' || t.k === 'enum')) {
        const decl = t.info.decl;
        const m = decl.members.find((x) => x.name === n.name);
        return loc(m && (m.nameSpan || m));
      }
    }
    return null;
  };

  const completion = (doc, pos) => {
    const text = doc.text;
    const starts = lineStarts(text);
    const offset = toOffset(starts, pos, text.length);
    const before = text.slice(0, offset);
    const items = [];
    const item = (label, kind, detail) => items.push({ label, kind, detail });
    const dot = /([A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)*)\.(\w*)$/.exec(before);
    const g = doc.good;
    if (dot && g) {
      // the type of the chain before the dot, from the last version that compiled
      const chain = dot[1].split('.');
      let t = null;
      const decl = declarations(g.ast, Math.min(offset, g.text.length)).filter((d) => d.name === chain[0]).pop();
      if (chain[0] === 'self' || decl) {
        for (const { node } of walk(g.ast.body)) {
          if ((node.type === 'Name' && node.name === chain[0]) || (node.type === 'Self' && chain[0] === 'self') || (node.type === 'Let' && node.name === chain[0])) {
            const found = g.types.get(node);
            if (found) {
              t = prune(found);
              break;
            }
          }
        }
      }
      for (const part of chain.slice(1)) {
        if (!t || t.k !== 'thing') {
          t = null;
          break;
        }
        const f = t.info.fieldMap && t.info.fieldMap.get(part);
        t = f ? prune(f.type) : null;
      }
      if (t) {
        if (t.k === 'thing' || t.k === 'enum') {
          for (const f of t.info.fields || []) item(f.name, 5, show(f.type));
          for (const [name, m] of t.info.methods) item(name, 2, signature(m, t.info.name));
        }
        const kind = t.k === 'text' ? 'text' : t.k;
        for (const m of METHODS[kind] || []) item(m, PROPERTIES.has(m) ? 10 : 2, PROPERTIES.has(m) ? 'property' : 'method');
        return items;
      }
    }
    for (const k of KEYWORDS) item(k, 14, 'keyword');
    for (const b of BUILTINS) item(b, 3, 'built-in');
    for (const ty of ['int', 'float', 'bool', 'str']) item(ty, 25, 'type');
    if (g) for (const d of declarations(g.ast, Math.min(offset, g.text.length))) item(d.name, { function: 3, type: 22, enum: 13, variant: 20, variable: 6, parameter: 6 }[d.kind] || 6, d.detail);
    const seen = new Set();
    return items.filter((x) => (seen.has(x.label) ? false : seen.add(x.label)));
  };

  const formatting = (doc) => {
    let tidy;
    try {
      tidy = print(parse(doc.text));
    } catch {
      return null;
    }
    if (tidy === doc.text) return [];
    const starts = lineStarts(doc.text);
    return [{ range: { start: { line: 0, character: 0 }, end: toPosition(starts, doc.text.length) }, newText: tidy }];
  };

  const symbols = (doc) => {
    const g = doc.good;
    if (!g) return [];
    const sym = (name, kind, node, children) => ({ name, kind, range: range(g.starts, node.start, node.end), selectionRange: range(g.starts, (node.nameSpan || node).start, (node.nameSpan || node).end), children });
    const out = [];
    for (const s of g.ast.body) {
      if (s.start > g.text.length) continue;
      if (s.type === 'Fn') out.push(sym(s.name, 12, s));
      if (s.type === 'Type' || s.type === 'Enum') {
        const kids = s.members.filter((m) => m.type === 'Fn' || m.type === 'Field' || m.type === 'Variant').map((m) => sym(m.name, m.type === 'Fn' ? 6 : m.type === 'Field' ? 8 : 22, m));
        out.push(sym(s.name, s.type === 'Type' ? 23 : 10, s, kids));
      }
      if (s.type === 'Test') out.push(sym(`test ${printExpr(s.name)}`, 12, s));
      if (s.type === 'Let' && s.name) out.push(sym(s.name, s.mutable ? 13 : 14, s));
    }
    return out;
  };

  const handle = (msg) => {
    const { id, method, params } = msg;
    try {
      switch (method) {
        case 'initialize':
          return reply(id, {
            capabilities: {
              textDocumentSync: 1,
              hoverProvider: true,
              definitionProvider: true,
              completionProvider: { triggerCharacters: ['.'] },
              documentFormattingProvider: true,
              documentSymbolProvider: true,
            },
            serverInfo: { name: 'anvil', version: VERSION },
          });
        case 'initialized':
          return;
        case 'shutdown':
          return reply(id, null);
        case 'exit':
          process.exit(0);
          return;
        case 'textDocument/didOpen':
          docs.set(params.textDocument.uri, { text: normalizeNewlines(params.textDocument.text), version: params.textDocument.version });
          return analyze(params.textDocument.uri);
        case 'textDocument/didChange': {
          const doc = docs.get(params.textDocument.uri);
          if (!doc) return;
          doc.text = normalizeNewlines(params.contentChanges[params.contentChanges.length - 1].text);
          doc.version = params.textDocument.version;
          return schedule(params.textDocument.uri);
        }
        case 'textDocument/didSave':
          return analyze(params.textDocument.uri);
        case 'textDocument/didClose':
          docs.delete(params.textDocument.uri);
          return notify('textDocument/publishDiagnostics', { uri: params.textDocument.uri, diagnostics: [] });
        case 'textDocument/hover':
          return reply(id, docs.has(params.textDocument.uri) ? hover(docs.get(params.textDocument.uri), params.position) : null);
        case 'textDocument/definition':
          return reply(id, docs.has(params.textDocument.uri) ? definition(params.textDocument.uri, docs.get(params.textDocument.uri), params.position) : null);
        case 'textDocument/completion':
          return reply(id, docs.has(params.textDocument.uri) ? completion(docs.get(params.textDocument.uri), params.position) : []);
        case 'textDocument/formatting':
          return reply(id, docs.has(params.textDocument.uri) ? formatting(docs.get(params.textDocument.uri)) : null);
        case 'textDocument/documentSymbol':
          return reply(id, docs.has(params.textDocument.uri) ? symbols(docs.get(params.textDocument.uri)) : []);
        default:
          if (id !== undefined) send({ id, error: { code: -32601, message: `unsupported: ${method}` } });
      }
    } catch (error) {
      if (id !== undefined) send({ id, error: { code: -32603, message: error.message } });
    }
  };

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = buffer.slice(0, headerEnd).toString('ascii');
      const m = /Content-Length: *(\d+)/i.exec(header);
      if (!m) {
        buffer = buffer.slice(headerEnd + 4);
        continue;
      }
      const len = Number(m[1]);
      if (buffer.length < headerEnd + 4 + len) return;
      const body = buffer.slice(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
      buffer = buffer.slice(headerEnd + 4 + len);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      handle(msg);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
