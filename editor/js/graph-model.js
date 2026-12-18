// AST -> graph. A function body is a chain of statement nodes joined by
// execution wires; expressions that are more than a name or a literal become
// nodes of their own, wired into the inputs of the statements that use them.
// Every input remembers the AST path of its expression, so an edit in the
// graph is a precise edit of the source.

import { printExpr, printPattern, printType } from '/src/printer.js';
import { show, prune } from '/src/types.js';

const DECLS = new Set(['Fn', 'Type', 'Enum', 'Test', 'Use']);
const OP_LABEL = { '*': '×', '/': '÷', '//': '//', '**': '**', and: 'and', or: 'or', '+': '+', '-': '−', '%': '%' };

// parameter names of built-ins, for input labels
const BUILTIN_PARAMS = {
  print: ['value'], map: ['items', 'fn'], filter: ['items', 'keep'], fold: ['items', 'start', 'fn'], each: ['items', 'fn'],
  any: ['items', 'test'], all: ['items', 'test'], count: ['items', 'test'], find_index: ['items', 'test'],
  sort_by: ['items', 'key'], min_by: ['items', 'key'], max_by: ['items', 'key'], sum: ['items'], sort: ['items'],
  reverse: ['items'], take: ['items', 'n'], skip: ['items', 'n'], join: ['items', 'sep'], first: ['items'], last: ['items'],
  collect: ['items'], abs: ['x'], sqrt: ['x'], floor: ['x'], ceil: ['x'], round: ['x', 'digits'], min: ['a', 'b'], max: ['a', 'b'],
  prompt: ['message'], random_int: ['low', 'high'], sleep: ['seconds'], read_file: ['path'], write_file: ['path', 'text'],
  append_file: ['path', 'text'], file_exists: ['path'], style: ['text', 'style'], char: ['code'], code: ['char'], exit: ['code'],
  atan2: ['y', 'x'], move_cursor: ['row', 'col'], seed_random: ['seed'], hex: ['n'], bin: ['n'], type_of: ['value'],
};
const METHOD_PARAMS = {
  push: ['value'], insert: ['index', 'value'], remove_at: ['index'], remove: ['value'], contains: ['value'], index_of: ['value'],
  extend: ['items'], split: ['sep'], replace: ['old', 'new'], starts_with: ['prefix'], ends_with: ['suffix'], find: ['text'],
  count: ['text'], repeat: ['n'], get: ['key', 'default'], has: ['key'],
};

export const pathKey = (path) => path.join('.');

export function getAt(root, path) {
  let v = root;
  for (const k of path) {
    if (v == null) return undefined;
    v = v[k];
  }
  return v;
}

/** the color class of a type, for pins, wires and chips */
export function typeColor(t) {
  if (!t) return 'var(--t-any)';
  t = prune(t);
  switch (t.k) {
    case 'int': return 'var(--t-int)';
    case 'float': return 'var(--t-float)';
    case 'text': return 'var(--t-str)';
    case 'bool': return 'var(--t-bool)';
    case 'list':
    case 'map': return 'var(--t-list)';
    case 'thing':
    case 'enum': return 'var(--t-named)';
    default: return 'var(--t-any)';
  }
}

// ---- scopes: what the outline lists and what a graph shows ----

export function scopesOf(program) {
  const scopes = [{ id: 'main', kind: 'main', name: 'Program', detail: 'top level', path: ['body'], decl: null }];
  program.body.forEach((s, i) => {
    const path = ['body', i];
    if (s.type === 'Fn') scopes.push({ id: 'fn:' + s.name, kind: 'fn', name: s.name, detail: signature(s), path, decl: s });
    if (s.type === 'Test') scopes.push({ id: 'test:' + i, kind: 'test', name: s.name.type === 'Str' ? s.name.parts.map((p) => p.lit ?? '').join('') : 'test', detail: '', path, decl: s });
    if (s.type === 'Type' || s.type === 'Enum') {
      const fields = s.members.filter((m) => m.type === 'Field' || m.type === 'Variant');
      scopes.push({ id: (s.type === 'Type' ? 'type:' : 'enum:') + s.name, kind: s.type === 'Type' ? 'type' : 'enum', name: s.name, detail: `${fields.length} ${s.type === 'Type' ? (fields.length === 1 ? 'field' : 'fields') : fields.length === 1 ? 'variant' : 'variants'}`, path, decl: s });
      s.members.forEach((m, j) => {
        if (m.type === 'Fn') scopes.push({ id: `method:${s.name}.${m.name}`, kind: 'method', owner: s.name, name: m.name, detail: signature(m), path: [...path, 'members', j], decl: m });
      });
    }
  });
  return scopes;
}

function signature(fn) {
  const params = fn.params.map((p) => (p.self ? 'self' : p.name)).join(', ');
  return `(${params})${fn.returns ? ' -> ' + printType(fn.returns) : ''}`;
}

/** which scope contains a source offset (for following the cursor) */
export function scopeAt(program, offset) {
  for (const sc of scopesOf(program)) {
    if (!sc.decl || sc.kind === 'type' || sc.kind === 'enum') continue;
    if (offset >= sc.decl.start && offset <= sc.decl.end) return sc.id;
  }
  return 'main';
}

// ---- graph ----

/** expressions small enough to read and edit as text in an input */
function isChip(e, forced) {
  if (!e) return true;
  if (forced === 'node') return false;
  if (forced === 'chip') return true;
  switch (e.type) {
    case 'Int': case 'Float': case 'Str': case 'Bool': case 'None': case 'Name': case 'Self': case 'It': case 'Lambda': case 'Map':
      return true;
    case 'Range':
      return [e.from, e.to, e.step].every((x) => !x || simple(x));
    case 'Call': case 'Pipe': case 'IfExpr': case 'MatchExpr':
      return false;
    default:
      return simple(e) && printExpr(e).length <= 16;
  }
}

/** no calls, lambdas or control flow anywhere inside */
function simple(e) {
  if (!e || typeof e !== 'object') return true;
  if (['Call', 'Pipe', 'Lambda', 'IfExpr', 'MatchExpr', 'List', 'Map', 'Is'].includes(e.type)) return false;
  for (const key of ['left', 'right', 'expr', 'obj', 'index', 'from', 'to', 'step']) if (e[key] && !simple(e[key])) return false;
  if (e.items && !e.items.every(simple)) return false;
  return true;
}

export function buildGraph(program, scope, ctx) {
  return new Builder(program, scope, ctx).build();
}

class Builder {
  constructor(program, scope, { types, diagnostics, display }) {
    this.program = program;
    this.scope = scope;
    this.types = types || new WeakMap();
    this.diagnostics = diagnostics || [];
    this.display = display || new Map(); // pathKey -> 'node' | 'chip'
    this.nodes = [];
    this.edges = [];
    this.chips = [];
  }

  typeOf(e) {
    return e ? this.types.get(e) || null : null;
  }

  add(node) {
    node.id = node.id || pathKey(node.path);
    node.rows = node.rows || [];
    node.errors = [];
    this.nodes.push(node);
    return node;
  }

  build() {
    const sc = this.scope;
    let entry;
    let body;
    let bodyPath;
    if (sc.kind === 'main') {
      entry = this.add({ id: 'entry', kind: 'entry', path: ['body'], title: [{ text: 'Program', cls: 'g-name-ui' }], glyph: 'entry', span: null });
      body = [];
      this.program.body.forEach((s, i) => {
        if (DECLS.has(s.type)) return;
        if (s.type === 'Comment' && this.attached(i)) return;
        body.push({ stmt: s, path: ['body', i] });
      });
    } else {
      const decl = sc.decl;
      if (sc.kind === 'test') {
        entry = this.add({ id: 'entry', kind: 'entry', path: sc.path, title: [{ text: 'test', cls: 'g-kw' }, { text: printExpr(decl.name), cls: 'g-name' }], glyph: 'test', span: { start: decl.start, end: decl.name.end } });
      } else {
        const title = [{ text: 'fn', cls: 'g-kw' }, { text: sc.kind === 'method' ? `${sc.owner}.${decl.name}` : decl.name, cls: 'g-name' }];
        entry = this.add({ id: 'entry', kind: 'entry', path: sc.path, title, glyph: 'entry', span: decl.nameSpan || { start: decl.start, end: decl.start + 2 } });
        for (const p of decl.params) {
          entry.rows.push({ kind: 'sig', name: p.self ? 'self' : p.name, type: p.self ? sc.owner : p.annot ? printType(p.annot) : p.default ? '= ' + printExpr(p.default) : 'any' });
        }
        if (decl.returns) entry.rows.push({ kind: 'sig', name: '→', type: printType(decl.returns) });
      }
      bodyPath = [...sc.path, decl.expr ? 'expr' : 'body'];
      body = decl.expr ? null : decl.body.map((s, i) => ({ stmt: s, path: [...bodyPath, i] }));
      if (decl.expr) {
        // `fn f(x) = expr`: one result node
        const res = this.add({ kind: 'stmt', path: bodyPath, title: [{ text: 'result', cls: 'g-kw' }], glyph: 'return', execIn: true, span: { start: decl.expr.start, end: decl.expr.end } });
        this.input(res, '', decl.expr, bodyPath);
        this.exec(entry, 'next', res);
        entry.execNext = true;
        this.root = [res];
      }
    }
    entry.execNext = true;
    if (body) this.root = this.block(body, entry, 'next');
    this.entry = entry;
    this.attachDiagnostics();
    return { nodes: this.nodes, edges: this.edges, entry, root: this.root, chips: this.chips, scope: this.scope };
  }

  /** comments followed by a declaration (a file header, a doc comment) belong to the declarations */
  attached(i) {
    const body = this.program.body;
    let j = i;
    while (j < body.length && body[j].type === 'Comment') j++;
    return j < body.length && DECLS.has(body[j].type);
  }

  exec(fromNode, port, toNode) {
    this.edges.push({ kind: 'exec', from: fromNode.id, port, to: toNode.id });
  }

  /** statements in order; returns the statement nodes (with notes) for layout */
  block(items, fromNode, fromPort) {
    const out = [];
    let prev = { node: fromNode, port: fromPort };
    let lastReal = -1;
    items.forEach((it, i) => {
      if (it.stmt.type !== 'Comment') lastReal = i;
    });
    for (const [i, { stmt, path }] of items.entries()) {
      const node = this.stmt(stmt, path, i === lastReal);
      out.push(node);
      if (node.kind === 'note') continue;
      if (prev) this.exec(prev.node, prev.port, node);
      prev = node.execNext ? { node, port: 'next' } : null;
    }
    return out;
  }

  stmtList(list, path) {
    return list.map((s, i) => ({ stmt: s, path: [...path, i] }));
  }

  stmt(s, path, last = false) {
    const span = { start: s.start, end: s.end };
    const base = { kind: 'stmt', path, span, execIn: true, execNext: true, ast: s };
    switch (s.type) {
      case 'Comment':
        return this.add({ kind: 'note', path, span, text: '--' + s.text });
      case 'Let': {
        const t = this.types.get(s);
        const n = this.add({ ...base, title: [{ text: s.mutable ? 'var' : 'let', cls: 'g-kw' }, { text: s.name, cls: 'g-name' }], glyph: 'variable', typeLabel: s.annot ? printType(s.annot) : t ? show(t) : null });
        if (s.value) this.input(n, 'value', s.value, [...path, 'value']);
        return n;
      }
      case 'Assign': {
        const op = s.op === '=' ? 'set' : s.op;
        const tgt = s.target;
        if (tgt.type === 'Name') {
          const n = this.add({ ...base, title: [{ text: op === 'set' ? 'set' : 'update', cls: 'g-kw' }, { text: tgt.name + (op === 'set' ? '' : ' ' + op), cls: 'g-name' }], glyph: 'variable' });
          this.input(n, 'value', s.value, [...path, 'value']);
          return n;
        }
        if (tgt.type === 'Field') {
          const n = this.add({ ...base, title: [{ text: op === 'set' ? 'set' : 'update', cls: 'g-kw' }, { text: '.' + tgt.name + (op === 'set' ? '' : ' ' + op), cls: 'g-name' }], glyph: 'variable' });
          this.input(n, 'object', tgt.obj, [...path, 'target', 'obj']);
          this.input(n, 'value', s.value, [...path, 'value']);
          return n;
        }
        const n = this.add({ ...base, title: [{ text: op === 'set' ? 'set' : 'update', cls: 'g-kw' }, { text: '[ ]' + (op === 'set' ? '' : ' ' + op), cls: 'g-name' }], glyph: 'variable' });
        this.input(n, 'list', tgt.obj, [...path, 'target', 'obj']);
        this.input(n, 'index', tgt.index, [...path, 'target', 'index']);
        this.input(n, 'value', s.value, [...path, 'value']);
        return n;
      }
      case 'ExprStmt': {
        const e = s.expr;
        const t = this.typeOf(e);
        // the last value a function computes is its result
        const result = last && this.scope.kind !== 'main' && t && prune(t).k !== 'nothing';
        if ((e.type === 'Call' || e.type === 'Pipe') && !result) {
          const n = this.add({ ...base, glyph: 'call' });
          this.callInto(n, e, [...path, 'expr']);
          return n;
        }
        const n = this.add({ ...base, title: [{ text: 'result', cls: 'g-kw' }], glyph: 'return', execNext: false });
        this.input(n, '', e, [...path, 'expr']);
        return n;
      }
      case 'Return': {
        const n = this.add({ ...base, title: [{ text: 'return', cls: 'g-kw' }], glyph: 'return', execNext: false });
        if (s.value) this.input(n, 'value', s.value, [...path, 'value']);
        return n;
      }
      case 'Break':
      case 'Continue':
        return this.add({ ...base, title: [{ text: s.type === 'Break' ? 'break' : 'continue', cls: 'g-kw' }], glyph: 'flag', execNext: false, compact: true });
      case 'Assert': {
        const n = this.add({ ...base, title: [{ text: 'assert', cls: 'g-kw' }], glyph: 'check' });
        this.input(n, 'condition', s.cond, [...path, 'cond']);
        if (s.message) this.input(n, 'message', s.message, [...path, 'message']);
        return n;
      }
      case 'If':
        return this.ifChain(s, path, 0);
      case 'For': {
        const n = this.add({ ...base, title: [{ text: 'for', cls: 'g-kw' }, { text: s.vars.join(', '), cls: 'g-name' }, { text: 'in', cls: 'g-kw' }], glyph: 'loop' });
        this.input(n, 'in', s.iter, [...path, 'iter']);
        this.branch(n, 'body', 'body', s.body, [...path, 'body']);
        return n;
      }
      case 'While': {
        const n = this.add({ ...base, title: [{ text: 'while', cls: 'g-kw' }], glyph: 'loop' });
        this.input(n, 'condition', s.cond, [...path, 'cond']);
        this.branch(n, 'body', 'body', s.body, [...path, 'body']);
        return n;
      }
      case 'Loop': {
        const n = this.add({ ...base, title: [{ text: 'loop', cls: 'g-kw' }], glyph: 'loop' });
        this.branch(n, 'body', 'body', s.body, [...path, 'body']);
        return n;
      }
      case 'Match': {
        const n = this.add({ ...base, title: [{ text: 'match', cls: 'g-kw' }], glyph: 'match' });
        this.input(n, 'value', s.subject, [...path, 'subject']);
        s.arms.forEach((arm, i) => {
          const label = arm.patterns.map(printPattern).join(' | ') + (arm.guard ? ' if ' + printExpr(arm.guard) : '');
          this.branch(n, 'arm' + i, label, arm.body, [...path, 'arms', i, 'body']);
        });
        return n;
      }
      default:
        return this.add({ ...base, title: [{ text: s.type, cls: 'g-kw' }], glyph: 'value' });
    }
  }

  /** if / else if / else: one node per condition, each else-if hanging off the previous `else` */
  ifChain(s, path, i) {
    const b = s.branches[i];
    const nodePath = i === 0 ? path : [...path, 'branches', i];
    const lastStmt = (list) => (list && list.length ? list[list.length - 1].end : b.cond.end);
    const end = i + 1 < s.branches.length ? lastStmt(b.body) : lastStmt(s.else || b.body);
    const n = this.add({
      kind: 'stmt', path: nodePath, execIn: true, execNext: i === 0, ast: s, branchIndex: i,
      span: { start: i === 0 ? s.start : b.cond.start, end: Math.max(end, b.cond.end) },
      title: [{ text: i === 0 ? 'if' : 'else if', cls: 'g-kw' }], glyph: 'branch',
    });
    this.input(n, 'condition', b.cond, [...path, 'branches', i, 'cond']);
    this.branch(n, 'then', 'then', b.body, [...path, 'branches', i, 'body']);
    if (i + 1 < s.branches.length) {
      const inner = this.ifChain(s, path, i + 1);
      n.rows.push({ kind: 'branch', id: 'else', label: 'else', block: [inner] });
      this.exec(n, 'else', inner);
    } else if (s.else) this.branch(n, 'else', 'else', s.else, [...path, 'else']);
    return n;
  }

  branch(node, id, label, list, path) {
    const row = { kind: 'branch', id, label, block: [], path };
    node.rows.push(row);
    row.block = this.block(this.stmtList(list || [], path), node, id);
  }

  /** an input row: a chip with the expression's text, or a wire from its own node */
  input(node, label, e, path) {
    const key = pathKey(path);
    const forced = this.display.get(key);
    const row = { kind: 'in', id: key, label, path, type: this.typeOf(e), expr: e };
    node.rows.push(row);
    const missing = !e || (e.type === 'Name' && e.name === '_');
    if (missing || isChip(e, forced)) {
      row.chip = { text: missing ? '' : printExpr(e), empty: missing, span: e ? { start: e.start, end: e.end } : null, path };
      this.chips.push({ node, row });
      return row;
    }
    const child = this.exprNode(e, path);
    row.link = child;
    this.edges.push({ kind: 'data', from: child.id, port: 'out', to: node.id, toPort: key, type: row.type });
    return row;
  }

  exprNode(e, path) {
    const span = { start: e.start, end: e.end };
    const n = this.add({ kind: 'expr', path, span, outType: this.typeOf(e), ast: e });
    const at = (...keys) => [...path, ...keys];
    switch (e.type) {
      case 'Binary':
        n.title = [{ text: OP_LABEL[e.op] || e.op, cls: 'g-op' }];
        this.input(n, '', e.left, at('left'));
        this.input(n, '', e.right, at('right'));
        break;
      case 'Compare':
        n.title = [{ text: e.ops.join('  '), cls: 'g-op' }];
        e.items.forEach((item, i) => this.input(n, '', item, at('items', i)));
        break;
      case 'Unary':
        n.title = [{ text: e.op === '-' ? '−' : 'not', cls: 'g-op' }];
        this.input(n, '', e.expr, at('expr'));
        break;
      case 'Call':
      case 'Pipe':
        n.glyph = 'call';
        this.callInto(n, e, path);
        break;
      case 'Field':
        n.title = [{ text: '.' + e.name, cls: 'g-name' }];
        this.input(n, '', e.obj, at('obj'));
        break;
      case 'Index':
        n.title = [{ text: e.index.type === 'Range' ? '[ .. ]' : '[ ]', cls: 'g-op' }];
        this.input(n, 'of', e.obj, at('obj'));
        this.input(n, e.index.type === 'Range' ? 'range' : 'index', e.index, at('index'));
        break;
      case 'Cast':
        n.title = [{ text: 'as', cls: 'g-kw' }, { text: printType(e.to), cls: 'g-name' }];
        this.input(n, '', e.expr, at('expr'));
        break;
      case 'IfExpr':
        n.title = [{ text: 'if · then · else', cls: 'g-kw' }];
        this.input(n, 'if', e.cond, at('cond'));
        this.input(n, 'then', e.then, at('then'));
        this.input(n, 'else', e.else, at('else'));
        break;
      case 'MatchExpr':
        n.title = [{ text: 'match', cls: 'g-kw' }];
        this.input(n, 'value', e.subject, at('subject'));
        e.arms.forEach((arm, i) => {
          const label = arm.patterns.map(printPattern).join(' | ') + (arm.guard ? ' if ' + printExpr(arm.guard) : '');
          this.input(n, label, arm.value, at('arms', i, 'value'));
        });
        break;
      case 'List':
        n.title = [{ text: 'list', cls: 'g-kw' }];
        e.items.forEach((item, i) => this.input(n, String(i), item, at('items', i)));
        break;
      case 'Is':
        n.title = [{ text: e.negate ? 'is not' : 'is', cls: 'g-kw' }, { text: printPattern(e.pattern), cls: 'g-name' }];
        this.input(n, '', e.expr, at('expr'));
        break;
      case 'Range':
        n.title = [{ text: e.inclusive ? '..=' : '..', cls: 'g-op' }];
        this.input(n, 'from', e.from, at('from'));
        if (e.to) this.input(n, 'to', e.to, at('to'));
        if (e.step) this.input(n, 'by', e.step, at('step'));
        break;
      default:
        n.title = [{ text: printExpr(e), cls: 'g-name' }];
    }
    return n;
  }

  /** a call (or pipeline stage) as a node: its name in the title, one input per argument */
  callInto(n, e, path) {
    if (e.type === 'Pipe') {
      // `left |> f(args)` is f(left, args); the piped value comes first
      const right = e.right;
      if (right.type === 'Lambda') {
        n.title = [{ text: 'apply', cls: 'g-kw' }];
        this.input(n, 'value', e.left, [...path, 'left']);
        this.input(n, 'fn', right, [...path, 'right']);
        return;
      }
      const callee = right.type === 'Call' ? right.callee : right;
      const args = right.type === 'Call' ? right.args : [];
      const names = this.paramNames(callee, args.length + 1);
      n.title = this.calleeTitle(callee);
      n.piped = true;
      this.input(n, names[0], e.left, [...path, 'left']);
      args.forEach((a, i) => this.input(n, a.name || names[i + 1] || '', a.value, [...path, 'right', 'args', i, 'value']));
      return;
    }
    const callee = e.callee;
    n.title = this.calleeTitle(callee);
    if (callee.type === 'Field' && !this.isTypeName(callee.obj)) {
      // a method: the value it is called on is the first input
      const names = METHOD_PARAMS[callee.name] || this.methodParams(callee) || [];
      this.input(n, 'self', callee.obj, [...path, 'callee', 'obj']);
      e.args.forEach((a, i) => this.input(n, a.name || names[i] || '', a.value, [...path, 'args', i, 'value']));
      return;
    }
    const names = this.paramNames(callee, e.args.length);
    e.args.forEach((a, i) => this.input(n, a.name || names[i] || '', a.value, [...path, 'args', i, 'value']));
  }

  isTypeName(e) {
    return e.type === 'Name' && /^[A-Z]/.test(e.name);
  }

  calleeTitle(callee) {
    if (callee.type === 'Name') return [{ text: callee.name, cls: /^[A-Z]/.test(callee.name) ? 'g-name g-type' : 'g-name' }];
    if (callee.type === 'Field') {
      if (this.isTypeName(callee.obj)) return [{ text: `${callee.obj.name}.${callee.name}`, cls: 'g-name' }];
      return [{ text: '.' + callee.name, cls: 'g-name' }];
    }
    return [{ text: printExpr(callee), cls: 'g-name' }];
  }

  /** parameter names for a call's inputs: from the declaration, the record, the variant, or the built-in table */
  paramNames(callee, count) {
    let names = null;
    if (callee.type === 'Name') {
      const name = callee.name;
      for (const s of this.program.body) {
        if (s.type === 'Fn' && s.name === name) names = s.params.filter((p) => !p.self).map((p) => p.name);
        if (s.type === 'Type' && s.name === name) names = s.members.filter((m) => m.type === 'Field').map((m) => m.name);
        if (s.type === 'Enum') for (const m of s.members) if (m.type === 'Variant' && m.name === name) names = m.fields.map((f) => f.name);
      }
      if (!names) names = BUILTIN_PARAMS[name] || null;
      if (name === 'print' || name === 'max' || name === 'min') names = Array.from({ length: count }, (_, i) => (count === 1 ? 'value' : `value ${i + 1}`));
    } else if (callee.type === 'Field' && this.isTypeName(callee.obj)) {
      const owner = this.program.body.find((s) => (s.type === 'Type' || s.type === 'Enum') && s.name === callee.obj.name);
      if (owner) {
        const fn = owner.members.find((m) => m.type === 'Fn' && m.name === callee.name);
        const variant = owner.members.find((m) => m.type === 'Variant' && m.name === callee.name);
        if (fn) names = fn.params.filter((p) => !p.self).map((p) => p.name);
        if (variant) names = variant.fields.map((f) => f.name);
      }
    }
    return names || [];
  }

  methodParams(callee) {
    for (const s of this.program.body) {
      if (s.type !== 'Type' && s.type !== 'Enum') continue;
      const fn = s.members.find((m) => m.type === 'Fn' && m.name === callee.name && m.params[0]?.self);
      if (fn) return fn.params.filter((p) => !p.self).map((p) => p.name);
    }
    return null;
  }

  /** each diagnostic goes to the smallest node whose source it falls in */
  attachDiagnostics() {
    const inScope = this.scope.decl ? { start: this.scope.decl.start, end: this.scope.decl.end } : null;
    for (const d of this.diagnostics) {
      let best = null;
      for (const n of this.nodes) {
        if (!n.span) continue;
        if (d.start >= n.span.start && d.start < Math.max(n.span.end, n.span.start + 1)) {
          if (!best || n.span.end - n.span.start < best.span.end - best.span.start) best = n;
        }
      }
      if (!best && inScope && d.start >= inScope.start && d.start <= inScope.end) best = this.entry;
      if (!best) continue;
      best.errors.push(d);
      for (const { row } of this.chips) {
        const sp = row.chip.span;
        if (sp && d.start >= sp.start && d.start < Math.max(sp.end, sp.start + 1)) row.chip.err = d;
        else if (row.chip.empty && d.message === 'a value is missing here' && d.start === row.expr?.start) row.chip.err = d;
      }
    }
  }
}
