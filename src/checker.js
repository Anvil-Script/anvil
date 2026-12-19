// Anvil checker: AST -> typed IR, with diagnostics.
//
// Functions without parameter types are generic: each combination of argument
// types gets its own compiled instance, so the generated C never boxes values.
// Return types are inferred, iterating to a fixed point for recursion. Lambdas
// passed to collection functions are inlined, so a pipeline costs the same as
// the loop you would write by hand.

import {
  INT, FLOAT, BOOL, TEXT, NOTHING, NIL, ERR, PENDING, CPTR,
  listOf, mapOf, setOf, tupleOf, fnOf, optOf, recordOf, enumOf, hole, prune, isNumeric, isSoft, isOptional, unwrapType,
  hasHole, same, unify, join, show, mangle, hashable, ordered,
} from './types.js';
import { printExpr, printType } from './printer.js';

const ty = (t) => '`' + show(t) + '`';
const MATH1 = new Set(['sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'exp', 'log', 'log10', 'log2']);
const HOFS = new Set(['map', 'filter', 'fold', 'each', 'any', 'all', 'count', 'sort_by', 'min_by', 'max_by', 'find_index', 'find']);
export const BUILTINS = new Set([
  'print', 'prompt', 'read_file', 'write_file', 'append_file', 'file_exists', 'args', 'exit', 'clock', 'sleep',
  'random_int', 'random_float', 'seed_random', 'abs', 'min', 'max', 'sum', 'floor', 'ceil', 'round', 'atan2',
  'clear_screen', 'move_cursor', 'hide_cursor', 'show_cursor', 'key_pressed', 'term_width', 'term_height', 'style',
  'char', 'code', 'hex', 'bin', 'sort', 'reverse', 'take', 'skip', 'join', 'first', 'last', 'collect', 'type_of',
  'zip', 'unique', 'clamp', 'env', 'shell', 'now', 'format_time', 'input_lines', 'fail',
  ...MATH1, ...HOFS,
]);
export const CONSTANTS = { PI: Math.PI, TAU: Math.PI * 2, E: Math.E, INF: Infinity };
export const STYLES = { red: '31', green: '32', yellow: '33', blue: '34', magenta: '35', cyan: '36', white: '97', gray: '90', bold: '1', dim: '2', italic: '3', underline: '4' };
const STYLE_RESET = { bold: '22', dim: '22', italic: '23', underline: '24' };

const C_TYPES = {
  int: [INT, 'int64_t'], float: [FLOAT, 'double'], bool: [BOOL, 'bool'], str: [TEXT, 'const char *'], cptr: [CPTR, 'void *'],
  c_int: [INT, 'int'], c_uint: [INT, 'unsigned int'], c_long: [INT, 'long'], c_ulong: [INT, 'unsigned long'],
  c_longlong: [INT, 'long long'], c_short: [INT, 'short'], c_ushort: [INT, 'unsigned short'], c_char: [INT, 'char'],
  c_uchar: [INT, 'unsigned char'], c_size: [INT, 'size_t'], c_int8: [INT, 'int8_t'], c_int16: [INT, 'int16_t'],
  c_int32: [INT, 'int32_t'], c_int64: [INT, 'int64_t'], c_uint8: [INT, 'uint8_t'], c_uint16: [INT, 'uint16_t'],
  c_uint32: [INT, 'uint32_t'], c_uint64: [INT, 'uint64_t'], c_float: [FLOAT, 'float'], c_double: [FLOAT, 'double'],
  c_bool: [BOOL, 'bool'],
};

const LIST_METHODS = ['push', 'pop', 'insert', 'remove_at', 'remove', 'clear', 'sort', 'reverse', 'shuffle', 'contains', 'index_of', 'extend', 'copy', 'pick'];
const STR_METHODS = ['upper', 'lower', 'trim', 'split', 'lines', 'chars', 'contains', 'starts_with', 'ends_with', 'replace', 'find', 'count', 'repeat', 'reversed', 'is_number', 'parse_int', 'parse_float'];
const MAP_METHODS = ['get', 'has', 'remove', 'keys', 'values', 'clear', 'copy'];

const HINTS = {
  input: 'read a line with `prompt("question: ")`',
  range: 'write ranges as `0..n` (end excluded) or `1..=n` (end included)',
  len: 'use the `.len` property, like `items.len`',
  str: 'convert with `as`, like `n as str`',
  int: 'convert with `as`, like `"42" as int`',
  float: 'convert with `as`, like `n as float`',
  True: 'booleans are written `true` and `false`',
  False: 'booleans are written `true` and `false`',
  None: 'the empty value is written `none`',
  null: 'the empty value is written `none`',
  nil: 'the empty value is written `none`',
  this: 'inside a method, the value is `self`',
  append: 'lists have `.push(x)`',
  println: 'use `print(...)`',
  sorted: 'use `sort(xs)` for a sorted copy, or `xs.sort()` to sort in place',
  enumerate: 'loop with two names: `for i, item in items`',
  lambda: 'write a lambda as `x => x * 2`',
};

function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

function closest(name, candidates) {
  let best = null;
  let bestD = Infinity;
  for (const c of candidates) {
    const d = distance(name.toLowerCase(), c.toLowerCase());
    const limit = name.length <= 3 ? 1 : name.length <= 6 ? 2 : 3;
    if (d <= limit && d < bestD) {
      best = c;
      bestD = d;
    }
  }
  return best;
}

const cIdent = (name) => name.replace(/[^A-Za-z0-9_]/g, (ch) => '_u' + ch.codePointAt(0).toString(16) + '_');

/** a type whose variables start out with a usable value: 0, "", [], {}, none */
function hasZero(t) {
  t = prune(t);
  return ['int', 'float', 'bool', 'text', 'list', 'map'].includes(t.k) || (t.k === 'thing' && t.nullable);
}

function returnsValue(stmts) {
  for (const s of stmts || []) {
    if (s.type === 'Return' && s.value) return true;
    if (s.type === 'If' && (s.branches.some((b) => returnsValue(b.body)) || returnsValue(s.else))) return true;
    if (s.type === 'Match' && s.arms.some((a) => returnsValue(a.body))) return true;
    if (s.body && returnsValue(s.body)) return true;
  }
  return false;
}

/**
 * The last expression a function evaluates is its result: a trailing
 * expression statement becomes an implicit `return`, through `if`/`else`
 * chains and `match` arms. Works on copies; the AST itself is untouched.
 */
function tail(stmts) {
  if (!stmts || !stmts.length) return stmts;
  let i = stmts.length - 1;
  while (i >= 0 && stmts[i].type === 'Comment') i--;
  if (i < 0) return stmts;
  const last = stmts[i];
  let repl = null;
  if (last.type === 'ExprStmt') repl = { type: 'Return', value: last.expr, implicit: true, start: last.start, end: last.end };
  else if (last.type === 'If' && last.else) repl = { ...last, branches: last.branches.map((b) => ({ ...b, body: tail(b.body) })), else: tail(last.else) };
  else if (last.type === 'Match') repl = { ...last, arms: last.arms.map((a) => ({ ...a, body: tail(a.body) })) };
  if (!repl) return stmts;
  const out = stmts.slice();
  out[i] = repl;
  return out;
}

class Ctx {
  constructor(kind, inst) {
    this.kind = kind; // 'main' | 'fn' | 'global' | 'lint' | 'test'
    this.inst = inst || null;
    this.scopes = [new Map()];
    this.locals = [];
    this.assigned = new Set();
    this.cnames = new Map();
    this.rets = [];
    this.inferring = false;
    this.loops = 0;
    this.temps = 0;
    this.self = null;
    this.parent = null; // for a lambda: the context it was written in
    this.captures = new Map(); // outer variable -> its copy inside the lambda
    this.capturesSelf = false;
  }
  /** IR from this context is kept (not a trial run while inferring, not a lint pass) */
  get real() {
    return !this.inferring && this.kind !== 'lint' && (!this.parent || this.parent.real);
  }
  newLocal(name, type, extra) {
    const base = 'v_' + cIdent(name);
    const n = this.cnames.get(base) || 0;
    this.cnames.set(base, n + 1);
    const v = Object.assign({ name, cname: n ? `${base}_${n + 1}` : base, type, mutable: false }, extra || {});
    this.locals.push(v);
    return v;
  }
  temp(type) {
    const v = { name: null, cname: `t_${++this.temps}`, type, mutable: true };
    this.locals.push(v);
    return v;
  }
  lookup(name) {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const v = this.scopes[i].get(name);
      if (v) return v;
    }
    if (this.parent) {
      // a lambda captures the value of an outer variable when it is created
      const outer = this.parent.lookup(name);
      if (!outer) return null;
      let inner = this.captures.get(outer);
      if (!inner) {
        // a `var` would be copied, then drift from the original: only fixed values may be captured
        const changes = outer.changes || (outer.mutable && !outer.captured);
        inner = this.newLocal(name.startsWith('$') ? 'it' : name, outer.type, { captured: true, outer, changes, decl: outer.decl });
        this.captures.set(outer, inner);
        this.scopes[0].set(name, inner);
        if (outer.isParam || this.parent.assigned.has(outer)) this.assigned.add(inner);
      }
      return inner;
    }
    return null;
  }
}

export function check(program, options = {}) {
  return new Checker(program, options).run();
}

class Checker {
  constructor(program, options) {
    this.program = program;
    this.src = options.src || '';
    this.file = options.file || 'main.anvil';
    this.files = options.files || null;
    this.mode = options.mode || 'run';
    this.diagnostics = [];
    this.seen = new Set();
    this.functions = new Map();
    this.records = new Map();
    this.enums = new Map();
    this.variants = new Map(); // variant name -> [variant]
    this.globals = new Map();
    this.globalInits = [];
    this.instances = new Map();
    this.instanceList = [];
    this.worklist = [];
    this.mainNames = new Set();
    this.tests = [];
    this.bodies = new WeakMap();
    this.types = new WeakMap(); // AST node -> type, for editors
    this.refs = new Map(); // AST node (or a stand-in) -> {decl, span}: what a name refers to, for editors
    this.bindingDecls = new WeakMap();
    this.externs = new Map(); // C function name -> {decl, params, ret}
    this.cdeps = { headers: [], links: [], pkgs: [] };
    this.lambdas = []; // lambdas used as values, lifted to C functions
    this.fnRefs = new Map(); // instance -> thunk, for named functions used as values
    this.lineStarts = [0];
    for (let i = 0; i < this.src.length; i++) if (this.src[i] === '\n') this.lineStarts.push(i + 1);
  }

  // ---- diagnostics ----

  line(node) {
    const pos = node && typeof node.start === 'number' ? node.start : 0;
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  report(severity, ctx, node, message, help) {
    if (ctx && ctx.inferring) return;
    const start = node && typeof node.start === 'number' ? node.start : 0;
    const end = node && typeof node.end === 'number' ? node.end : start + 1;
    const key = severity + start + ':' + message;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.diagnostics.push({ severity, message, hint: help || null, start, end, node: node || null });
  }
  error(ctx, node, message, help) {
    this.report('error', ctx, node, message, help);
  }
  warn(ctx, node, message, help) {
    this.report('warning', ctx, node, message, help);
  }

  // ---- program ----

  run() {
    const main = [];
    this.collect(main);
    for (const r of this.records.values()) this.resolveRecord(r);
    for (const e of this.enums.values()) this.resolveEnum(e);
    for (const g of this.globals.values()) this.globalType(g);

    const mainCtx = new Ctx('main', null);
    mainCtx.ready = new Set();
    const mainIR = this.block(main, mainCtx);
    let tests = [];
    // `edit` (Anvil IDE) checks tests too, for their errors and names, without keeping their code
    if (this.mode === 'test' || this.mode === 'edit') {
      tests = this.tests.map((t) => {
        const ctx = new Ctx('test', null);
        const name = t.name.type === 'Str' ? t.name.parts.map((p) => p.lit ?? '').join('') : 'test';
        return { name, body: this.block(t.body, ctx), locals: ctx.locals, line: this.line(t) };
      });
    }
    this.drain();
    for (const d of this.functions.values()) this.checkUnused(d, null);
    for (const r of [...this.records.values(), ...this.enums.values()]) {
      for (const d of [...r.methods.values(), ...r.statics.values()]) this.checkUnused(d, r);
    }
    this.drain();
    // a global that functions or tests use needs the globals its value was computed from
    const work = [...this.globals.values()].filter((g) => g.shared);
    while (work.length) {
      for (const d of work.pop().deps || []) {
        if (!d.shared) {
          d.shared = true;
          work.push(d);
        }
      }
    }

    const ok = !this.diagnostics.some((d) => d.severity === 'error');
    return {
      ok,
      types: this.types,
      refs: this.refs,
      bindings: this.bindingDecls,
      diagnostics: this.diagnostics.sort((a, b) => a.start - b.start),
      ir: {
        file: this.file,
        files: this.files,
        src: this.src,
        things: [...this.records.values()],
        enums: [...this.enums.values()],
        globals: [...this.globals.values()].filter((g) => g.type && !isSoft(g.type)),
        globalInits: this.globalInits,
        lambdas: this.lambdas,
        fnRefs: [...this.fnRefs.values()],
        externs: [...this.externs.values()],
        cdeps: this.cdeps,
        instances: this.instanceList.filter((i) => i.status === 'done'),
        main: mainIR,
        mainLocals: mainCtx.locals,
        tests,
      },
    };
  }

  collect(main) {
    const taken = (name) => this.functions.has(name) || this.records.has(name) || this.enums.has(name);
    for (const s of this.program.body) {
      switch (s.type) {
        case 'Fn':
          if (taken(s.name)) this.error(null, s.nameSpan || s, `\`${s.name}\` is defined more than once`);
          else this.functions.set(s.name, s);
          break;
        case 'Type': {
          if (taken(s.name)) {
            this.error(null, s.nameSpan || s, `\`${s.name}\` is defined more than once`);
            break;
          }
          const info = { kind: 'type', name: s.name, decl: s, fields: [], fieldMap: new Map(), methods: new Map(), statics: new Map(), cname: 'T_' + cIdent(s.name), state: 'new' };
          this.members(info, s);
          this.records.set(s.name, info);
          break;
        }
        case 'Enum': {
          if (taken(s.name)) {
            this.error(null, s.nameSpan || s, `\`${s.name}\` is defined more than once`);
            break;
          }
          const info = { kind: 'enum', name: s.name, decl: s, variants: [], variantMap: new Map(), methods: new Map(), statics: new Map(), cname: 'E_' + cIdent(s.name), state: 'new' };
          for (const m of s.members) {
            if (m.type !== 'Variant') continue;
            if (info.variantMap.has(m.name)) {
              this.error(null, m, `variant \`${m.name}\` is declared twice`);
              continue;
            }
            const v = { name: m.name, tag: info.variants.length, node: m, fields: [], info };
            info.variants.push(v);
            info.variantMap.set(m.name, v);
            if (!this.variants.has(m.name)) this.variants.set(m.name, []);
            this.variants.get(m.name).push(v);
          }
          this.members(info, s);
          this.enums.set(s.name, info);
          break;
        }
        case 'Let':
          if (s.names) {
            // let (a, b) = value: a hidden global holds the tuple, each name takes its part
            const hidden = `$tuple${this.globals.size}`;
            this.globals.set(hidden, { name: hidden, mutable: false, stmt: s, hiddenOf: s, annot: null, value: s.value, cname: 'g_tuple' + this.globals.size, type: null, init: null, state: 'new' });
            s.names.forEach((name, i) => {
              if (this.globals.has(name)) this.error(null, s, `\`${name}\` is already declared at the top level`);
              const part = { type: 'Index', obj: { type: 'Name', name: hidden, start: s.start, end: s.end }, index: { type: 'Int', value: BigInt(i), start: s.start, end: s.end }, start: s.start, end: s.end };
              this.globals.set(name, { name, mutable: s.mutable, stmt: s, partOf: s, annot: null, value: part, cname: 'g_' + cIdent(name), type: null, init: null, state: 'new' });
            });
          } else if (this.globals.has(s.name)) this.error(null, s.nameSpan || s, `\`${s.name}\` is already declared at the top level`);
          else this.globals.set(s.name, { name: s.name, mutable: s.mutable, stmt: s, annot: s.annot, value: s.value, cname: 'g_' + cIdent(s.name), type: null, init: null, state: 'new' });
          main.push(s);
          break;
        case 'Extern':
          this.collectExtern(s, taken);
          break;
        case 'Test':
          this.tests.push(s);
          break;
        case 'Use':
          if (!s.resolved) this.error(null, s, `cannot find \`${s.path}\``, 'paths are relative to the file that uses them');
          break;
        default:
          this.noteMainNames(s);
          main.push(s);
      }
    }
    for (const [name, list] of this.variants) {
      if (taken(name) && !this.enums.has(name)) this.error(null, list[0].node, `variant \`${name}\` has the same name as a ${this.records.has(name) ? 'type' : 'function'}`);
    }
  }

  collectExtern(s, taken) {
    if (s.header && !this.cdeps.headers.includes(s.header)) this.cdeps.headers.push(s.header);
    for (const l of s.links) if (!this.cdeps.links.includes(l)) this.cdeps.links.push(l);
    for (const p of s.pkgs) if (!this.cdeps.pkgs.includes(p)) this.cdeps.pkgs.push(p);
    for (const f of s.fns) {
      if (taken(f.name) || this.externs.has(f.name)) {
        this.error(null, f.nameSpan || f, `\`${f.name}\` is defined more than once`);
        continue;
      }
      const ctype = (node, isReturn) => {
        if (!node) return isReturn ? [NOTHING, 'void'] : null;
        if (node.type === 'TName' && node.name === 'none' && isReturn) return [NOTHING, 'void'];
        if (node.type === 'TName' && C_TYPES[node.name] && !node.nullable) return C_TYPES[node.name];
        this.error(null, node, `\`${printType(node)}\` cannot cross into C`, 'use int, float, bool, str, cptr, or a C type such as c_int, c_double, c_size');
        return [ERR, 'int'];
      };
      const params = f.params.map((p) => {
        if (!p.annot) this.error(null, p, `parameter \`${p.name}\` of a C function needs a type`);
        const [t, c] = p.annot ? ctype(p.annot, false) : [ERR, 'int'];
        return { name: p.name, t, c };
      });
      const [ret, cret] = ctype(f.returns, true);
      this.externs.set(f.name, { name: f.name, decl: f, params, ret, cret, header: s.header });
    }
  }

  members(info, decl) {
    for (const m of decl.members) {
      if (m.type !== 'Fn') continue;
      const isMethod = m.params.length && m.params[0].self;
      const table = isMethod ? info.methods : info.statics;
      if (info.methods.has(m.name) || info.statics.has(m.name)) this.error(null, m.nameSpan || m, `\`${info.name}\` already has a function named \`${m.name}\``);
      else if (info.kind === 'type' && decl.members.some((f) => f.type === 'Field' && f.name === m.name)) this.error(null, m.nameSpan || m, `\`${info.name}\` already has a field named \`${m.name}\``);
      else table.set(m.name, m);
    }
  }

  noteMainNames(s) {
    if (!s) return;
    if (s.type === 'Let') this.mainNames.add(s.name);
    if (s.type === 'For') s.vars.forEach((v) => this.mainNames.add(v));
    for (const key of ['body', 'else']) if (Array.isArray(s[key])) s[key].forEach((x) => this.noteMainNames(x));
    if (s.branches) s.branches.forEach((b) => b.body.forEach((x) => this.noteMainNames(x)));
    if (s.arms) s.arms.forEach((a) => (a.body || []).forEach((x) => this.noteMainNames(x)));
  }

  globalType(g) {
    if (g.state === 'done') return g.type;
    if (g.state === 'busy') {
      this.error(null, g.stmt, `the value of \`${g.name}\` depends on itself`);
      return ERR;
    }
    g.state = 'busy';
    g.deps = new Set();
    const ctx = new Ctx('init', null);
    ctx.initOf = g;
    let type = g.annot ? this.resolveType(g.annot, ctx) : null;
    let init = null;
    if (g.value) {
      init = this.expr(g.value, ctx, type || undefined);
      if (type) init = this.coerce(init, type, ctx, g.value);
      else type = init.t;
    } else if (type) {
      if (!hasZero(type) && !isSoft(type)) this.error(null, g.stmt.nameSpan || g.stmt, `top-level \`var ${g.name}\` needs a value`, `${ty(type)} has no empty value; write \`var ${g.name}: ${show(type)} = ...\`, or make it optional: \`${show(type)}?\``);
      init = { k: 'zero', t: type };
    }
    type = this.settleDeclared(type, ctx, g.stmt.nameSpan || g.stmt, g.name);
    g.type = type;
    g.init = init;
    g.locals = ctx.locals;
    g.state = 'done';
    return type;
  }

  /** a declared variable's type must be fully known */
  settleDeclared(type, ctx, node, name) {
    type = prune(type);
    if (type.k === 'nil') {
      this.error(ctx, node, `cannot infer the type of \`${name}\` from \`none\``, `annotate it, like \`var ${name}: Item? = none\``);
      return ERR;
    }
    if (type.k === 'nothing') {
      this.error(ctx, node, `\`${name}\` would hold the result of a function that returns nothing`);
      return ERR;
    }
    return type;
  }

  resolveRecord(info) {
    if (info.state !== 'new') return info;
    info.state = 'busy';
    const ctx = new Ctx('global', null);
    for (const m of info.decl.members) {
      if (m.type !== 'Field') continue;
      let type = m.annot ? this.resolveType(m.annot, ctx) : null;
      let def = null;
      if (m.default) {
        def = this.expr(m.default, ctx, type || undefined);
        if (type) def = this.coerce(def, type, ctx, m.default);
        else type = def.t;
      }
      type = prune(type);
      if (type.k === 'nil' || hasHole(type)) {
        this.error(null, m, `cannot infer the type of field \`${m.name}\``, `annotate it, like \`${m.name}: [int] = []\``);
        type = ERR;
      }
      if (info.fieldMap.has(m.name)) this.error(null, m, `field \`${m.name}\` is declared twice`);
      const f = { name: m.name, type, def, cname: 'f_' + cIdent(m.name), node: m };
      info.fields.push(f);
      info.fieldMap.set(m.name, f);
    }
    info.defaultLocals = ctx.locals;
    info.state = 'done';
    return info;
  }

  resolveEnum(info) {
    if (info.state !== 'new') return info;
    info.state = 'busy';
    const ctx = new Ctx('global', null);
    for (const v of info.variants) {
      v.fields = v.node.fields.map((f) => ({ name: f.name, type: this.resolveType(f.annot, ctx), cname: 'f_' + cIdent(f.name) }));
    }
    info.state = 'done';
    return info;
  }

  resolveType(node, ctx) {
    switch (node.type) {
      case 'TList':
        return node.nullable ? optOf(listOf(this.resolveType(node.of, ctx))) : listOf(this.resolveType(node.of, ctx));
      case 'TMap': {
        const key = this.resolveType(node.key, ctx);
        if (!hashable(key) && !isSoft(key)) this.error(ctx, node.key, `map keys must be \`int\`, \`float\`, \`str\`, \`bool\` or tuples of them, not ${ty(key)}`);
        const t = mapOf(key, this.resolveType(node.value, ctx));
        return node.nullable ? optOf(t) : t;
      }
      case 'TFn': {
        const t = fnOf(node.params.map((p) => this.resolveType(p, ctx)), this.resolveType(node.ret, ctx));
        return node.nullable ? optOf(t) : t;
      }
      case 'TTuple': {
        const t = tupleOf(node.items.map((p) => this.resolveType(p, ctx)));
        return node.nullable ? optOf(t) : t;
      }
      case 'TSet': {
        const of = this.resolveType(node.of, ctx);
        if (!hashable(of) && !isSoft(of)) this.error(ctx, node.of, `set elements must be \`int\`, \`float\`, \`str\`, \`bool\` or tuples of them, not ${ty(of)}`);
        return node.nullable ? optOf(setOf(of)) : setOf(of);
      }
      case 'TName': {
        let t;
        switch (node.name) {
          case 'int': t = INT; break;
          case 'float': t = FLOAT; break;
          case 'bool': t = BOOL; break;
          case 'str': t = TEXT; break;
          case 'none': t = NOTHING; break;
          case 'cptr': t = CPTR; break;
          default:
            if (this.records.has(node.name) || this.enums.has(node.name)) {
              const info = this.records.get(node.name) || this.enums.get(node.name);
              this.ref(node, info.decl, { start: node.start, end: node.start + node.name.length });
            }
            if (this.records.has(node.name)) t = recordOf(this.resolveRecord(this.records.get(node.name)), !!node.nullable);
            else if (this.enums.has(node.name)) t = enumOf(this.resolveEnum(this.enums.get(node.name)));
            else {
              const guess = closest(node.name, ['int', 'float', 'bool', 'str', ...this.records.keys(), ...this.enums.keys()]);
              this.error(ctx, node, `unknown type \`${node.name}\``, guess ? `did you mean \`${guess}\`?` : null);
              return ERR;
            }
        }
        if (node.nullable) {
          if (t.k === 'nothing') {
            this.error(ctx, node, '`none?` is not a type');
            return ERR;
          }
          return optOf(t);
        }
        return t;
      }
    }
    return ERR;
  }

  // ---- instances ----

  bodyOf(decl) {
    let body = this.bodies.get(decl);
    if (!body) {
      body = decl.expr ? [{ type: 'Return', value: decl.expr, start: decl.expr.start, end: decl.expr.end, implicit: true }] : tail(decl.body);
      this.bodies.set(decl, body);
    }
    return body;
  }

  instanceFor(decl, owner, types, ctx, at) {
    for (const t of types) {
      const p = prune(t);
      if (p.k === 'pending') return { pending: true };
      if (p.k === 'error') return { error: true };
    }
    const key = (owner ? owner.name + '.' : '') + decl.name + '(' + types.map(mangle).join(',') + ')';
    let inst = this.instances.get(key);
    if (inst) return { inst };
    const count = this.instanceList.filter((i) => i.decl === decl).length;
    if (count >= 40) {
      this.error(ctx, at, `\`${decl.name}\` is instantiated for too many different types`, 'it probably calls itself with ever larger types; annotate its parameters');
      return { error: true };
    }
    const isMethod = !!(decl.params.length && decl.params[0].self);
    inst = {
      key, decl, owner, name: decl.name, paramTypes: types, ret: null, retGuess: null, status: 'new', body: null, locals: [], params: [],
      cname: (owner ? 'm_' + cIdent(owner.name) + '_' : 'fn_') + cIdent(decl.name) + (count ? '_' + (count + 1) : ''),
      isMethod,
      thing: isMethod ? owner : null,
      line: this.line(decl),
    };
    this.instances.set(key, inst);
    this.instanceList.push(inst);
    if (decl.returns) {
      inst.ret = this.resolveType(decl.returns, ctx);
      inst.status = 'inferred';
    } else if (!returnsValue(this.bodyOf(decl))) {
      inst.ret = NOTHING;
      inst.status = 'inferred';
    } else this.infer(inst);
    this.worklist.push(inst);
    return { inst };
  }

  infer(inst) {
    inst.status = 'inferring';
    let guess = null;
    let conflict = null;
    let valued = false;
    for (let round = 0; round < 6; round++) {
      inst.retGuess = guess;
      const ctx = this.fnCtx(inst, true);
      this.block(this.bodyOf(inst.decl), ctx);
      let next = null;
      valued = false;
      for (const r of ctx.rets) {
        const t = prune(r.t);
        if (t.k === 'nothing' || (r.implicit && isSoft(t))) continue;
        valued = true;
        if (isSoft(t)) continue;
        if (!next) next = t;
        else {
          const j = join(next, t);
          if (!j) {
            conflict = { a: next, b: t, node: r.node };
            break;
          }
          next = j;
        }
      }
      if (conflict || !next) break;
      if (guess && same(guess, next)) break;
      guess = next;
    }
    if (!guess && !conflict && !valued) guess = NOTHING;
    inst.ret = guess;
    inst.conflict = conflict;
    inst.status = 'inferred';
  }

  fnCtx(inst, inferring) {
    const ctx = new Ctx('fn', inst);
    ctx.inferring = inferring;
    inst.params = [];
    if (inst.isMethod) {
      const t = inst.owner.kind === 'enum' ? enumOf(inst.owner) : recordOf(inst.owner);
      ctx.self = { type: t };
    }
    const params = inst.decl.params.filter((p) => !p.self);
    params.forEach((p, i) => {
      const v = ctx.newLocal(p.name, inst.paramTypes[i], { isParam: true, decl: p });
      ctx.locals.pop();
      ctx.scopes[0].set(p.name, v);
      ctx.assigned.add(v);
      inst.params.push(v);
    });
    return ctx;
  }

  drain() {
    while (this.worklist.length) {
      const inst = this.worklist.shift();
      if (inst.status === 'done') continue;
      if (!inst.ret) {
        if (inst.conflict) {
          this.error(null, inst.conflict.node, `\`${inst.name}\` returns ${ty(inst.conflict.a)} in one place and ${ty(inst.conflict.b)} in another`, `declare the return type, like \`-> ${show(inst.conflict.a)}\``);
        } else this.error(null, inst.decl.nameSpan || inst.decl, `cannot infer the return type of \`${inst.name}\``, 'declare it, like `-> int`');
        inst.ret = ERR;
      }
      if (prune(inst.ret).k !== 'nothing' && hasHole(inst.ret)) {
        this.error(null, inst.decl.nameSpan || inst.decl, `cannot infer the element type returned by \`${inst.name}\``, 'declare the return type, like `-> [int]`');
        inst.ret = ERR;
      }
      const ctx = this.fnCtx(inst, false);
      const body = this.block(this.bodyOf(inst.decl), ctx);
      const r = prune(inst.ret);
      if (ctx.completes && r.k !== 'nothing' && r.k !== 'error') {
        this.error(null, inst.decl.nameSpan || inst.decl, `\`${inst.name}\` can reach its end without returning a value`, `every path through a function returning ${ty(r)} must end in a value or \`return\``);
      }
      inst.body = body;
      inst.locals = ctx.locals;
      inst.status = 'done';
    }
  }

  checkUnused(decl, owner) {
    if (this.instanceList.some((i) => i.decl === decl)) return;
    const params = decl.params.filter((p) => !p.self);
    const ctx = new Ctx('global', null);
    if (params.every((p) => p.annot || p.default)) {
      const types = params.map((p) => (p.annot ? this.resolveType(p.annot, ctx) : this.expr(p.default, ctx).t));
      if (types.some((t) => hasHole(t) || prune(t).k === 'nil')) return;
      this.instanceFor(decl, owner, types, ctx, decl);
      return;
    }
    // generic and never called: check what doesn't depend on the parameter types
    const types = params.map((p) => (p.annot ? this.resolveType(p.annot, ctx) : ERR));
    const inst = { decl, owner, name: decl.name, paramTypes: types, ret: decl.returns ? this.resolveType(decl.returns, ctx) : ERR, retGuess: ERR, status: 'lint', isMethod: !!(decl.params.length && decl.params[0].self), params: [] };
    const lint = this.fnCtx(inst, false);
    lint.kind = 'lint';
    this.block(this.bodyOf(decl), lint);
  }

  // ---- statements ----

  block(stmts, ctx) {
    const out = [];
    let completes = true;
    let warned = false;
    for (const s of stmts) {
      if (!completes && !warned && s.type !== 'Comment') {
        this.warn(ctx, s, 'unreachable code');
        warned = true;
      }
      const ir = this.stmt(s, ctx);
      if (ir) Array.isArray(ir) ? out.push(...ir) : out.push(ir);
      if (ctx.completes === false) completes = false;
    }
    ctx.completes = completes;
    return out;
  }

  nested(stmts, ctx, scope) {
    const saved = new Set(ctx.assigned);
    ctx.scopes.push(scope || new Map());
    const ir = this.block(stmts, ctx);
    ctx.scopes.pop();
    const out = { ir, completes: ctx.completes, assigned: ctx.assigned };
    ctx.assigned = saved;
    return out;
  }

  merge(results, ctx, exhaustive) {
    let completes = false;
    let assigned = null;
    const all = exhaustive ? results : [...results, { completes: true, assigned: ctx.assigned }];
    for (const r of all) {
      if (!r.completes) continue;
      completes = true;
      if (!assigned) assigned = new Set(r.assigned);
      else for (const v of [...assigned]) if (!r.assigned.has(v)) assigned.delete(v);
    }
    ctx.completes = completes;
    if (assigned) ctx.assigned = assigned;
  }

  stmt(s, ctx) {
    ctx.completes = true;
    const line = this.line(s);
    switch (s.type) {
      case 'Comment':
        return null;
      case 'ExprStmt': {
        const e = this.expr(s.expr, ctx);
        if (!['Call', 'Pipe', 'MatchExpr'].includes(s.expr.type) && !isSoft(e.t)) {
          let help = null;
          if (s.expr.type === 'Compare' && s.expr.ops[0] === '==') help = 'to assign, write `=`';
          else if (ctx.kind === 'fn') help = 'to return it, write `return ...` or make it the last line of the function';
          else if (s.expr.type === 'Name') help = `to show it, write \`print(${s.expr.name})\``;
          this.error(ctx, s.expr, 'expression result is unused', help);
        }
        return { k: 'expr', e, line };
      }
      case 'Let':
        return this.letStmt(s, ctx, line);
      case 'Assign':
        return this.assign(s, ctx, line);
      case 'If': {
        const branches = [];
        const results = [];
        for (const b of s.branches) {
          const scope = new Map();
          const saved = new Set(ctx.assigned);
          ctx.scopes.push(scope);
          const c = this.condition(b.cond, ctx, scope);
          ctx.scopes.pop();
          ctx.assigned = new Set(saved);
          for (const v of scope.values()) ctx.assigned.add(v);
          const r = this.nested(b.body, ctx, scope);
          ctx.assigned = new Set(saved);
          branches.push({ c, body: r.ir });
          results.push(r);
        }
        let elseIr = null;
        if (s.else) {
          const r = this.nested(s.else, ctx);
          elseIr = r.ir;
          results.push(r);
        }
        this.merge(results, ctx, !!s.else);
        return { k: 'if', branches, else: elseIr, line };
      }
      case 'While': {
        const c = this.condition(s.cond, ctx, null);
        ctx.loops++;
        const r = this.nested(s.body, ctx);
        ctx.loops--;
        ctx.completes = !(s.cond.type === 'Bool' && s.cond.value) || this.breaks(s.body);
        return { k: 'while', c, body: r.ir, line };
      }
      case 'Loop': {
        ctx.loops++;
        const r = this.nested(s.body, ctx);
        ctx.loops--;
        ctx.completes = this.breaks(s.body);
        return { k: 'forever', body: r.ir, line };
      }
      case 'For': {
        const ir = this.forLoop(s, ctx, line);
        ctx.completes = true;
        return ir;
      }
      case 'Break':
      case 'Continue':
        if (!ctx.loops) {
          this.error(ctx, s, `\`${s.type.toLowerCase()}\` outside of a loop`);
          return null;
        }
        ctx.completes = false;
        return { k: s.type === 'Break' ? 'break' : 'skip', line };
      case 'Return':
        return this.ret(s, ctx, line);
      case 'Match':
        return this.matchStmt(s, ctx, line);
      case 'Assert': {
        const c = this.condition(s.cond, ctx, null);
        const msg = s.message ? this.asText(this.expr(s.message, ctx), ctx, s.message) : null;
        return { k: 'check', c, msg, text: this.src ? this.src.slice(s.cond.start, s.cond.end) : printExpr(s.cond), line };
      }
      case 'Fn':
      case 'Type':
      case 'Enum':
      case 'Test':
        this.error(ctx, s, `${s.type === 'Fn' ? 'functions' : s.type === 'Test' ? 'tests' : 'types'} must be declared at the top level`);
        return null;
      case 'Use':
        this.error(ctx, s, '`use` must be at the top level');
        return null;
      default:
        this.error(ctx, s, `unsupported statement \`${s.type}\``);
        return null;
    }
  }

  breaks(stmts) {
    for (const s of stmts || []) {
      if (s.type === 'Break') return true;
      if (s.type === 'If' && (s.branches.some((b) => this.breaks(b.body)) || this.breaks(s.else))) return true;
      if (s.type === 'Match' && s.arms.some((a) => this.breaks(a.body))) return true;
    }
    return false;
  }

  /** a condition; `x is Pattern` (alone, or first in an `and` chain) binds names into `scope` */
  condition(node, ctx, scope) {
    if (scope && node.type === 'Is' && !node.negate) return this.isTest(node, ctx, scope);
    if (scope && node.type === 'Binary' && node.op === 'and' && (node.left.type === 'Is' || (node.left.type === 'Binary' && node.left.op === 'and'))) {
      const a = this.condition(node.left, ctx, scope);
      for (const v of scope.values()) ctx.assigned.add(v);
      const b = this.condition(node.right, ctx, scope);
      return { k: 'logic', op: 'and', a, b, t: BOOL };
    }
    const c0 = this.expr(node, ctx, BOOL);
    const c = prune(c0.t).k === 'opt' && prune(prune(c0.t).of).k === 'bool' ? this.value(c0, node) : c0;
    const t = prune(c.t);
    if (t.k !== 'bool' && !isSoft(t)) {
      let help = null;
      if (t.k === 'list' || t.k === 'text' || t.k === 'map') help = 'test emptiness with `.is_empty`, like `not items.is_empty`';
      if (t.k === 'thing' || t.k === 'opt') help = 'test for a missing value with `is none` or `!= none`';
      if (t.k === 'int' || t.k === 'float') help = 'compare it, like `x != 0`';
      this.error(ctx, node, `expected \`bool\`, found ${ty(t)}`, help);
      return { k: 'bool', v: false, t: BOOL };
    }
    return c;
  }

  /** a name declared here would hide another one in the same function */
  shadows(name, ctx) {
    if (ctx.lookup(name)) return true;
    if (ctx.kind === 'main' && ctx.ready) {
      const g = this.globals.get(name);
      if (g && ctx.ready.has(g)) return true;
    }
    return false;
  }

  letStmt(s, ctx, line) {
    if (s.names && ctx.kind === 'main' && ctx.scopes.length === 1) {
      const out = [];
      for (const g of this.globals.values()) {
        if (g.stmt !== s) continue;
        ctx.ready.add(g);
        if (!g.type || isSoft(g.type)) continue;
        const ir = { k: 'assign', target: { k: 'global', name: g.cname, t: g.type }, e: g.init, line, locals: g.locals, global: g };
        if (g.partOf) g.deps.add([...this.globals.values()].find((x) => x.hiddenOf === s));
        this.globalInits.push(ir);
        out.push(ir);
      }
      return out;
    }
    if (s.names) return this.destructure(s, ctx, line);
    // top-level declarations are globals, typed in advance
    if (ctx.kind === 'main' && ctx.scopes.length === 1 && this.globals.get(s.name)?.stmt === s) {
      const g = this.globals.get(s.name);
      ctx.ready.add(g);
      if (g.type && !isSoft(g.type)) this.types.set(s, g.type);
      if (!g.type || isSoft(g.type)) return null;
      const ir = { k: 'assign', target: { k: 'global', name: g.cname, t: g.type }, e: g.init, line, locals: g.locals, global: g };
      this.globalInits.push(ir);
      return ir;
    }
    if (this.shadows(s.name, ctx)) {
      this.error(ctx, s.nameSpan || s, `\`${s.name}\` is already declared`, `to change it, assign without \`${s.mutable ? 'var' : 'let'}\`: \`${s.name} = ...\`, or pick a new name`);
      return null;
    }
    let type = s.annot ? this.resolveType(s.annot, ctx) : null;
    let e = null;
    if (s.value) {
      e = this.expr(s.value, ctx, type || undefined);
      if (type) e = this.coerce(e, type, ctx, s.value);
      else type = e.t;
    }
    type = this.settleDeclared(type, ctx, s.nameSpan || s, s.name);
    if (prune(type).k === 'pending') type = PENDING;
    const v = ctx.newLocal(s.name, type, { mutable: s.mutable, node: s, decl: s });
    ctx.scopes[ctx.scopes.length - 1].set(s.name, v);
    if (!ctx.inferring && !isSoft(type)) this.types.set(s, type);
    if (!e) {
      if (!hasZero(type)) return null; // assigned later; reads before that are errors
      e = { k: 'zero', t: type };
    }
    ctx.assigned.add(v);
    return { k: 'assign', target: { k: 'local', name: v.cname, t: type }, e, line };
  }

  findVar(name, ctx) {
    const v = ctx.lookup(name);
    if (v) return { v, global: null };
    const g = this.globals.get(name);
    if (g) return { v: null, global: g };
    return null;
  }

  assign(s, ctx, line) {
    const target = s.target;
    if (target.type === 'Name') {
      const found = this.findVar(target.name, ctx);
      if (!found) {
        this.unknownName(target, ctx, true);
        if (s.value) this.expr(s.value, ctx);
        return null;
      }
      const v = found.v || found.global;
      this.ref(target, found.v ? found.v.decl : this.globalDecl(found.global));
      if (!v.mutable) {
        const why = v.isLoop ? 'it is a loop variable' : v.isParam ? 'it is a parameter' : v.isBinding ? 'it is bound by a pattern' : 'it is declared with `let`';
        const help = v.isParam || v.isLoop || v.isBinding ? `copy it into a variable first: \`var ${target.name}2 = ${target.name}\`` : `declare it with \`var\` to make it changeable`;
        this.error(ctx, target, `cannot assign to \`${target.name}\`: ${why}`, help);
        return null;
      }
      if (found.global && ctx.kind === 'main' && ctx.ready && !ctx.ready.has(found.global)) {
        this.error(ctx, target, `\`${target.name}\` is used before its declaration`, 'move the declaration above this line');
      }
      const type = found.v ? found.v.type : this.globalType(found.global);
      if (found.global && ctx.kind !== 'main' && ctx.kind !== 'init') found.global.shared = true;
      const ref = found.v ? { k: 'local', name: found.v.cname, t: type } : { k: 'global', name: found.global.cname, t: type };
      if (s.op !== '=') {
        if (found.v && !ctx.assigned.has(found.v)) this.error(ctx, target, `\`${target.name}\` is used before it has a value`);
        return this.update(s, ref, ref, type, ctx, line);
      }
      let e = this.expr(s.value, ctx, type);
      e = this.coerce(e, type, ctx, s.value);
      if (found.v) ctx.assigned.add(found.v);
      return { k: 'assign', target: ref, e, line };
    }
    if (target.type === 'Index') {
      const obj = this.expr(target.obj, ctx);
      const ot = prune(obj.t);
      if (isSoft(ot)) return null;
      if (ot.k === 'list') {
        if (target.index.type === 'Range') {
          this.error(ctx, target.index, 'cannot assign to a slice');
          return null;
        }
        const idx = this.intIndex(this.expr(target.index, ctx), ctx, target.index);
        if (s.op !== '=') return this.update(s, { k: 'index', obj, idx, t: ot.of, line }, { k: 'index', obj, idx, t: ot.of, line }, ot.of, ctx, line);
        const e = this.coerce(this.expr(s.value, ctx, ot.of), ot.of, ctx, s.value);
        return { k: 'set_index', obj, idx, e, line };
      }
      if (ot.k === 'map') {
        const key = this.coerce(this.expr(target.index, ctx, ot.key), ot.key, ctx, target.index);
        if (s.op !== '=') return this.update(s, { k: 'key', obj, key, t: ot.val, line }, { k: 'get_key', obj, key, t: ot.val, line }, ot.val, ctx, line);
        const e = this.coerce(this.expr(s.value, ctx, ot.val), ot.val, ctx, s.value);
        return { k: 'set_key', obj, key, e, line };
      }
      if (ot.k === 'text') this.error(ctx, target, 'strings are immutable', 'build a new string instead, for example with `.replace(...)`');
      else this.error(ctx, target.obj, `cannot index into ${ty(ot)}`);
      return null;
    }
    if (target.type === 'Field') {
      const f = this.fieldOf(target, ctx);
      if (!f) return null;
      if (s.op !== '=') {
        const ref = { k: 'field', obj: f.obj, field: f.field, t: f.field.type, line };
        return this.update(s, ref, ref, f.field.type, ctx, line);
      }
      const e = this.coerce(this.expr(s.value, ctx, f.field.type), f.field.type, ctx, s.value);
      return { k: 'set_field', obj: f.obj, field: f.field, e, line };
    }
    this.error(ctx, target, 'invalid assignment target');
    return null;
  }

  /** `x op= value`; `ref` is the target for codegen, `read` reads it as an expression */
  update(s, ref, read, type, ctx, line) {
    const op = s.op.slice(0, -1);
    const t = prune(type);
    const value = this.expr(s.value, ctx, t.k === 'list' ? t : undefined);
    if (op === '+' && t.k === 'list') {
      const vt = prune(value.t);
      if (vt.k === 'list' && unify(t.of, vt.of)) return { k: 'expr', e: { k: 'bi', op: 'list.add_all', args: [read, value], t: NOTHING, line }, line };
      if (!isSoft(vt)) this.error(ctx, s.value, `expected ${ty(t)}, found ${ty(vt)}`, 'to append one element, use `.push(x)`');
      return null;
    }
    const result = this.arith(op, { k: 'cur', t }, value, ctx, s, line);
    if (isSoft(result.t)) return null;
    if (!same(result.t, t) && !(t.k === 'float' && prune(result.t).k === 'int')) {
      this.error(ctx, s, `this produces ${ty(result.t)}, but the target is ${ty(t)}`, t.k === 'int' && prune(result.t).k === 'float' ? (op === '/' ? 'use `//=` for whole-number division' : 'declare the variable as a float, like `var x = 0.0`') : null);
      return null;
    }
    return { k: 'update', target: ref, e: prune(result.t).k === 'int' && t.k === 'float' ? this.toFloat(result) : result, t, line };
  }

  ret(s, ctx, line) {
    ctx.completes = false;
    const inst = ctx.inst;
    if (!inst) {
      if (ctx.kind === 'test' && !s.value) return { k: 'give', e: null, line };
      this.error(ctx, s, '`return` outside of a function');
      return null;
    }
    const r = ctx.inferring ? null : prune(inst.ret);
    if (!s.value) {
      if (r && r.k !== 'nothing' && r.k !== 'error') this.error(ctx, s, `\`${inst.name}\` must return ${ty(r)}`, 'write `return value`');
      return { k: 'give', e: null, line };
    }
    const want = r && !isSoft(r) && r.k !== 'nothing' ? r : undefined;
    let e = this.expr(s.value, ctx, want);
    const et = prune(e.t);
    if (s.implicit && et.k === 'nothing') {
      // the last statement was a call that returns nothing: not a result
      ctx.completes = true;
      return { k: 'expr', e, line };
    }
    if (ctx.inferring) {
      ctx.rets.push({ t: e.t, node: s.value, implicit: !!s.implicit });
      return { k: 'give', e, line };
    }
    if (r.k === 'nothing') {
      if (s.implicit) {
        ctx.completes = true;
        if (!['Call', 'Pipe', 'MatchExpr'].includes(s.value.type) && !isSoft(et)) this.error(ctx, s.value, 'expression result is unused', `\`${inst.name}\` is declared to return nothing`);
        return { k: 'expr', e, line };
      }
      this.error(ctx, s.value, `\`${inst.name}\` does not return a value`, inst.decl.returns ? null : 'declare a return type, like `-> int`');
      return { k: 'expr', e, line };
    }
    if (et.k === 'nothing') {
      this.error(ctx, s.value, 'this expression has no value');
      return { k: 'give', e: null, line };
    }
    e = this.coerce(e, r, ctx, s.value);
    return { k: 'give', e, line };
  }

  forLoop(s, ctx, line) {
    const scope = new Map();
    const names = [...s.vars, ...(s.pattern || [])];
    for (const name of names) {
      if (name !== '_' && this.shadows(name, ctx)) this.error(ctx, s, `\`${name}\` is already declared`, 'pick another name for the loop variable');
    }
    if (new Set(names.filter((x) => x !== '_')).size !== names.filter((x) => x !== '_').length) this.error(ctx, s, 'the loop variables need different names');
    const spanOf = (name) => {
      const i = s.vars.indexOf(name);
      if (i >= 0) return s.varSpans ? s.varSpans[i] : null;
      const j = (s.pattern || []).indexOf(name);
      return j >= 0 && s.patternSpans ? s.patternSpans[j] : null;
    };
    const loopVar = (name, type) => {
      const v = ctx.newLocal(name === '_' ? 'unused' : name, type, { isLoop: true, decl: name === '_' ? null : this.binding(s, name, spanOf(name)) });
      if (name !== '_') scope.set(name, v);
      ctx.assigned.add(v);
      return v;
    };
    const unpack = [];
    // the loop's item: a name, or a tuple taken apart into names
    const itemVar = (type) => {
      if (!s.pattern) return loopVar(s.vars[s.vars.length - 1], type);
      const t = prune(type);
      const item = loopVar('$item', type);
      if (t.k !== 'tuple' || t.items.length !== s.pattern.length) {
        if (!isSoft(t)) this.error(ctx, s.iter, `\`(${s.pattern.join(', ')})\` takes apart a tuple of ${s.pattern.length}, but the items are ${ty(t)}`);
        s.pattern.forEach((nm) => loopVar(nm, ERR));
        return item;
      }
      s.pattern.forEach((nm, k) => {
        const v = loopVar(nm, t.items[k]);
        unpack.push({ k: 'assign', target: { k: 'local', name: v.cname, t: t.items[k] }, e: { k: 'tuple_get', e: { k: 'local', name: item.cname, t }, i: k, t: prune(t.items[k]) }, line });
      });
      return item;
    };
    const indexName = s.pattern ? s.vars[0] || null : s.vars.length === 2 ? s.vars[0] : null;
    const finish = (head) => {
      ctx.loops++;
      const r = this.nested(s.body, ctx, scope);
      ctx.loops--;
      return Object.assign(head, { body: [...unpack, ...r.ir], line });
    };
    if (s.iter.type === 'Range') {
      const range = this.range(s.iter, ctx, true);
      if (s.vars.length > 1 || s.pattern) this.error(ctx, s, 'a range yields one value per step', `write \`for ${s.vars[0] || 'i'} in ...\``);
      const v = loopVar(s.vars[0] || '_', range.t);
      return finish({ k: 'for_range', v: v.cname, range, t: range.t });
    }
    const coll = this.value(this.expr(s.iter, ctx), s.iter);
    const ct = prune(coll.t);
    if (ct.k === 'list') {
      if (hasHole(ct.of)) this.error(ctx, s.iter, 'cannot infer the element type of this list', 'annotate it, like `var items: [int] = []`');
      const collTemp = ctx.temp(ct);
      const idxTemp = ctx.temp(INT);
      const idx = indexName ? loopVar(indexName, INT) : null;
      const item = itemVar(ct.of);
      return finish({ k: 'for_list', coll, collTemp: collTemp.cname, idxTemp: idxTemp.cname, idx: idx && idx.cname, item: item.cname, t: ct });
    }
    if (ct.k === 'text') {
      const idx = indexName ? loopVar(indexName, INT) : null;
      const ch = itemVar(TEXT);
      const collTemp = ctx.temp(TEXT);
      const posTemp = ctx.temp(INT);
      return finish({ k: 'for_text', coll, collTemp: collTemp.cname, posTemp: posTemp.cname, idx: idx && idx.cname, ch: ch.cname });
    }
    if (ct.k === 'map' || ct.k === 'set') {
      const keyName = s.pattern ? s.pattern[0] : s.vars[0];
      const valName = ct.k === 'map' ? (s.pattern ? s.pattern[1] : s.vars[1]) : null;
      if (ct.k === 'set' && (s.vars.length > 1 || s.pattern)) this.error(ctx, s, 'a set yields one value per step', `write \`for ${s.vars[0] || 'x'} in ...\``);
      const key = loopVar(keyName || '_', ct.k === 'map' ? ct.key : ct.of);
      const val = valName ? loopVar(valName, ct.val) : null;
      const mt = ct.k === 'map' ? ct : mapOf(ct.of, BOOL);
      const collTemp = ctx.temp(mt);
      const idxTemp = ctx.temp(INT);
      return finish({ k: 'for_map', coll, collTemp: collTemp.cname, idxTemp: idxTemp.cname, key: key.cname, val: val && val.cname, t: mt });
    }
    if (!isSoft(ct)) this.error(ctx, s.iter, `cannot iterate over ${ty(ct)}`, ct.k === 'int' ? `write a range, like \`0..${printExpr(s.iter)}\`` : null);
    for (const nm of names) loopVar(nm, ERR);
    finish({});
    return null;
  }

  /** let (a, b) = value inside a function */
  destructure(s, ctx, line) {
    const value = this.expr(s.value, ctx);
    const t = prune(value.t);
    for (const name of s.names) if (this.shadows(name, ctx)) this.error(ctx, s, `\`${name}\` is already declared`);
    if (t.k !== 'tuple' || t.items.length !== s.names.length) {
      if (!isSoft(t)) this.error(ctx, s.value, `\`(${s.names.join(', ')})\` takes apart a tuple of ${s.names.length}, but the value is ${ty(t)}`);
      for (const name of s.names) {
        const v = ctx.newLocal(name, ERR, { mutable: s.mutable, decl: this.binding(s, name, s.nameSpans ? s.nameSpans[s.names.indexOf(name)] : null) });
        ctx.scopes[ctx.scopes.length - 1].set(name, v);
        ctx.assigned.add(v);
      }
      return null;
    }
    const temp = ctx.temp(t);
    const out = [{ k: 'assign', target: { k: 'local', name: temp.cname, t }, e: value, line }];
    s.names.forEach((name, i) => {
      const v = ctx.newLocal(name, t.items[i], { mutable: s.mutable, decl: this.binding(s, name, s.nameSpans ? s.nameSpans[i] : null) });
      ctx.scopes[ctx.scopes.length - 1].set(name, v);
      ctx.assigned.add(v);
      out.push({ k: 'assign', target: { k: 'local', name: v.cname, t: t.items[i] }, e: { k: 'tuple_get', e: { k: 'local', name: temp.cname, t }, i, t: prune(t.items[i]) }, line });
    });
    return out;
  }

  /** a set literal: {a, b, c} */
  setLit(n, ctx, expected) {
    const want = expected && prune(expected).k === 'opt' ? prune(prune(expected).of) : expected && prune(expected);
    const exp = want && want.k === 'set' ? want : null;
    const items = n.items.map((x) => this.expr(x, ctx, exp ? exp.of : undefined));
    let elem = exp ? prune(exp.of) : null;
    for (let i = 0; i < items.length; i++) {
      if (isSoft(items[i].t)) return { k: 'error', t: ERR };
      const j = elem ? join(elem, items[i].t) : prune(items[i].t);
      if (!j) {
        this.error(ctx, n.items[i], `set elements must share a type: found ${ty(items[i].t)} after ${ty(elem)}`);
        return { k: 'error', t: ERR };
      }
      elem = j;
    }
    if (!hashable(elem) || prune(elem).k === 'hole') {
      this.error(ctx, n, `set elements must be \`int\`, \`float\`, \`str\`, \`bool\` or tuples of them, found ${ty(elem)}`);
      return { k: 'error', t: ERR };
    }
    return { k: 'set', items: items.map((x, i) => this.coerce(x, elem, ctx, n.items[i])), t: setOf(elem) };
  }

  /** a ?? b: the value of an optional, or b when it is none */
  coalesce(n, ctx, expected) {
    const a = this.expr(n.left, ctx);
    const ta = prune(a.t);
    if (isSoft(ta)) {
      this.expr(n.right, ctx);
      return { k: 'error', t: ERR };
    }
    if (!isOptional(ta)) {
      this.error(ctx, n.left, `\`??\` needs an optional value on the left, found ${ty(ta)}`, ta.k === 'nil' ? null : 'the left side always has a value, so `??` is not needed');
      this.expr(n.right, ctx);
      return { k: 'error', t: ERR };
    }
    const inner = unwrapType(ta);
    const b = this.expr(n.right, ctx, inner);
    const t = join(inner, b.t);
    if (!t || isOptional(t) && !isOptional(b.t)) {
      this.error(ctx, n.right, `mismatched types: expected ${ty(inner)}, found ${ty(b.t)}`);
      return { k: 'error', t: ERR };
    }
    return { k: 'coalesce', a, b: this.coerce(b, t, ctx, n.right), inner: inner, t };
  }

  /** a lambda used as a value: lifted to a C function that keeps copies of the variables it uses */
  lambdaValue(n, expected, ctx) {
    const exp = expected && prune(expected).k === 'opt' ? prune(prune(expected).of) : expected && prune(expected);
    const want = exp && exp.k === 'fn' ? exp : null;
    const params = n.shorthand ? ['$it'] : n.params;
    if (want && want.params.length !== params.length) {
      this.error(ctx, n, `this lambda takes ${params.length} parameter${params.length === 1 ? '' : 's'}, but ${ty(want)} takes ${want.params.length}`);
      return { k: 'error', t: ERR };
    }
    const types = params.map((p, i) => {
      if (n.paramTypes && n.paramTypes[i]) return this.resolveType(n.paramTypes[i], ctx);
      if (want) return want.params[i];
      return null;
    });
    const missing = params.findIndex((p, i) => !types[i]);
    if (missing >= 0) {
      const name = params[missing] === '$it' ? 'it' : params[missing];
      this.error(ctx, n, `cannot infer the type of lambda parameter \`${name}\``, `annotate it, like \`(${name}: int) => ...\`, or give the variable a function type, like \`let f: (int) -> int = ...\``);
      return { k: 'error', t: ERR };
    }
    const lctx = new Ctx('lambda', ctx.inst);
    lctx.parent = ctx;
    lctx.self = ctx.self;
    lctx.inferring = ctx.inferring;
    const vars = params.map((p, i) => {
      const v = lctx.newLocal(p.startsWith('$') ? 'it' : p, types[i], { isParam: true, decl: p.startsWith('$') ? null : this.binding(n, p, n.paramSpans ? n.paramSpans[i] : null) });
      lctx.locals.pop();
      lctx.scopes[0].set(p, v);
      lctx.assigned.add(v);
      return v;
    });
    let body = this.expr(n.body, lctx, want && prune(want.ret).k !== 'nothing' ? want.ret : undefined);
    let ret = prune(body.t);
    if (want && !isSoft(want.ret)) {
      if (prune(want.ret).k === 'nothing') ret = NOTHING;
      else {
        body = this.coerce(body, want.ret, lctx, n.body);
        ret = prune(want.ret);
      }
    }
    if (isSoft(ret)) return { k: 'error', t: ret.k === 'pending' ? PENDING : ERR };
    if (ret.k === 'nil' || hasHole(ret)) {
      this.error(ctx, n.body, 'cannot infer the type this lambda returns', 'give the variable a function type, like `let f: (int) -> int? = ...`');
      return { k: 'error', t: ERR };
    }
    const t = fnOf(types, ret);
    if (!lctx.real) return { k: 'error', t };
    const lam = {
      cname: `lam_${this.lambdas.length + 1}`,
      params: vars,
      ret,
      body,
      locals: lctx.locals.filter((v) => !v.captured),
      captures: [...lctx.captures].map(([outer, inner]) => ({ from: outer.cname, to: inner.cname, t: inner.type })),
      self: lctx.capturesSelf ? ctx.self.type : null,
    };
    this.lambdas.push(lam);
    return { k: 'closure', lam, t };
  }

  /** a named function used as a value */
  fnRef(decl, n, ctx, expected) {
    const exp = expected && prune(expected).k === 'opt' ? prune(prune(expected).of) : expected && prune(expected);
    const want = exp && exp.k === 'fn' ? exp : null;
    const params = decl.params.filter((p) => !p.self);
    if (want && want.params.length !== params.length) {
      this.error(ctx, n, `\`${decl.name}\` takes ${params.length} argument${params.length === 1 ? '' : 's'}, but ${ty(want)} takes ${want.params.length}`);
      return { k: 'error', t: ERR };
    }
    const types = params.map((p, i) => (p.annot ? this.resolveType(p.annot, ctx) : want ? want.params[i] : null));
    if (types.some((t) => !t)) {
      this.error(ctx, n, `cannot use \`${decl.name}\` as a value without knowing its parameter types`, `annotate its parameters, or call it: \`${decl.name}(...)\``);
      return { k: 'error', t: ERR };
    }
    if (types.some((t) => isSoft(t))) return { k: 'error', t: ERR };
    const found = this.instanceFor(decl, null, types, ctx, n);
    if (found.pending) return { k: 'error', t: PENDING };
    if (found.error) return { k: 'error', t: ERR };
    const inst = found.inst;
    const ret = inst.ret || inst.retGuess || PENDING;
    if (isSoft(ret)) return { k: 'error', t: ret };
    if (ctx.real && !this.fnRefs.has(inst)) this.fnRefs.set(inst, { inst, cname: 'thunk_' + inst.cname });
    return { k: 'fn_ref', inst, cname: 'thunk_' + inst.cname, t: fnOf(types, ret) };
  }

  /** calling a function value */
  callValue(f, n, ctx) {
    const t = prune(f.t);
    if (n.args.some((a) => a.name)) {
      this.error(ctx, n, 'function values take arguments by position, not by name');
      return { k: 'error', t: ERR };
    }
    if (n.args.length !== t.params.length) {
      this.error(ctx, n, `this function takes ${t.params.length} argument${t.params.length === 1 ? '' : 's'}, but ${n.args.length} ${n.args.length === 1 ? 'was' : 'were'} given`);
      n.args.forEach((a) => this.expr(a.value, ctx));
      return { k: 'error', t: ERR };
    }
    const args = n.args.map((a, i) => this.coerce(this.expr(a.value, ctx, t.params[i]), t.params[i], ctx, a.value));
    return { k: 'call_fn', f, args, t: prune(t.ret), line: this.line(n) };
  }

  /** calling a function from a C library */
  cCall(ext, n, ctx) {
    if (n.args.some((a) => a.name)) {
      this.error(ctx, n, 'C functions take arguments by position');
      return { k: 'error', t: ERR };
    }
    if (n.args.length !== ext.params.length) {
      this.error(ctx, n, `\`${ext.name}\` takes ${ext.params.length} argument${ext.params.length === 1 ? '' : 's'}, but ${n.args.length} ${n.args.length === 1 ? 'was' : 'were'} given`);
      n.args.forEach((a) => this.expr(a.value, ctx));
      return { k: 'error', t: ERR };
    }
    const args = n.args.map((a, i) => this.coerce(this.expr(a.value, ctx, ext.params[i].t), ext.params[i].t, ctx, a.value));
    return { k: 'ccall', ext, args, t: ext.ret, line: this.line(n) };
  }

  // ---- match and patterns ----

  matchStmt(s, ctx, line) {
    const subject = this.expr(s.subject, ctx);
    const st = prune(subject.t);
    const temp = ctx.temp(subject.t);
    const ref = { k: 'local', name: temp.cname, t: subject.t };
    const branches = [];
    const results = [];
    let catchAll = false;
    for (const arm of s.arms) {
      if (catchAll) {
        this.warn(ctx, arm, 'unreachable match arm', 'an earlier arm already matches every value');
        break;
      }
      const scope = new Map();
      const saved = new Set(ctx.assigned);
      ctx.scopes.push(scope);
      const test = this.armTest(arm, ref, st, ctx, scope);
      ctx.scopes.pop();
      ctx.assigned = new Set(saved);
      for (const v of scope.values()) ctx.assigned.add(v);
      const r = this.nested(arm.body, ctx, scope);
      ctx.assigned = new Set(saved);
      branches.push({ c: test, body: r.ir });
      results.push(r);
      if (this.irrefutable(arm)) catchAll = true;
    }
    const exhaustive = catchAll || this.exhaustive(st, s.arms);
    if (!exhaustive && st.k === 'enum') this.missingArms(s, st, ctx, s.arms);
    this.merge(results, ctx, exhaustive || st.k === 'enum');
    return [
      { k: 'assign', target: ref, e: subject, line },
      { k: 'if', branches, else: null, line },
    ];
  }

  matchExpr(n, ctx, expected) {
    const subject = this.expr(n.subject, ctx);
    const st = prune(subject.t);
    const temp = ctx.temp(subject.t);
    const ref = { k: 'local', name: temp.cname, t: subject.t };
    const arms = [];
    let t = null;
    let conflict = false;
    for (const arm of n.arms) {
      const scope = new Map();
      ctx.scopes.push(scope);
      const test = this.armTest(arm, ref, st, ctx, scope);
      for (const v of scope.values()) ctx.assigned.add(v);
      const value = this.expr(arm.value, ctx, expected);
      ctx.scopes.pop();
      if (prune(value.t).k === 'nothing') this.error(ctx, arm.value, 'this arm has no value', 'every arm of a `match` used as a value must produce one');
      else if (!isSoft(value.t)) {
        const j = t ? join(t, value.t) : value.t;
        if (!j) {
          if (!conflict) this.error(ctx, arm.value, `match arms have different types: ${ty(t)} and ${ty(value.t)}`);
          conflict = true;
        } else t = j;
      }
      arms.push({ test, value, node: arm.value });
    }
    if (!this.exhaustive(st, n.arms)) {
      if (st.k === 'enum') this.missingArms(n, st, ctx, n.arms);
      else if (!isSoft(st)) this.error(ctx, n, 'non-exhaustive `match` expression', 'add a final `_ => ...` arm');
    }
    t = conflict || !t ? ERR : t;
    for (const a of arms) a.value = this.coerce(a.value, t, ctx, a.node);
    return { k: 'match_val', subject, temp: temp.cname, arms, t, line: this.line(n) };
  }

  irrefutable(arm) {
    const all = (p) => p.type === 'PWild' || p.type === 'PBind' || (p.type === 'PTuple' && p.items.every(all));
    return !arm.guard && arm.patterns.some(all);
  }

  exhaustive(st, arms) {
    if (arms.some((a) => this.irrefutable(a))) return true;
    if (st.k === 'enum') {
      const covered = new Set();
      for (const a of arms) {
        if (a.guard) continue;
        for (const p of a.patterns) if (p.type === 'PVariant' && p.args.every((x) => x.type === 'PBind' || x.type === 'PWild')) covered.add(p.name);
      }
      return st.info.variants.every((v) => covered.has(v.name));
    }
    if (st.k === 'bool') {
      const vals = new Set();
      for (const a of arms) if (!a.guard) for (const p of a.patterns) if (p.type === 'PLit' && p.value.type === 'Bool') vals.add(p.value.value);
      return vals.has(true) && vals.has(false);
    }
    return false;
  }

  missingArms(n, st, ctx, arms) {
    const covered = new Set();
    for (const a of arms) if (!a.guard) for (const p of a.patterns) if (p.type === 'PVariant' && p.args.every((x) => x.type === 'PBind' || x.type === 'PWild')) covered.add(p.name);
    const missing = st.info.variants.filter((v) => !covered.has(v.name)).map((v) => '`' + v.name + '`');
    this.error(ctx, { start: n.start, end: n.start + 5 }, `non-exhaustive \`match\`: ${missing.length ? missing.join(', ') + ' not covered' : 'some values are not covered'}`, 'add the missing arms, or a final `_ => ...` arm');
  }

  armTest(arm, ref, st, ctx, scope) {
    let test = null;
    for (const p of arm.patterns) {
      if (arm.patterns.length > 1 && this.binds(p)) this.error(ctx, p, 'alternative patterns (`|`) cannot bind names');
      const t = this.patternTest(p, ref, st, ctx, scope);
      test = test ? { k: 'logic', op: 'or', a: test, b: t, t: BOOL } : t;
    }
    if (arm.guard) {
      for (const v of scope.values()) ctx.assigned.add(v);
      const g = this.condition(arm.guard, ctx, null);
      test = { k: 'logic', op: 'and', a: test, b: g, t: BOOL };
    }
    return test;
  }

  binds(p) {
    if (p.type === 'PBind') return true;
    if (p.type === 'PVariant') return p.args.some((a) => this.binds(a));
    if (p.type === 'PTuple') return p.items.some((a) => this.binds(a));
    return false;
  }

  isTest(n, ctx, scope) {
    const subject = this.expr(n.expr, ctx);
    const temp = ctx.temp(subject.t);
    const ref = { k: 'local', name: temp.cname, t: subject.t };
    const test = this.patternTest(n.pattern, ref, prune(subject.t), ctx, scope);
    for (const v of scope.values()) ctx.assigned.add(v);
    return { k: 'with_temps', temps: [{ name: temp.cname, e: subject }], e: test, t: BOOL };
  }

  /** declare the names a pattern binds without testing anything (after an error) */
  bindQuietly(p, ctx, scope) {
    if (p.type === 'PBind' && !scope.has(p.name)) scope.set(p.name, ctx.newLocal(p.name, ERR, { isBinding: true, decl: p }));
    if (p.type === 'PVariant') p.args.forEach((a) => this.bindQuietly(a, ctx, scope));
    if (p.type === 'PTuple') p.items.forEach((a) => this.bindQuietly(a, ctx, scope));
  }

  /** a test that `subject` (a pure IR reference) matches `p`, binding names into `scope` */
  patternTest(p, subject, st, ctx, scope) {
    const yes = { k: 'bool', v: true, t: BOOL };
    const no = { k: 'bool', v: false, t: BOOL };
    if (p.type === 'PVariant' && isSoft(st)) {
      this.bindQuietly(p, ctx, scope);
      return yes;
    }
    switch (p.type) {
      case 'PWild':
        return yes;
      case 'PBind': {
        if (scope.has(p.name)) this.error(ctx, p, `\`${p.name}\` is bound twice in this pattern`);
        if (this.variants.has(p.name)) this.warn(ctx, p, `\`${p.name}\` binds a new name`, `variants start with a capital letter; this is not \`${p.name}\``);
        const v = ctx.newLocal(p.name, st, { isBinding: true, decl: p });
        scope.set(p.name, v);
        return { k: 'bind', v: v.cname, e: subject, t: BOOL };
      }
      case 'PTuple': {
        if (isSoft(st)) {
          this.bindQuietly(p, ctx, scope);
          return yes;
        }
        if (st.k !== 'tuple' || st.items.length !== p.items.length) {
          this.error(ctx, p, `a pattern of ${p.items.length} values, but the value is ${ty(st)}`);
          this.bindQuietly(p, ctx, scope);
          return no;
        }
        let test = yes;
        p.items.forEach((ip, i) => {
          const part = { k: 'tuple_get', e: subject, i, t: prune(st.items[i]) };
          const sub = this.patternTest(ip, part, prune(st.items[i]), ctx, scope);
          if (!(sub.k === 'bool' && sub.v === true)) test = test.k === 'bool' && test.v === true ? sub : { k: 'logic', op: 'and', a: test, b: sub, t: BOOL };
        });
        return test;
      }
      case 'PNone':
        if (st.k !== 'thing' && st.k !== 'opt' && st.k !== 'cptr' && !isSoft(st)) {
          this.error(ctx, p, `${ty(st)} can never be \`none\``);
          return no;
        }
        return { k: 'isnil', e: subject, negate: false, t: BOOL };
      case 'PLit': {
        const lit = this.expr(p.value, ctx, st);
        return this.equality('==', subject, lit, ctx, p);
      }
      case 'PRange': {
        if (!isNumeric(st) && !isSoft(st)) {
          this.error(ctx, p, `range patterns need a number, found ${ty(st)}`);
          return no;
        }
        return this.inRange(subject, { type: 'Range', from: p.from, to: p.to, inclusive: p.inclusive, step: null, start: p.start, end: p.end }, ctx);
      }
      case 'PVariant': {
        if (st.k !== 'enum') {
          this.error(ctx, p, `\`${p.name}\` is a variant pattern, but the value is ${ty(st)}`);
          this.bindQuietly(p, ctx, scope);
          return no;
        }
        if (p.enumName && p.enumName !== st.info.name) this.error(ctx, p, `\`${p.enumName}.${p.name}\` is not a variant of \`${st.info.name}\``);
        const v = st.info.variantMap.get(p.name);
        if (!v) {
          const guess = closest(p.name, st.info.variantMap.keys());
          this.error(ctx, p, `\`${st.info.name}\` has no variant \`${p.name}\``, guess ? `did you mean \`${guess}\`?` : `its variants are ${st.info.variants.map((x) => '`' + x.name + '`').join(', ')}`);
          this.bindQuietly(p, ctx, scope);
          return no;
        }
        {
          const at = p.enumName ? p.start + p.enumName.length + 1 : p.start;
          this.ref(p, v.node, { start: at, end: at + p.name.length });
          if (p.enumName) this.ref(this.binding(p, '$enum'), st.info.decl, { start: p.start, end: p.start + p.enumName.length });
        }
        if (p.args.length && p.args.length !== v.fields.length) {
          this.error(ctx, p, `\`${v.name}\` has ${v.fields.length} field${v.fields.length === 1 ? '' : 's'}, but the pattern has ${p.args.length}`);
          this.bindQuietly(p, ctx, scope);
          return no;
        }
        let test = { k: 'tag_is', e: subject, tag: v.tag, t: BOOL };
        p.args.forEach((ap, i) => {
          const f = v.fields[i];
          const payload = { k: 'payload', e: subject, variant: v, field: f, t: f.type };
          const sub = this.patternTest(ap, payload, prune(f.type), ctx, scope);
          if (!(sub.k === 'bool' && sub.v === true)) test = { k: 'logic', op: 'and', a: test, b: sub, t: BOOL };
        });
        return test;
      }
    }
    return yes;
  }

  // ---- expressions ----

  expr(node, ctx, expected) {
    const ir = this.exprInner(node, ctx, expected);
    if (!ir.t) throw new Error('internal: untyped IR for ' + node.type);
    if (!ctx.inferring && !isSoft(ir.t)) this.types.set(node, ir.t);
    return ir;
  }

  exprInner(n, ctx, expected) {
    const line = this.line(n);
    switch (n.type) {
      case 'Int': return { k: 'int', v: n.value, t: INT };
      case 'Float': return { k: 'float', v: n.value, t: FLOAT };
      case 'Bool': return { k: 'bool', v: n.value, t: BOOL };
      case 'None': return { k: 'nil', t: NIL };
      case 'Str': return this.text(n, ctx);
      case 'Name': return this.name(n, ctx, expected);
      case 'Self':
        if (!ctx.self) {
          this.error(ctx, n, '`self` is only available inside a method', 'methods take `self` as their first parameter');
          return { k: 'error', t: ERR };
        }
        for (let c = ctx; c.parent; c = c.parent) c.capturesSelf = true;
        return { k: 'me', t: ctx.self.type };
      case 'Tuple': {
        const exp = expected && prune(expected).k === 'tuple' && prune(expected).items.length === n.items.length ? prune(expected) : null;
        const items = n.items.map((x, i) => this.expr(x, ctx, exp ? exp.items[i] : undefined));
        for (let i = 0; i < items.length; i++) {
          const t = prune(items[i].t);
          if (isSoft(t)) return { k: 'error', t: ERR };
          if (t.k === 'nothing' || t.k === 'nil' || hasHole(t)) {
            if (!(exp && t.k === 'nil')) {
              this.error(ctx, n.items[i], t.k === 'nothing' ? 'this expression has no value' : 'cannot infer the type of this part of the tuple', t.k === 'nothing' ? null : 'annotate the variable that holds the tuple');
              return { k: 'error', t: ERR };
            }
          }
        }
        const types = items.map((x, i) => (exp ? prune(exp.items[i]) : prune(x.t)));
        return { k: 'tuple', items: items.map((x, i) => this.coerce(x, types[i], ctx, n.items[i])), t: tupleOf(types) };
      }
      case 'Set':
        return this.setLit(n, ctx, expected);
      case 'It': {
        const v = ctx.lookup('$it');
        if (!v) {
          this.error(ctx, n, 'a `.field` shorthand can only be passed to a collection function', 'like `items |> map(.price)`');
          return { k: 'error', t: ERR };
        }
        return { k: 'local', name: v.cname, t: v.type };
      }
      case 'Field': return this.field(n, ctx, line);
      case 'Unary': {
        const e = this.value(this.expr(n.expr, ctx), n.expr);
        const t = prune(e.t);
        if (n.op === 'not') {
          if (t.k !== 'bool' && !isSoft(t)) this.error(ctx, n.expr, `expected \`bool\`, found ${ty(t)}`);
          return { k: 'not', e, t: BOOL };
        }
        if (t.k === 'int' || t.k === 'float') {
          if (e.k === 'int' && e.v !== -9223372036854775808n) return { k: 'int', v: -e.v, t: INT };
          if (e.k === 'float') return { k: 'float', v: -e.v, t: FLOAT };
          return { k: 'neg', e, t, line };
        }
        if (!isSoft(t)) this.error(ctx, n, `cannot negate ${ty(t)}`);
        return { k: 'error', t: ERR };
      }
      case 'Binary': {
        if (n.op === '??') return this.coalesce(n, ctx, expected);
        if (n.op === 'and' || n.op === 'or') {
          const a = this.expr(n.left, ctx, BOOL);
          const b = this.expr(n.right, ctx, BOOL);
          for (const [side, sn] of [[a, n.left], [b, n.right]]) {
            const t = prune(side.t);
            if (t.k !== 'bool' && !isSoft(t)) this.error(ctx, sn, `expected \`bool\`, found ${ty(t)}`, `each side of \`${n.op}\` is a separate condition`);
          }
          return { k: 'logic', op: n.op, a, b, t: BOOL };
        }
        return this.arith(n.op, this.expr(n.left, ctx), this.expr(n.right, ctx), ctx, n, line);
      }
      case 'Compare': return this.compare(n, ctx);
      case 'Is': {
        if (this.binds(n.pattern) && !n.negate) this.warn(ctx, n.pattern, 'names bound here can only be used in the body of an `if`');
        const scope = new Map();
        ctx.scopes.push(scope);
        const test = this.isTest(n, ctx, scope);
        ctx.scopes.pop();
        return n.negate ? { k: 'not', e: test, t: BOOL } : test;
      }
      case 'Range':
        this.error(ctx, n, 'a range can only be used in `for`, `in`, slices, or collection functions', 'to make a list, write `(0..n) |> collect`');
        return { k: 'error', t: ERR };
      case 'Cast': return this.cast(n, ctx, line);
      case 'Call': return this.call(n, ctx, expected);
      case 'Pipe': return this.pipe(n, ctx, expected);
      case 'Index': return this.index(n, ctx, line);
      case 'List': return this.listLit(n, ctx, expected);
      case 'Map': return this.mapLit(n, ctx, expected);
      case 'Lambda':
        return this.lambdaValue(n, expected, ctx);
      case 'IfExpr': {
        const c = this.condition(n.cond, ctx, null);
        const a = this.expr(n.then, ctx, expected);
        const b = this.expr(n.else, ctx, expected);
        const t = join(a.t, b.t);
        if (!t) {
          this.error(ctx, n, `\`if\` branches have different types: ${ty(a.t)} and ${ty(b.t)}`);
          return { k: 'error', t: ERR };
        }
        if (prune(t).k === 'nothing') {
          this.error(ctx, n, 'this `if` has no value', 'use an `if` statement to run code conditionally');
          return { k: 'error', t: ERR };
        }
        return { k: 'cond', c, a: this.coerce(a, t, ctx, n.then), b: this.coerce(b, t, ctx, n.else), t };
      }
      case 'MatchExpr': return this.matchExpr(n, ctx, expected);
      default:
        this.error(ctx, n, `unsupported expression \`${n.type}\``);
        return { k: 'error', t: ERR };
    }
  }

  text(n, ctx) {
    if (n.parts.every((p) => p.lit !== undefined)) return { k: 'text', v: n.parts.map((p) => p.lit).join(''), t: TEXT };
    const parts = n.parts.map((part) => {
      if (part.lit !== undefined) return { lit: part.lit };
      const e = this.expr(part.expr, ctx);
      const t = prune(e.t);
      if (part.spec && /\.\d|[,%+eE]/.test(part.spec) && !isNumeric(t) && !isSoft(t)) this.error(ctx, part.expr, `format \`:${part.spec}\` needs a number, found ${ty(t)}`);
      return { e: this.showable(e, ctx, part.expr), spec: part.spec };
    });
    return { k: 'interp', parts, t: TEXT };
  }

  showable(e, ctx, node) {
    const t = prune(e.t);
    if (t.k === 'nothing') {
      this.error(ctx, node, 'this expression has no value');
      return { k: 'error', t: ERR };
    }
    if (t.k === 'nil') return { k: 'text', v: 'none', t: TEXT };
    return e;
  }

  asText(e, ctx, node) {
    e = this.showable(e, ctx, node);
    return prune(e.t).k === 'text' ? e : { k: 'show', e, t: TEXT };
  }

  /** records that `node` (written at `span`) names the declaration `decl`; editors use it to go to, find and rename names */
  ref(node, decl, span) {
    if (!node || !decl || this.refs.has(node)) return;
    this.refs.set(node, { decl, span: span || { start: node.start, end: node.end } });
  }

  /** the declaration of a name without a node of its own: loop variables, lambda parameters, `let (a, b)` */
  binding(owner, name, span) {
    let byName = this.bindingDecls.get(owner);
    if (!byName) this.bindingDecls.set(owner, (byName = new Map()));
    if (!byName.has(name)) byName.set(name, { type: 'Binding', name, nameSpan: span || null, owner });
    return byName.get(name);
  }

  globalDecl(g) {
    if (g.partOf) return this.binding(g.partOf, g.name, g.partOf.nameSpans ? g.partOf.nameSpans[g.partOf.names.indexOf(g.name)] : null);
    return g.stmt;
  }

  name(n, ctx, expected) {
    const v = ctx.lookup(n.name);
    if (v) {
      this.ref(n, v.decl);
      if (v.captured && v.changes) {
        this.error(ctx, n, `a lambda cannot use \`${n.name}\` because it is a \`var\` that can change`, `copy its current value first: \`let ${n.name}_now = ${n.name}\`, then use that`);
        return { k: 'error', t: ERR };
      }
      if (!ctx.assigned.has(v) && !v.isParam) this.error(ctx, n, `\`${n.name}\` is used before it has a value`, 'assign it on every path before this line');
      return { k: 'local', name: v.cname, t: v.type };
    }
    const g = this.globals.get(n.name);
    if (!g && ctx.kind !== 'main' && this.mainNames.has(n.name)) {
      this.unknownName(n, ctx);
      return { k: 'error', t: ERR };
    }
    if (g) {
      // the hidden tuple behind a top-level `let (a, b)` is not a name in the code
      if (!g.hiddenOf) this.ref(n, this.globalDecl(g));
      const t = this.globalType(g);
      if (ctx.kind === 'init') ctx.initOf.deps.add(g);
      else if (ctx.kind !== 'main') g.shared = true;
      if (ctx.kind === 'main' && ctx.ready && !ctx.ready.has(g)) this.error(ctx, n, `\`${n.name}\` is used before its declaration`, 'move the declaration above this line');
      return { k: 'global', name: g.cname, t };
    }
    const vs = this.variants.get(n.name);
    if (vs) {
      if (vs.length > 1) {
        this.error(ctx, n, `\`${n.name}\` is a variant of several enums`, `qualify it, like \`${vs[0].info.name}.${n.name}\``);
        return { k: 'error', t: ERR };
      }
      this.ref(n, vs[0].node);
      return this.construct(vs[0], [], ctx, n);
    }
    if (CONSTANTS[n.name] !== undefined) return { k: 'float', v: CONSTANTS[n.name], t: FLOAT, name: n.name };
    if (this.functions.has(n.name)) {
      this.ref(n, this.functions.get(n.name));
      return this.fnRef(this.functions.get(n.name), n, ctx, expected);
    }
    if (this.externs.has(n.name) || BUILTINS.has(n.name)) {
      this.error(ctx, n, `\`${n.name}\` is a function`, `call it: \`${n.name}(...)\``);
      return { k: 'error', t: ERR };
    }
    if (this.records.has(n.name) || this.enums.has(n.name)) {
      this.error(ctx, n, `\`${n.name}\` is a type, not a value`, this.records.has(n.name) ? `create one with \`${n.name}(...)\`` : null);
      return { k: 'error', t: ERR };
    }
    this.unknownName(n, ctx);
    return { k: 'error', t: ERR };
  }

  unknownName(n, ctx, assigning = false) {
    const name = n.name;
    if (name === '_') {
      this.error(ctx, n, 'a value is missing here', 'replace `_` with a value');
      return;
    }
    if (ctx.kind !== 'main' && this.mainNames.has(name)) {
      this.error(ctx, n, `\`${name}\` is local to the top-level code`, 'only `let`/`var` declared directly at the top level are visible in functions; pass it as a parameter instead');
      return;
    }
    if (assigning) {
      this.error(ctx, n, `unknown name \`${name}\``, `declare it first: \`var ${name} = ...\``);
      return;
    }
    if (HINTS[name]) {
      this.error(ctx, n, `unknown name \`${name}\``, HINTS[name]);
      return;
    }
    const candidates = new Set();
    for (const s of ctx.scopes) for (const k of s.keys()) if (!k.startsWith('$')) candidates.add(k);
    for (const k of this.globals.keys()) if (!k.startsWith('$')) candidates.add(k);
    for (const k of this.functions.keys()) candidates.add(k);
    const guess = closest(name, candidates);
    this.error(ctx, n, `unknown name \`${name}\``, guess ? `did you mean \`${guess}\`?` : null);
  }

  /** a type or enum named by a bare identifier (not hidden by a variable) */
  typeNamed(node, ctx) {
    if (node.type !== 'Name' || ctx.lookup(node.name) || this.globals.has(node.name)) return null;
    if (this.records.has(node.name)) return this.records.get(node.name);
    if (this.enums.has(node.name)) return this.enums.get(node.name);
    return null;
  }

  field(n, ctx, line) {
    const owner = this.typeNamed(n.obj, ctx);
    if (owner) {
      this.ref(n.obj, owner.decl);
      if (owner.kind === 'enum' && owner.variantMap.has(n.name)) {
        this.ref(n, owner.variantMap.get(n.name).node, n.nameSpan);
        return this.construct(owner.variantMap.get(n.name), [], ctx, n);
      }
      this.error(ctx, n, `\`${owner.name}.${n.name}\` is not a value`, owner.statics.has(n.name) ? `call it: \`${owner.name}.${n.name}(...)\`` : null);
      return { k: 'error', t: ERR };
    }
    const obj = this.value(this.expr(n.obj, ctx), n.obj);
    const t = prune(obj.t);
    if (isSoft(t)) return { k: 'error', t: t.k === 'pending' ? PENDING : ERR };
    if (n.name === 'len' && (t.k === 'list' || t.k === 'text' || t.k === 'map' || t.k === 'set')) return { k: 'bi', op: t.k === 'text' ? 'text.len' : t.k === 'list' ? 'list.len' : 'map.len', args: [obj], t: INT };
    if (n.name === 'is_empty' && (t.k === 'list' || t.k === 'text' || t.k === 'map' || t.k === 'set')) return { k: 'bi', op: t.k === 'text' ? 'text.is_empty' : t.k === 'list' ? 'list.is_empty' : 'map.is_empty', args: [obj], t: BOOL };
    if ((n.name === 'first' || n.name === 'last') && t.k === 'list') return { k: 'bi', op: 'list.' + n.name, args: [obj], t: prune(t.of), line };
    const f = this.fieldOf(n, ctx, obj);
    if (!f) return { k: 'error', t: ERR };
    return { k: 'field', obj: f.obj, field: f.field, t: f.field.type, line };
  }

  fieldOf(n, ctx, objIR) {
    const obj = objIR || this.expr(n.obj, ctx);
    const t = prune(obj.t);
    if (isSoft(t)) return null;
    if (t.k !== 'thing') {
      let help = null;
      if (t.k === 'enum') help = "read an enum's data with `match` or `if x is Variant(a)`";
      else if (t.k === 'list' && LIST_METHODS.includes(n.name)) help = `call it: \`.${n.name}(...)\``;
      else if (t.k === 'text' && STR_METHODS.includes(n.name)) help = `call it: \`.${n.name}()\``;
      else if (['length', 'size', 'count'].includes(n.name)) help = 'use `.len`';
      else {
        // a misspelt property or method: `xs.lenght` -> `.len`
        const own = { list: [...LIST_METHODS, 'first', 'last'], text: STR_METHODS, map: MAP_METHODS, set: ['add', 'remove', 'has', 'union', 'intersect', 'minus', 'to_list', 'copy', 'clear'] }[t.k];
        const names = own ? [...own, 'len', 'is_empty'] : [];
        // close in spelling, or starting with a member's name (`lenght` starts with `len`)
        const guess = own ? closest(n.name, names) || names.find((c) => c.length >= 3 && n.name.toLowerCase().startsWith(c)) : null;
        if (guess) help = ['len', 'is_empty', 'first', 'last'].includes(guess) ? `did you mean \`.${guess}\`?` : `did you mean \`.${guess}()\`?`;
      }
      this.error(ctx, n, `${ty(t)} has no field \`${n.name}\``, help);
      return null;
    }
    this.resolveRecord(t.info);
    const field = t.info.fieldMap.get(n.name);
    if (field) this.ref(n, field.node, n.nameSpan);
    if (!field) {
      if (t.info.methods.has(n.name)) this.error(ctx, n, `\`${n.name}\` is a method`, `call it: \`.${n.name}()\``);
      else {
        const guess = closest(n.name, t.info.fieldMap.keys());
        this.error(ctx, n, `\`${t.info.name}\` has no field \`${n.name}\``, guess ? `did you mean \`${guess}\`?` : `its fields are ${[...t.info.fieldMap.keys()].map((k) => '`' + k + '`').join(', ') || 'none'}`);
      }
      return null;
    }
    return { obj, field };
  }

  arith(op, a, b, ctx, n, line) {
    a = this.value(a, n);
    b = this.value(b, n);
    const ta = prune(a.t);
    const tb = prune(b.t);
    if (isSoft(ta) || isSoft(tb)) return { k: 'error', t: ta.k === 'pending' || tb.k === 'pending' ? PENDING : ERR };
    if (isNumeric(ta) && isNumeric(tb)) {
      if (op === '/') return { k: 'arith', op, a: this.toFloat(a), b: this.toFloat(b), t: FLOAT, line };
      const cop = op === '**' ? '^' : op;
      if (ta.k === 'int' && tb.k === 'int') {
        const folded = foldInt(cop, a, b);
        if (folded) return folded;
        return { k: 'arith', op: cop, a, b, t: INT, line };
      }
      return { k: 'arith', op: cop, a: this.toFloat(a), b: this.toFloat(b), t: FLOAT, line };
    }
    if (op === '+' && ta.k === 'text' && tb.k === 'text') return { k: 'concat', a, b, t: TEXT };
    if (op === '*' && ta.k === 'text' && tb.k === 'int') return { k: 'bi', op: 'text.repeat', args: [a, b], t: TEXT, line };
    if (op === '+' && ta.k === 'list' && tb.k === 'list') {
      const j = join(ta, tb);
      if (j) return { k: 'bi', op: 'list.concat', args: [this.coerce(a, j, ctx, n), this.coerce(b, j, ctx, n)], t: j, line };
    }
    if (op === '*' && ta.k === 'list' && tb.k === 'int') return { k: 'bi', op: 'list.repeat', args: [a, b], t: ta, line };
    let help = null;
    if (op === '+' && (ta.k === 'text' || tb.k === 'text')) help = 'interpolate instead: `"total: {x}"`, or convert with `as str`';
    else if ((ta.k === 'text' && isNumeric(tb)) || (tb.k === 'text' && isNumeric(ta))) help = 'convert the string first, like `s as int`';
    this.error(ctx, n, `cannot apply \`${op}\` to ${ty(ta)} and ${ty(tb)}`, help);
    return { k: 'error', t: ERR };
  }

  /** the value inside an optional, checked when the program runs; plain values pass through */
  value(e, node) {
    const t = prune(e.t);
    if (t.k === 'opt') return { k: 'unwrap_opt', e, t: prune(t.of), line: this.line(node) };
    return e;
  }

  toFloat(e) {
    if (prune(e.t).k !== 'int') return e;
    if (e.k === 'int') return { k: 'float', v: Number(e.v), t: FLOAT };
    return { k: 'tofloat', e, t: FLOAT };
  }

  coerce(e, want, ctx, node, help) {
    const w = prune(want);
    const t = prune(e.t);
    if (isSoft(w) || isSoft(t)) return e;
    if (t.k === 'int' && w.k === 'float') return this.toFloat(e);
    if (w.k === 'opt') {
      if (t.k === 'nil') return { k: 'nil', t: w };
      if (t.k === 'opt') {
        if (unify(t.of, w.of)) return e;
        this.error(ctx, node, `mismatched types: expected ${ty(w)}, found ${ty(t)}`);
        return { k: 'error', t: ERR };
      }
      const inner = this.coerce(e, w.of, ctx, node, help);
      if (isSoft(inner.t)) return inner;
      return { k: 'some', e: inner, t: w };
    }
    if (t.k === 'opt') return this.coerce(this.value(e, node), w, ctx, node, help);
    if (t.k === 'nil' && w.k === 'cptr') return { k: 'nil', t: CPTR };
    if (t.k === 'nil' && w.k === 'thing') {
      if (!w.nullable) {
        this.error(ctx, node, `\`none\` is not allowed here: ${ty(w)} always has a value`, `make the type optional: \`${show(w)}?\``);
        return { k: 'error', t: ERR };
      }
      return { k: 'nil', t: w };
    }
    if (t.k === 'thing' && w.k === 'thing' && t.info === w.info) {
      if (t.nullable && !w.nullable) return { k: 'unwrap', e, t: w, line: this.line(node) };
      return e;
    }
    if (unify(t, w)) {
      if (e.k === 'list' || e.k === 'map') e.t = w;
      return e;
    }
    if (t.k === 'list' && w.k === 'list' && e.k === 'list') return { k: 'list', items: e.items.map((x) => this.coerce(x, w.of, ctx, node)), t: w };
    if (!help) {
      if (t.k === 'float' && w.k === 'int') help = 'convert with `as int` (truncates) or `round(...)`';
      else if (w.k === 'text' && (isNumeric(t) || t.k === 'bool')) help = 'convert with `as str`, or interpolate: `"{x}"`';
      else if (isNumeric(w) && t.k === 'text') help = `convert with \`as ${show(w)}\``;
      else if (t.k === 'nil') help = 'only `type` values can be `none`';
    }
    this.error(ctx, node, `mismatched types: expected ${ty(w)}, found ${ty(t)}`, help);
    return { k: 'error', t: ERR };
  }

  intIndex(idx, ctx, node) {
    const t = prune(idx.t);
    if (t.k === 'int' || isSoft(t)) return idx;
    this.error(ctx, node, `expected \`int\` index, found ${ty(t)}`, t.k === 'float' ? 'convert with `as int`, or use `//` for whole-number division' : null);
    return { k: 'int', v: 0n, t: INT };
  }

  range(n, ctx, loop) {
    if (!n.from || (!n.to && loop)) {
      this.error(ctx, n, 'an open-ended range can only be used to slice', 'give it both ends, like `0..10`');
      return { from: { k: 'int', v: 0n, t: INT }, to: { k: 'int', v: 0n, t: INT }, kind: 'until', step: null, t: INT, line: this.line(n) };
    }
    let from = this.expr(n.from, ctx);
    let to = n.to ? this.expr(n.to, ctx) : { k: 'int', v: 0n, t: INT };
    let step = n.step ? this.expr(n.step, ctx) : null;
    for (const [e, sn] of [[from, n.from], [to, n.to], [step, n.step]]) {
      if (e && sn && !isNumeric(e.t) && !isSoft(e.t)) this.error(ctx, sn, `range bounds must be numbers, found ${ty(e.t)}`);
    }
    const isFloat = [from, to, step].some((e) => e && prune(e.t).k === 'float');
    const t = isFloat ? FLOAT : INT;
    if (isFloat) {
      from = this.toFloat(from);
      to = this.toFloat(to);
      if (step) step = this.toFloat(step);
    }
    if (step && (step.k === 'int' || step.k === 'float') && Number(step.v) === 0) this.error(ctx, n.step, 'a range step cannot be zero');
    if (!step && isFloat && loop) this.error(ctx, n, 'a float range needs a step', `like \`${printExpr(n)} by 0.1\``);
    return { from, to, kind: n.inclusive ? 'to' : 'until', step, t, line: this.line(n) };
  }

  inRange(item, rangeNode, ctx) {
    const range = this.range(rangeNode, ctx, false);
    let x = item;
    if (!isNumeric(x.t) && !isSoft(x.t)) {
      this.error(ctx, rangeNode, `only numbers can be in a range, found ${ty(x.t)}`);
      return { k: 'bool', v: false, t: BOOL };
    }
    if (range.t.k === 'float' || prune(x.t).k === 'float') {
      x = this.toFloat(x);
      range.from = this.toFloat(range.from);
      range.to = this.toFloat(range.to);
      if (range.step) range.step = this.toFloat(range.step);
      range.t = FLOAT;
    }
    return { k: 'in_range', x, range, t: BOOL };
  }

  equality(op, a, b, ctx, n) {
    const ta = prune(a.t);
    const tb = prune(b.t);
    const negate = op === '!=';
    if (isSoft(ta) || isSoft(tb)) return { k: 'error', t: ERR };
    if (ta.k === 'nil' || tb.k === 'nil') {
      const other = ta.k === 'nil' ? b : a;
      const ot = prune(other.t);
      if (ot.k !== 'thing' && ot.k !== 'nil' && ot.k !== 'opt' && ot.k !== 'cptr') {
        this.error(ctx, n, `${ty(ot)} can never be \`none\``);
        return { k: 'bool', v: negate, t: BOOL };
      }
      return { k: 'isnil', e: other, negate, t: BOOL };
    }
    if (ta.k === 'opt' || tb.k === 'opt') {
      // compare as optionals: none equals none, a value equals the same value
      const t = join(ta, tb);
      if (!t || prune(t).k !== 'opt') {
        this.error(ctx, n, `cannot compare ${ty(ta)} with ${ty(tb)}`);
        return { k: 'bool', v: negate, t: BOOL };
      }
      return { k: 'cmp', op: negate ? '!=' : '==', a: this.coerce(a, t, ctx, n), b: this.coerce(b, t, ctx, n), t: BOOL };
    }
    if (isNumeric(ta) && isNumeric(tb)) {
      if (ta.k !== tb.k) {
        a = this.toFloat(a);
        b = this.toFloat(b);
      }
      return { k: 'cmp', op: negate ? '!=' : '==', a, b, t: BOOL };
    }
    if (ta.k === 'fn' || tb.k === 'fn') {
      this.error(ctx, n, 'functions cannot be compared');
      return { k: 'bool', v: negate, t: BOOL };
    }
    if (!unify(ta, tb) && !join(ta, tb)) {
      this.error(ctx, n, `cannot compare ${ty(ta)} with ${ty(tb)}`, (ta.k === 'text' && isNumeric(tb)) || (tb.k === 'text' && isNumeric(ta)) ? 'convert one side, like `s as int`' : null);
      return { k: 'bool', v: negate, t: BOOL };
    }
    return { k: 'cmp', op: negate ? '!=' : '==', a, b, t: BOOL };
  }

  compare(n, ctx) {
    const items = n.items.map((it) => (it.type === 'Range' ? null : this.expr(it, ctx)));
    const temps = [];
    if (n.ops.length > 1) {
      for (let i = 1; i < items.length - 1; i++) {
        if (items[i] && !['local', 'global', 'int', 'float', 'text', 'bool'].includes(items[i].k)) {
          const tmp = ctx.temp(items[i].t);
          temps.push({ name: tmp.cname, e: items[i] });
          items[i] = { k: 'local', name: tmp.cname, t: items[i].t };
        }
      }
    }
    const tests = [];
    for (let i = 0; i < n.ops.length; i++) {
      const op = n.ops[i];
      let a = items[i];
      let b = items[i + 1];
      if (op === 'in' || op === 'not in') {
        if (!a) {
          this.error(ctx, n, 'a range can only appear on the right of `in`');
          return { k: 'error', t: ERR };
        }
        const test = n.items[i + 1].type === 'Range' ? this.inRange(a, n.items[i + 1], ctx) : this.membership(a, b, ctx, n, n.items[i]);
        tests.push(op === 'not in' ? { k: 'not', e: test, t: BOOL } : test);
        continue;
      }
      if (!a || !b) {
        this.error(ctx, n, 'a range can only appear on the right of `in`');
        return { k: 'error', t: ERR };
      }
      if (op === '==' || op === '!=') {
        tests.push(this.equality(op, a, b, ctx, n));
        continue;
      }
      a = this.value(a, n);
      b = this.value(b, n);
      const ta = prune(a.t);
      const tb = prune(b.t);
      if (isSoft(ta) || isSoft(tb)) {
        tests.push({ k: 'error', t: ERR });
        continue;
      }
      if (isNumeric(ta) && isNumeric(tb)) {
        if (ta.k !== tb.k) {
          a = this.toFloat(a);
          b = this.toFloat(b);
        }
        tests.push({ k: 'cmp', op, a, b, t: BOOL });
        continue;
      }
      if (same(ta, tb) && ordered(ta)) {
        tests.push({ k: 'cmp', op, a, b, t: BOOL });
        continue;
      }
      this.error(ctx, n, `cannot compare ${ty(ta)} and ${ty(tb)} with \`${op}\``, (ta.k === 'text' && isNumeric(tb)) || (tb.k === 'text' && isNumeric(ta)) ? 'convert the string with `as int` or `as float`' : null);
      tests.push({ k: 'error', t: ERR });
    }
    let result = tests[0];
    for (let i = 1; i < tests.length; i++) result = { k: 'logic', op: 'and', a: result, b: tests[i], t: BOOL };
    return temps.length ? { k: 'with_temps', temps, e: result, t: BOOL } : result;
  }

  membership(a, b, ctx, n, leftNode) {
    b = this.value(b, n);
    const ta = prune(a.t);
    const tb = prune(b.t);
    if (isSoft(ta) || isSoft(tb)) return { k: 'error', t: ERR };
    if (tb.k === 'list') {
      if (!unify(tb.of, ta)) {
        if (isNumeric(ta) && prune(tb.of).k === 'float') a = this.toFloat(a);
        else {
          this.error(ctx, n, `expected ${ty(tb.of)} to search ${ty(tb)}, found ${ty(ta)}`);
          return { k: 'bool', v: false, t: BOOL };
        }
      }
      return { k: 'bi', op: 'list.contains', args: [b, a], t: BOOL };
    }
    if (tb.k === 'map') return { k: 'bi', op: 'map.contains', args: [b, this.coerce(a, tb.key, ctx, leftNode)], t: BOOL };
    if (tb.k === 'set') return { k: 'bi', op: 'map.contains', args: [b, this.coerce(a, tb.of, ctx, leftNode)], t: BOOL };
    if (tb.k === 'text') {
      if (ta.k !== 'text') {
        this.error(ctx, leftNode, `expected \`str\` to search a string, found ${ty(ta)}`);
        return { k: 'bool', v: false, t: BOOL };
      }
      return { k: 'bi', op: 'text.contains', args: [b, a], t: BOOL };
    }
    this.error(ctx, n, `\`in\` needs a list, map, set, string or range on the right, found ${ty(tb)}`);
    return { k: 'bool', v: false, t: BOOL };
  }

  index(n, ctx, line) {
    const obj = this.value(this.expr(n.obj, ctx), n.obj);
    const t = prune(obj.t);
    if (isSoft(t)) return { k: 'error', t: t.k === 'pending' ? PENDING : ERR };
    if (t.k === 'tuple') {
      const i = n.index.type === 'Int' ? Number(n.index.value) : n.index.type === 'Unary' && n.index.op === '-' && n.index.expr.type === 'Int' ? -Number(n.index.expr.value) : null;
      if (i === null) {
        this.error(ctx, n.index, 'a tuple is indexed by a number written in the code, like `pair[0]`');
        return { k: 'error', t: ERR };
      }
      const at = i < 0 ? t.items.length + i : i;
      if (at < 0 || at >= t.items.length) {
        this.error(ctx, n.index, `index ${i} is out of bounds for a tuple of ${t.items.length}`);
        return { k: 'error', t: ERR };
      }
      return { k: 'tuple_get', e: obj, i: at, t: prune(t.items[at]) };
    }
    if (n.index.type === 'Range') {
      if (t.k !== 'list' && t.k !== 'text') {
        this.error(ctx, n.obj, `cannot slice ${ty(t)}`);
        return { k: 'error', t: ERR };
      }
      const r = n.index;
      const from = r.from ? this.intIndex(this.expr(r.from, ctx), ctx, r.from) : { k: 'int', v: 0n, t: INT };
      const to = r.to ? this.intIndex(this.expr(r.to, ctx), ctx, r.to) : { k: 'int', v: 9223372036854775807n, t: INT };
      const step = r.step ? this.intIndex(this.expr(r.step, ctx), ctx, r.step) : null;
      if (step && step.k === 'int' && step.v <= 0n) this.error(ctx, r.step, 'a slice step must be positive');
      return { k: 'slice', obj, range: { from, to, kind: r.inclusive && r.to ? 'to' : 'until', step }, t, line };
    }
    if (t.k === 'list') {
      if (hasHole(t.of)) this.error(ctx, n.obj, 'cannot infer the element type of this list', 'annotate it, like `var items: [int] = []`');
      return { k: 'index', obj, idx: this.intIndex(this.expr(n.index, ctx), ctx, n.index), t: t.of, line };
    }
    if (t.k === 'text') return { k: 'char_at', obj, idx: this.intIndex(this.expr(n.index, ctx), ctx, n.index), t: TEXT, line };
    if (t.k === 'map') return { k: 'get_key', obj, key: this.coerce(this.expr(n.index, ctx, t.key), t.key, ctx, n.index), t: t.val, line };
    this.error(ctx, n.obj, `cannot index into ${ty(t)}`);
    return { k: 'error', t: ERR };
  }

  listLit(n, ctx, expected) {
    const want = expected && prune(expected).k === 'opt' ? prune(prune(expected).of) : expected && prune(expected);
    const exp = want && want.k === 'list' ? want : null;
    if (!n.items.length) return { k: 'list', items: [], t: exp || listOf(hole()) };
    const items = n.items.map((x) => this.expr(x, ctx, exp ? exp.of : undefined));
    let elem = null;
    for (let i = 0; i < items.length; i++) {
      const t = items[i].t;
      if (prune(t).k === 'nothing') {
        this.error(ctx, n.items[i], 'this expression has no value');
        return { k: 'error', t: ERR };
      }
      if (isSoft(t)) continue;
      if (!elem) {
        elem = t;
        continue;
      }
      const j = join(elem, t);
      if (!j) {
        this.error(ctx, n.items[i], `list elements must share a type: found ${ty(t)} after ${ty(elem)}`);
        return { k: 'error', t: ERR };
      }
      elem = j;
    }
    if (!elem) return { k: 'error', t: ERR };
    if (exp && prune(exp.of).k !== 'hole' && join(elem, exp.of)) elem = prune(exp.of);
    if (prune(elem).k === 'nil') {
      this.error(ctx, n, 'cannot infer the element type of a list of `none`', 'annotate it, like `var items: [Item?] = [none]`');
      return { k: 'error', t: ERR };
    }
    return { k: 'list', items: items.map((x, i) => this.coerce(x, elem, ctx, n.items[i])), t: listOf(elem) };
  }

  mapLit(n, ctx, expected) {
    const want = expected && prune(expected).k === 'opt' ? prune(prune(expected).of) : expected && prune(expected);
    if (!n.entries.length && want && want.k === 'set') return { k: 'set', items: [], t: want };
    const exp = want && want.k === 'map' ? want : null;
    if (!n.entries.length) return { k: 'map', keys: [], vals: [], t: exp || mapOf(hole(), hole()) };
    const keys = n.entries.map((e) => this.expr(e.key, ctx, exp ? exp.key : undefined));
    const vals = n.entries.map((e) => this.expr(e.value, ctx, exp ? exp.val : undefined));
    let kt = null;
    let vt = null;
    for (let i = 0; i < keys.length; i++) {
      const jk = kt ? join(kt, keys[i].t) : keys[i].t;
      if (!jk) {
        this.error(ctx, n.entries[i].key, `map keys must share a type: found ${ty(keys[i].t)} after ${ty(kt)}`);
        return { k: 'error', t: ERR };
      }
      kt = jk;
      const jv = vt ? join(vt, vals[i].t) : vals[i].t;
      if (!jv) {
        this.error(ctx, n.entries[i].value, `map values must share a type: found ${ty(vals[i].t)} after ${ty(vt)}`);
        return { k: 'error', t: ERR };
      }
      vt = jv;
    }
    if (!hashable(kt) && !isSoft(kt)) {
      this.error(ctx, n.entries[0].key, `map keys must be \`int\`, \`float\`, \`str\` or \`bool\`, found ${ty(kt)}`);
      return { k: 'error', t: ERR };
    }
    if (isSoft(kt) || isSoft(vt)) return { k: 'error', t: ERR };
    if (exp && prune(exp.val).k !== 'hole' && join(vt, exp.val)) vt = prune(exp.val);
    return {
      k: 'map',
      keys: keys.map((e, i) => this.coerce(e, kt, ctx, n.entries[i].key)),
      vals: vals.map((e, i) => this.coerce(e, vt, ctx, n.entries[i].value)),
      t: mapOf(kt, vt),
    };
  }

  cast(n, ctx, line) {
    const e = this.value(this.expr(n.expr, ctx), n.expr);
    const from = prune(e.t);
    const t = prune(this.resolveType(n.to, ctx));
    if (isSoft(from) || isSoft(t)) return { k: 'error', t: isSoft(t) ? ERR : t };
    if (same(from, t) && !(from.k === 'thing' && from.nullable && !t.nullable)) {
      if (from.k !== 'thing') this.warn(ctx, n, `the value is already ${ty(t)}`);
      return e;
    }
    if (from.k === 'thing' && t.k === 'thing' && from.info === t.info) return this.coerce(e, t, ctx, n);
    if (t.k === 'text') return { k: 'show', e: this.showable(e, ctx, n.expr), t: TEXT };
    if (t.k === 'float') {
      if (from.k === 'int') return this.toFloat(e);
      if (from.k === 'text') return { k: 'bi', op: 'float.text', args: [e], t: FLOAT, line };
    }
    if (t.k === 'int') {
      if (from.k === 'float') return { k: 'bi', op: 'int.float', args: [e], t: INT, line };
      if (from.k === 'text') return { k: 'bi', op: 'int.text', args: [e], t: INT, line };
      if (from.k === 'bool') return { k: 'bi', op: 'int.bool', args: [e], t: INT };
    }
    if (t.k === 'bool') {
      if (from.k === 'text') return { k: 'bi', op: 'bool.text', args: [e], t: BOOL, line };
      if (from.k === 'int') return { k: 'cmp', op: '!=', a: e, b: { k: 'int', v: 0n, t: INT }, t: BOOL };
    }
    this.error(ctx, n, `cannot convert ${ty(from)} to ${ty(t)}`);
    return { k: 'error', t: ERR };
  }

  // ---- calls ----

  pipe(n, ctx, expected) {
    const right = n.right;
    const left = n.left;
    if (right.type === 'Call') {
      return this.call({ type: 'Call', callee: right.callee, args: [{ name: null, value: left }, ...right.args], start: n.start, end: n.end, piped: true }, ctx, expected);
    }
    if (right.type === 'Name' || (right.type === 'Field' && right.obj.type !== 'It')) {
      return this.call({ type: 'Call', callee: right, args: [{ name: null, value: left }], start: n.start, end: n.end, piped: true }, ctx, expected);
    }
    if (right.type === 'Lambda') {
      const value = this.expr(left, ctx);
      if (isSoft(value.t)) return { k: 'error', t: ERR };
      const lam = this.lambda(right, [value.t], ctx, n);
      if (!lam) return { k: 'error', t: ERR };
      return { k: 'let_in', v: lam.params[0], value, body: lam.body, t: lam.body.t };
    }
    this.error(ctx, right, 'the right side of `|>` must be a function, a call, or a lambda', 'like `items |> sum`, `items |> take(3)`, or `x |> .name`');
    return { k: 'error', t: ERR };
  }

  /** check a lambda (or a function name used as one) whose parameters have the given types */
  lambda(node, types, ctx) {
    let params;
    let body;
    if (node.type === 'Lambda') {
      params = node.shorthand ? ['$it'] : node.params;
      body = node.body;
    } else if (node.type === 'Name' && !ctx.lookup(node.name) && (this.functions.has(node.name) || BUILTINS.has(node.name))) {
      params = types.map((_, i) => `$arg${i}`);
      body = { type: 'Call', callee: node, args: params.map((p) => ({ name: null, value: { type: 'Name', name: p, start: node.start, end: node.end } })), start: node.start, end: node.end };
    } else {
      // a function value: called once per element
      params = types.map((_, i) => `$arg${i}`);
      body = { type: 'Call', callee: node, args: params.map((p) => ({ name: null, value: { type: 'Name', name: p, start: node.start, end: node.end } })), start: node.start, end: node.end };
    }
    if (params.length !== types.length) {
      this.error(ctx, node, `this lambda takes ${params.length} parameter${params.length === 1 ? '' : 's'}, but ${types.length} ${types.length === 1 ? 'is' : 'are'} passed`, types.length === 2 ? 'like `(total, x) => total + x`' : null);
      return null;
    }
    const scope = new Map();
    const vars = params.map((p, i) => {
      if (!p.startsWith('$') && ctx.lookup(p)) this.error(ctx, node, `lambda parameter \`${p}\` hides another variable`, 'pick another name');
      const decl = !p.startsWith('$') && node.type === 'Lambda' ? this.binding(node, p, node.paramSpans ? node.paramSpans[i] : null) : null;
      const v = ctx.newLocal(p.startsWith('$') ? 'it' : p, types[i], { isParam: true, decl });
      scope.set(p, v);
      ctx.assigned.add(v);
      return v;
    });
    ctx.scopes.push(scope);
    const e = this.expr(body, ctx);
    ctx.scopes.pop();
    return { params: vars.map((v) => v.cname), body: e };
  }

  call(n, ctx, expected) {
    const callee = n.callee;
    const skipArgs = () => n.args.forEach((a) => a.value.type !== 'Lambda' && this.expr(a.value, ctx));
    if (callee.type === 'Name') {
      const name = callee.name;
      if (ctx.lookup(name) || this.globals.has(name)) {
        const f = this.value(this.expr(callee, ctx), callee);
        const ft = prune(f.t);
        if (ft.k === 'fn') return this.callValue(f, n, ctx);
        if (!isSoft(ft)) this.error(ctx, callee, `\`${name}\` is a variable of type ${ty(ft)}, not a function`);
        skipArgs();
        return { k: 'error', t: isSoft(ft) ? ft : ERR };
      }
      if (this.functions.has(name)) {
        this.ref(callee, this.functions.get(name));
        return this.userCall(this.functions.get(name), null, null, n, ctx);
      }
      if (this.externs.has(name)) {
        this.ref(callee, this.externs.get(name).decl);
        return this.cCall(this.externs.get(name), n, ctx);
      }
      if (this.records.has(name)) {
        this.ref(callee, this.records.get(name).decl);
        return this.construct(this.records.get(name), n.args, ctx, n);
      }
      const vs = this.variants.get(name);
      if (vs) {
        if (vs.length > 1) {
          this.error(ctx, callee, `\`${name}\` is a variant of several enums`, `qualify it, like \`${vs[0].info.name}.${name}(...)\``);
          return { k: 'error', t: ERR };
        }
        this.ref(callee, vs[0].node);
        return this.construct(vs[0], n.args, ctx, n);
      }
      if (BUILTINS.has(name)) return this.builtin(name, n, ctx, expected);
      skipArgs();
      if (HINTS[name]) {
        this.error(ctx, callee, `unknown function \`${name}\``, HINTS[name]);
        return { k: 'error', t: ERR };
      }
      if (this.enums.has(name)) {
        this.error(ctx, callee, `\`${name}\` is an enum; create a value with one of its variants`, `like \`${this.enums.get(name).variants[0]?.name || 'Variant'}\``);
        return { k: 'error', t: ERR };
      }
      const guess = closest(name, [...this.functions.keys(), ...BUILTINS, ...this.records.keys()]);
      this.error(ctx, callee, `unknown function \`${name}\``, guess ? `did you mean \`${guess}\`?` : null);
      return { k: 'error', t: ERR };
    }
    if (callee.type === 'Field') {
      const owner = this.typeNamed(callee.obj, ctx);
      if (owner) {
        this.ref(callee.obj, owner.decl);
        if (owner.kind === 'enum' && owner.variantMap.has(callee.name)) {
          this.ref(callee, owner.variantMap.get(callee.name).node, callee.nameSpan);
          return this.construct(owner.variantMap.get(callee.name), n.args, ctx, n);
        }
        const decl = owner.statics.get(callee.name);
        if (decl) {
          this.ref(callee, decl, callee.nameSpan);
          return this.userCall(decl, owner, null, n, ctx);
        }
        skipArgs();
        if (owner.methods.has(callee.name)) this.error(ctx, callee, `\`${callee.name}\` is a method; call it on a value`, `like \`value.${callee.name}()\``);
        else this.error(ctx, callee, `\`${owner.name}\` has no function \`${callee.name}\``);
        return { k: 'error', t: ERR };
      }
      if (callee.obj.type === 'Name' && ['math', 'os', 'sys', 'random', 'time', 'string'].includes(callee.obj.name) && !ctx.lookup(callee.obj.name) && !this.globals.has(callee.obj.name)) {
        skipArgs();
        this.error(ctx, callee.obj, `there is no \`${callee.obj.name}\` module`, `built-in functions are global: \`${callee.name}(...)\``);
        return { k: 'error', t: ERR };
      }
      const obj = this.value(this.expr(callee.obj, ctx), callee.obj);
      const t = prune(obj.t);
      if (isSoft(t)) {
        skipArgs();
        return { k: 'error', t: t.k === 'pending' ? PENDING : ERR };
      }
      if (t.k === 'thing' || t.k === 'enum') {
        const info = t.info;
        const decl = info.methods.get(callee.name);
        const fnField = t.k === 'thing' && !decl && info.fieldMap && info.fieldMap.get(callee.name);
        if (fnField && prune(fnField.type).k === 'fn') {
          // a record field that holds a function
          this.ref(callee, fnField.node, callee.nameSpan);
          return this.callValue({ k: 'field', obj, field: fnField, t: fnField.type, line: this.line(callee) }, n, ctx);
        }
        if (!decl) {
          skipArgs();
          if (t.k === 'thing' && info.fieldMap && info.fieldMap.has(callee.name)) this.error(ctx, callee, `\`${callee.name}\` is a field, not a method`, `read it without parentheses: \`.${callee.name}\``);
          else if (info.statics.has(callee.name)) this.error(ctx, callee, `\`${callee.name}\` does not take \`self\``, `call it on the type: \`${info.name}.${callee.name}(...)\``);
          else {
            const guess = closest(callee.name, info.methods.keys());
            this.error(ctx, callee, `\`${info.name}\` has no method \`${callee.name}\``, guess ? `did you mean \`${guess}\`?` : null);
          }
          return { k: 'error', t: ERR };
        }
        this.ref(callee, decl, callee.nameSpan);
        return this.userCall(decl, info, obj, n, ctx);
      }
      return this.builtinMethod(obj, t, callee, n, ctx);
    }
    const f = this.value(this.expr(callee, ctx), callee);
    if (prune(f.t).k === 'fn') return this.callValue(f, n, ctx);
    skipArgs();
    if (!isSoft(f.t)) this.error(ctx, callee, `this expression is not callable: it is ${ty(f.t)}`);
    return { k: 'error', t: ERR };
  }

  bind(params, args, ctx, what) {
    const bound = new Array(params.length).fill(null);
    let named = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a.name) {
        named = true;
        const at = params.findIndex((p) => p.name === a.name);
        if (at < 0) {
          const guess = closest(a.name, params.map((p) => p.name));
          this.error(ctx, a.value, `${what} has no parameter \`${a.name}\``, guess ? `did you mean \`${guess}\`?` : null);
          return null;
        }
        if (bound[at]) {
          this.error(ctx, a.value, `\`${a.name}\` is passed twice`);
          return null;
        }
        bound[at] = a;
      } else {
        if (named) {
          this.error(ctx, a.value, 'positional arguments must come before named ones');
          return null;
        }
        if (i >= params.length) {
          this.error(ctx, a.value, `${what} takes ${params.length} argument${params.length === 1 ? '' : 's'}, but ${args.length} were given`);
          return null;
        }
        bound[i] = a;
      }
    }
    return bound;
  }

  userCall(decl, owner, obj, n, ctx) {
    const params = decl.params.filter((p) => !p.self);
    const what = owner ? `\`${owner.name}.${decl.name}\`` : `\`${decl.name}\``;
    const skipArgs = () => n.args.forEach((x) => x.value.type !== 'Lambda' && this.expr(x.value, ctx));
    const bound = this.bind(params, n.args, ctx, what);
    if (!bound) {
      skipArgs();
      return { k: 'error', t: ERR };
    }
    const args = [];
    const types = [];
    let soft = false;
    for (let i = 0; i < params.length; i++) {
      const p = params[i];
      const a = bound[i];
      const annot = p.annot ? this.resolveType(p.annot, ctx) : null;
      let e;
      if (a) {
        e = this.expr(a.value, ctx, annot || undefined);
        if (annot) e = this.coerce(e, annot, ctx, a.value);
      } else if (p.default) {
        const dctx = new Ctx('global', null);
        e = this.expr(p.default, dctx, annot || undefined);
        if (annot) e = this.coerce(e, annot, ctx, p.default);
        if (dctx.locals.length) e = { k: 'scoped', locals: dctx.locals, e, t: e.t };
      } else {
        const missing = params.filter((q, j) => !bound[j] && !q.default).map((q) => '`' + q.name + '`');
        this.error(ctx, n, `missing argument${missing.length === 1 ? '' : 's'} ${missing.join(', ')} for ${what}`);
        skipArgs();
        return { k: 'error', t: ERR };
      }
      const t = prune(annot || e.t);
      if (isSoft(t)) soft = true;
      else if (t.k === 'nothing') {
        this.error(ctx, a ? a.value : n, 'this expression has no value');
        soft = true;
      } else if (t.k === 'nil') {
        this.error(ctx, a ? a.value : n, `cannot infer the type of parameter \`${p.name}\` from \`none\``, `annotate it, like \`${p.name}: Item?\``);
        soft = true;
      } else if (hasHole(t) && !annot) {
        this.error(ctx, a ? a.value : n, 'cannot infer the element type of this collection', 'annotate it, like `var items: [int] = []`');
        soft = true;
      }
      args.push(e);
      types.push(t);
    }
    if (soft) return { k: 'error', t: types.some((t) => prune(t).k === 'pending') ? PENDING : ERR };
    const found = this.instanceFor(decl, owner, types, ctx, n);
    if (found.pending) return { k: 'error', t: PENDING };
    if (found.error) return { k: 'error', t: ERR };
    const inst = found.inst;
    let ret = inst.ret;
    if (!ret) {
      ret = inst.retGuess || PENDING;
      if (!ctx.inferring && !inst.retGuess) ret = ERR;
    }
    const line = this.line(n);
    if (inst.isMethod) return { k: 'call', inst, args: [obj, ...args], t: ret, line, method: true };
    return { k: 'call', inst, args, t: ret, line };
  }

  /** a record value (`Item(...)`) or an enum variant (`Percent(0.1)`, `Nothing`) */
  construct(target, argNodes, ctx, n) {
    if (target.kind === 'type') {
      const info = this.resolveRecord(target);
      const params = info.fields.map((f) => ({ name: f.name, default: f.def }));
      const bound = this.bind(params, argNodes, ctx, `\`${info.name}\``);
      if (!bound) return { k: 'error', t: ERR };
      const args = [];
      const missing = [];
      info.fields.forEach((f, i) => {
        const a = bound[i];
        if (a) args.push(this.coerce(this.expr(a.value, ctx, f.type), f.type, ctx, a.value));
        else if (f.def) args.push({ k: 'default', field: f, t: f.type, locals: info.defaultLocals });
        else {
          missing.push(f.name);
          args.push(null);
        }
      });
      if (missing.length) {
        this.error(ctx, n, `missing field${missing.length === 1 ? '' : 's'} ${missing.map((m) => '`' + m + '`').join(', ')} for \`${info.name}\``);
        return { k: 'error', t: ERR };
      }
      if (args.some((x) => x && isSoft(x.t))) return { k: 'error', t: ERR };
      return { k: 'new', info, args, t: recordOf(info) };
    }
    const v = target;
    const info = this.resolveEnum(v.info);
    if (!v.fields.length && argNodes.length) {
      this.error(ctx, n, `\`${v.name}\` has no fields`, `write \`${v.name}\` without parentheses`);
      return { k: 'error', t: ERR };
    }
    const bound = this.bind(v.fields.map((f) => ({ name: f.name })), argNodes, ctx, `\`${v.name}\``);
    if (!bound) return { k: 'error', t: ERR };
    const args = [];
    for (let i = 0; i < v.fields.length; i++) {
      const a = bound[i];
      if (!a) {
        this.error(ctx, n, `\`${v.name}\` needs ${v.fields.length} value${v.fields.length === 1 ? '' : 's'}: ${v.fields.map((f) => '`' + f.name + '`').join(', ')}`);
        return { k: 'error', t: ERR };
      }
      args.push(this.coerce(this.expr(a.value, ctx, v.fields[i].type), v.fields[i].type, ctx, a.value));
    }
    if (args.some((x) => isSoft(x.t))) return { k: 'error', t: ERR };
    return { k: 'variant', info, variant: v, args, t: enumOf(info) };
  }

  positional(n, ctx, what, lo, hi = lo) {
    if (n.args.some((a) => a.name && !(what === 'print' && a.name === 'end'))) {
      this.error(ctx, n, `\`${what}\` does not take named arguments`);
      return null;
    }
    const count = n.args.filter((a) => !a.name).length;
    if (count < lo || count > hi) {
      const want = lo === hi ? `${lo}` : hi === Infinity ? `at least ${lo}` : `${lo} to ${hi}`;
      this.error(ctx, n, `\`${what}\` takes ${want} argument${lo === 1 && hi === 1 ? '' : 's'}, but ${count} ${count === 1 ? 'was' : 'were'} given`);
      n.args.forEach((a) => a.value.type !== 'Lambda' && this.expr(a.value, ctx));
      return null;
    }
    return n.args.filter((a) => !a.name).map((a) => a.value);
  }

  /** the input of a collection function: a list, a range, or a string */
  source(node, ctx) {
    if (node.type === 'Range') {
      const range = this.range(node, ctx, true);
      return { kind: 'range', range, elem: range.t };
    }
    const e = this.value(this.expr(node, ctx), node);
    const t = prune(e.t);
    if (t.k === 'list') {
      if (hasHole(t.of)) this.error(ctx, node, 'cannot infer the element type of this list', 'annotate it, like `var items: [int] = []`');
      return { kind: 'list', ir: e, elem: prune(t.of), t };
    }
    if (t.k === 'text') return { kind: 'text', ir: e, elem: TEXT };
    if (t.k === 'set') return { kind: 'list', ir: { k: 'bi', op: 'map.keys', args: [e], t: listOf(t.of) }, elem: prune(t.of), t: listOf(t.of) };
    if (!isSoft(t)) this.error(ctx, node, `expected a list, range, set or string, found ${ty(t)}`, t.k === 'map' ? 'iterate over `m.keys()` or `m.values()`' : null);
    return null;
  }

  hof(name, n, ctx) {
    const line = this.line(n);
    const err = { k: 'error', t: ERR };
    const args = this.positional(n, ctx, name, name === 'fold' ? 3 : 2);
    if (!args) return err;
    const src = this.source(args[0], ctx);
    if (!src) {
      args.slice(1).forEach((a) => a.type !== 'Lambda' && this.expr(a, ctx));
      return err;
    }
    const temps = { idx: ctx.temp(INT).cname, coll: ctx.temp(src.kind === 'list' ? src.t : TEXT).cname, pos: ctx.temp(INT).cname };
    const base = { k: 'hof', op: name, src, temps, line };
    if (name === 'fold') {
      const init = this.expr(args[1], ctx);
      const accT = prune(init.t);
      if (isSoft(accT)) return err;
      if (accT.k === 'nothing' || accT.k === 'nil' || hasHole(accT)) {
        this.error(ctx, args[1], 'cannot infer the accumulator type from this starting value', accT.k === 'list' ? 'annotate it with a variable: `let start: [int] = []`' : null);
        return err;
      }
      const lam = this.lambda(args[2], [accT, src.elem], ctx);
      if (!lam) return err;
      const body = this.coerce(lam.body, accT, ctx, args[2]);
      return { ...base, init, params: lam.params, body, t: accT };
    }
    const lam = this.lambda(args[1], [src.elem], ctx);
    if (!lam) return err;
    const bt = prune(lam.body.t);
    switch (name) {
      case 'map':
        if (bt.k === 'nothing') {
          this.error(ctx, args[1], '`map` needs a lambda that produces a value', 'use `each` to run something for every element');
          return err;
        }
        if (isSoft(bt)) return { k: 'error', t: bt.k === 'pending' ? PENDING : ERR };
        if (bt.k === 'nil') {
          this.error(ctx, args[1], 'cannot infer the element type from `none`');
          return err;
        }
        return { ...base, params: lam.params, body: lam.body, out: ctx.temp(listOf(bt)).cname, t: listOf(bt) };
      case 'find': {
        if (bt.k !== 'bool' && !isSoft(bt)) {
          this.error(ctx, args[1], `\`find\` needs a lambda returning \`bool\`, found ${ty(bt)}`);
          return err;
        }
        const t = optOf(src.elem);
        return { ...base, params: lam.params, body: lam.body, out: ctx.temp(t).cname, t };
      }
      case 'filter':
      case 'any':
      case 'all':
      case 'count':
      case 'find_index': {
        if (bt.k !== 'bool' && !isSoft(bt)) {
          this.error(ctx, args[1], `\`${name}\` needs a lambda returning \`bool\`, found ${ty(bt)}`);
          return err;
        }
        const t = name === 'filter' ? listOf(src.elem) : name === 'count' || name === 'find_index' ? INT : BOOL;
        return { ...base, params: lam.params, body: lam.body, out: ctx.temp(t).cname, t };
      }
      case 'each':
        return { ...base, params: lam.params, body: lam.body, t: NOTHING };
      case 'sort_by':
      case 'min_by':
      case 'max_by':
        if (src.kind !== 'list') {
          this.error(ctx, args[0], `\`${name}\` needs a list`);
          return err;
        }
        if (isSoft(bt)) return err;
        if (!ordered(bt)) {
          this.error(ctx, args[1], `\`${name}\` needs a key that can be ordered (a number or string), found ${ty(bt)}`);
          return err;
        }
        return { ...base, params: lam.params, body: lam.body, keyT: bt, t: name === 'sort_by' ? src.t : src.elem };
    }
    return err;
  }

  builtin(name, n, ctx) {
    const line = this.line(n);
    const err = { k: 'error', t: ERR };
    if (HOFS.has(name)) return this.hof(name, n, ctx);
    const one = (want) => {
      const a = this.positional(n, ctx, name, 1);
      return a ? this.expr(a[0], ctx, want) : null;
    };
    const bad = (e, node, wants) => {
      if (!isSoft(e.t)) this.error(ctx, node, `\`${name}\` expects ${wants}, found ${ty(e.t)}`);
      return err;
    };
    const num = (e) => isNumeric(e.t);
    if (MATH1.has(name)) {
      const e = one();
      if (!e) return err;
      if (!num(e)) return bad(e, n.args[0].value, 'a number');
      return { k: 'bi', op: 'math.' + name, args: [this.toFloat(e)], t: FLOAT, line };
    }
    switch (name) {
      case 'print': {
        const a = this.positional(n, ctx, name, 0, Infinity);
        if (!a) return err;
        const values = a.map((x) => this.showable(this.expr(x, ctx), ctx, x));
        const endArg = n.args.find((x) => x.name === 'end');
        const end = endArg ? this.coerce(this.expr(endArg.value, ctx, TEXT), TEXT, ctx, endArg.value) : null;
        if (values.some((v) => isSoft(v.t)) || (end && isSoft(end.t))) return { k: 'error', t: NOTHING };
        return { k: 'print', values, end, t: NOTHING, line };
      }
      case 'prompt': {
        const a = this.positional(n, ctx, name, 0, 1);
        if (!a) return err;
        const p = a.length ? this.asText(this.expr(a[0], ctx), ctx, a[0]) : null;
        return { k: 'ask', prompt: p, as: 'text', t: TEXT, line };
      }
      case 'abs': {
        const e = one();
        if (!e) return err;
        if (!num(e)) return bad(e, n.args[0].value, 'a number');
        return { k: 'bi', op: 'abs', args: [e], t: prune(e.t), line };
      }
      case 'min':
      case 'max': {
        const a = this.positional(n, ctx, name, 1, Infinity);
        if (!a) return err;
        if (a.length === 1) {
          const e = this.expr(a[0], ctx);
          const t = prune(e.t);
          if (t.k !== 'list' || !ordered(t.of)) return bad(e, a[0], 'a list of numbers or strings, or several values');
          return { k: 'bi', op: 'list.' + name, args: [e], t: prune(t.of), line };
        }
        let items = a.map((x) => this.expr(x, ctx));
        let t = null;
        for (let i = 0; i < items.length; i++) {
          if (isSoft(items[i].t)) return err;
          const j = t ? join(t, items[i].t) : prune(items[i].t);
          if (!j || !ordered(j)) return bad(items[i], a[i], 'numbers or strings of one type');
          t = j;
        }
        items = items.map((x, i) => this.coerce(x, t, ctx, a[i]));
        return { k: 'bi', op: name, args: items, t };
      }
      case 'sum': {
        const a = this.positional(n, ctx, name, 1);
        if (!a) return err;
        const src = this.source(a[0], ctx);
        if (!src) return err;
        if (!isNumeric(src.elem)) {
          if (!isSoft(src.elem)) this.error(ctx, a[0], `\`sum\` expects numbers, found elements of type ${ty(src.elem)}`);
          return err;
        }
        if (src.kind === 'list') return { k: 'bi', op: 'list.sum', args: [src.ir], t: src.elem, line };
        const acc = ctx.newLocal('total', src.elem);
        const item = ctx.newLocal('it', src.elem);
        const zero = src.elem.k === 'int' ? { k: 'int', v: 0n, t: INT } : { k: 'float', v: 0, t: FLOAT };
        const body = { k: 'arith', op: '+', a: { k: 'local', name: acc.cname, t: src.elem }, b: { k: 'local', name: item.cname, t: src.elem }, t: src.elem, line };
        return { k: 'hof', op: 'fold', src, temps: { idx: ctx.temp(INT).cname, coll: ctx.temp(TEXT).cname, pos: ctx.temp(INT).cname }, init: zero, params: [acc.cname, item.cname], body, t: src.elem, line };
      }
      case 'collect': {
        const a = this.positional(n, ctx, name, 1);
        if (!a) return err;
        if (a[0].type === 'Range') {
          const range = this.range(a[0], ctx, true);
          return { k: 'list_range', range, t: listOf(range.t), line };
        }
        const src = this.source(a[0], ctx);
        if (!src) return err;
        if (src.kind === 'text') return { k: 'bi', op: 'text.chars', args: [src.ir], t: listOf(TEXT) };
        return { k: 'bi', op: 'list.copy', args: [src.ir], t: src.t };
      }
      case 'sort':
      case 'reverse': {
        const e = one();
        if (!e) return err;
        const t = prune(e.t);
        if (t.k === 'text' && name === 'reverse') return { k: 'bi', op: 'text.reversed', args: [e], t: TEXT };
        if (t.k !== 'list') return bad(e, n.args[0].value, 'a list');
        if (name === 'sort' && !ordered(t.of)) {
          this.error(ctx, n, `cannot sort a list of ${ty(t.of)}`, 'use `sort_by` with a key, like `sort_by(items, .name)`');
          return err;
        }
        return { k: 'bi', op: name === 'sort' ? 'list.sorted' : 'list.reversed', args: [e], t };
      }
      case 'take':
      case 'skip': {
        const a = this.positional(n, ctx, name, 2);
        if (!a) return err;
        const e = this.expr(a[0], ctx);
        const k = this.expr(a[1], ctx);
        const t = prune(e.t);
        if (t.k !== 'list' && t.k !== 'text') return bad(e, a[0], 'a list or string');
        if (prune(k.t).k !== 'int') return bad(k, a[1], 'an `int` count');
        const range = name === 'take' ? { from: { k: 'int', v: 0n, t: INT }, to: { k: 'bi', op: 'max', args: [k, { k: 'int', v: 0n, t: INT }], t: INT }, kind: 'until', step: null } : { from: { k: 'bi', op: 'max', args: [k, { k: 'int', v: 0n, t: INT }], t: INT }, to: { k: 'int', v: 9223372036854775807n, t: INT }, kind: 'until', step: null };
        return { k: 'slice', obj: e, range, t, line };
      }
      case 'join': {
        const a = this.positional(n, ctx, name, 1, 2);
        if (!a) return err;
        const e = this.expr(a[0], ctx);
        const t = prune(e.t);
        if (t.k !== 'list' || (prune(t.of).k !== 'text' && !hasHole(t.of))) return bad(e, a[0], 'a list of strings');
        unify(t.of, TEXT);
        const sep = a.length > 1 ? this.coerce(this.expr(a[1], ctx), TEXT, ctx, a[1]) : { k: 'text', v: '', t: TEXT };
        return { k: 'bi', op: 'list.join', args: [e, sep], t: TEXT };
      }
      case 'first':
      case 'last': {
        const e = one();
        if (!e) return err;
        const t = prune(e.t);
        if (t.k !== 'list') return bad(e, n.args[0].value, 'a list');
        return { k: 'bi', op: 'list.' + name, args: [e], t: prune(t.of), line };
      }
      case 'round': {
        const a = this.positional(n, ctx, name, 1, 2);
        if (!a) return err;
        const e = this.expr(a[0], ctx);
        if (!num(e)) return bad(e, a[0], 'a number');
        if (a.length === 2) {
          const d = this.expr(a[1], ctx);
          if (prune(d.t).k !== 'int') return bad(d, a[1], 'an `int` number of digits');
          return { k: 'bi', op: 'round.digits', args: [this.toFloat(e), d], t: FLOAT };
        }
        if (prune(e.t).k === 'int') return e;
        return { k: 'bi', op: 'round', args: [e], t: INT, line };
      }
      case 'floor':
      case 'ceil': {
        const e = one();
        if (!e) return err;
        if (!num(e)) return bad(e, n.args[0].value, 'a number');
        if (prune(e.t).k === 'int') return e;
        return { k: 'bi', op: name, args: [e], t: INT, line };
      }
      case 'atan2': {
        const a = this.positional(n, ctx, name, 2);
        if (!a) return err;
        const y = this.expr(a[0], ctx);
        const x = this.expr(a[1], ctx);
        if (!num(y)) return bad(y, a[0], 'numbers');
        if (!num(x)) return bad(x, a[1], 'numbers');
        return { k: 'bi', op: 'math.atan2', args: [this.toFloat(y), this.toFloat(x)], t: FLOAT };
      }
      case 'random_int': {
        const a = this.positional(n, ctx, name, 2);
        if (!a) return err;
        const lo = this.expr(a[0], ctx);
        const hi = this.expr(a[1], ctx);
        if (prune(lo.t).k !== 'int') return bad(lo, a[0], '`int` bounds');
        if (prune(hi.t).k !== 'int') return bad(hi, a[1], '`int` bounds');
        return { k: 'random', range: { from: lo, to: hi, kind: 'to' }, t: INT, line };
      }
      case 'random_float':
        if (!this.positional(n, ctx, name, 0)) return err;
        return { k: 'random', range: { from: { k: 'float', v: 0, t: FLOAT }, to: { k: 'float', v: 1, t: FLOAT }, kind: 'until' }, t: FLOAT, line };
      case 'seed_random': {
        const e = one();
        if (!e) return err;
        if (prune(e.t).k !== 'int') return bad(e, n.args[0].value, 'an `int`');
        return { k: 'bi', op: 'seed_random', args: [e], t: NOTHING };
      }
      case 'clock':
        if (!this.positional(n, ctx, name, 0)) return err;
        return { k: 'bi', op: 'time', args: [], t: FLOAT };
      case 'sleep': {
        const e = one();
        if (!e) return err;
        if (!num(e)) return bad(e, n.args[0].value, 'a number of seconds');
        return { k: 'bi', op: 'sleep', args: [this.toFloat(e)], t: NOTHING };
      }
      case 'exit': {
        const a = this.positional(n, ctx, name, 0, 1);
        if (!a) return err;
        const code = a.length ? this.expr(a[0], ctx) : { k: 'int', v: 0n, t: INT };
        if (prune(code.t).k !== 'int') return bad(code, a[0], 'an `int` exit code');
        return { k: 'bi', op: 'exit', args: [code], t: NOTHING };
      }
      case 'args':
        if (!this.positional(n, ctx, name, 0)) return err;
        return { k: 'bi', op: 'args', args: [], t: listOf(TEXT) };
      case 'read_file':
      case 'file_exists': {
        const e = one();
        if (!e) return err;
        if (prune(e.t).k !== 'text') return bad(e, n.args[0].value, 'a path string');
        return { k: 'bi', op: name, args: [e], t: name === 'read_file' ? TEXT : BOOL, line };
      }
      case 'write_file':
      case 'append_file': {
        const a = this.positional(n, ctx, name, 2);
        if (!a) return err;
        const path = this.expr(a[0], ctx);
        if (prune(path.t).k !== 'text') return bad(path, a[0], 'a path string');
        return { k: 'bi', op: name, args: [path, this.asText(this.expr(a[1], ctx), ctx, a[1])], t: NOTHING, line };
      }
      case 'clear_screen':
      case 'hide_cursor':
      case 'show_cursor':
        if (!this.positional(n, ctx, name, 0)) return err;
        return { k: 'bi', op: name, args: [], t: NOTHING };
      case 'term_width':
      case 'term_height':
        if (!this.positional(n, ctx, name, 0)) return err;
        return { k: 'bi', op: name === 'term_width' ? 'terminal_width' : 'terminal_height', args: [], t: INT };
      case 'key_pressed':
        if (!this.positional(n, ctx, name, 0)) return err;
        return { k: 'bi', op: 'key_pressed', args: [], t: TEXT };
      case 'move_cursor': {
        const a = this.positional(n, ctx, name, 2);
        if (!a) return err;
        const r = this.expr(a[0], ctx);
        const c = this.expr(a[1], ctx);
        if (prune(r.t).k !== 'int') return bad(r, a[0], 'an `int` row');
        if (prune(c.t).k !== 'int') return bad(c, a[1], 'an `int` column');
        return { k: 'bi', op: 'move_cursor', args: [r, c], t: NOTHING };
      }
      case 'style': {
        const a = this.positional(n, ctx, name, 2, Infinity);
        if (!a) return err;
        let e = this.asText(this.expr(a[0], ctx), ctx, a[0]);
        for (const s of a.slice(1)) {
          const key = s.type === 'Str' && s.parts.every((p) => p.lit !== undefined) ? s.parts.map((p) => p.lit).join('') : null;
          if (!key || !STYLES[key]) {
            this.error(ctx, s, 'expected a style name', `styles: ${Object.keys(STYLES).map((k) => '"' + k + '"').join(', ')}`);
            return err;
          }
          e = { k: 'bi', op: 'ansi', args: [e], code: STYLES[key], reset: STYLE_RESET[key] || '39', t: TEXT };
        }
        return e;
      }
      case 'char': {
        const e = one();
        if (!e) return err;
        if (prune(e.t).k !== 'int') return bad(e, n.args[0].value, 'an `int` code point');
        return { k: 'bi', op: 'char', args: [e], t: TEXT, line };
      }
      case 'code': {
        const e = one();
        if (!e) return err;
        if (prune(e.t).k !== 'text') return bad(e, n.args[0].value, 'a one-character string');
        return { k: 'bi', op: 'code', args: [e], t: INT, line };
      }
      case 'hex':
      case 'bin': {
        const e = one();
        if (!e) return err;
        if (prune(e.t).k !== 'int') return bad(e, n.args[0].value, 'an `int`');
        return { k: 'bi', op: name, args: [e], t: TEXT };
      }
      case 'type_of': {
        const e = one();
        if (!e) return err;
        return { k: 'text', v: show(e.t), t: TEXT };
      }
      case 'zip': {
        const a = this.positional(n, ctx, name, 2);
        if (!a) return err;
        const x = this.value(this.expr(a[0], ctx), a[0]);
        const y = this.value(this.expr(a[1], ctx), a[1]);
        const tx = prune(x.t);
        const tyy = prune(y.t);
        if (tx.k !== 'list') return bad(x, a[0], 'two lists');
        if (tyy.k !== 'list') return bad(y, a[1], 'two lists');
        const t = listOf(tupleOf([prune(tx.of), prune(tyy.of)]));
        return { k: 'bi', op: 'zip', args: [x, y], t };
      }
      case 'unique': {
        const e = one();
        if (!e) return err;
        const v = this.value(e, n.args[0].value);
        if (prune(v.t).k !== 'list') return bad(v, n.args[0].value, 'a list');
        return { k: 'bi', op: 'list.unique', args: [v], t: prune(v.t) };
      }
      case 'clamp': {
        const a = this.positional(n, ctx, name, 3);
        if (!a) return err;
        const vals = a.map((x) => this.value(this.expr(x, ctx), x));
        if (!vals.every((v) => isNumeric(v.t))) return bad(vals.find((v) => !isNumeric(v.t)), a[0], 'numbers');
        const isF = vals.some((v) => prune(v.t).k === 'float');
        return { k: 'bi', op: 'clamp', args: isF ? vals.map((v) => this.toFloat(v)) : vals, t: isF ? FLOAT : INT };
      }
      case 'env': {
        const e = one();
        if (!e) return err;
        if (prune(e.t).k !== 'text') return bad(e, n.args[0].value, 'a variable name string');
        return { k: 'bi', op: 'env', args: [e], t: optOf(TEXT) };
      }
      case 'shell': {
        const e = one();
        if (!e) return err;
        if (prune(e.t).k !== 'text') return bad(e, n.args[0].value, 'a command string');
        return { k: 'bi', op: 'shell', args: [e], t: TEXT, line };
      }
      case 'now':
        if (!this.positional(n, ctx, name, 0)) return err;
        return { k: 'bi', op: 'now', args: [], t: FLOAT };
      case 'format_time': {
        const a = this.positional(n, ctx, name, 2);
        if (!a) return err;
        const t0 = this.expr(a[0], ctx);
        const f = this.expr(a[1], ctx);
        if (!isNumeric(t0.t)) return bad(t0, a[0], 'a time in seconds, like `now()`');
        if (prune(f.t).k !== 'text') return bad(f, a[1], 'a format string, like "%Y-%m-%d %H:%M"');
        return { k: 'bi', op: 'format_time', args: [this.toFloat(t0), f], t: TEXT };
      }
      case 'input_lines':
        if (!this.positional(n, ctx, name, 0)) return err;
        return { k: 'bi', op: 'input_lines', args: [], t: listOf(TEXT) };
      case 'fail': {
        const e = one();
        if (!e) return err;
        return { k: 'bi', op: 'fail', args: [this.asText(e, ctx, n.args[0].value)], t: NOTHING, line };
      }
    }
    this.error(ctx, n, `\`${name}\` is not implemented`);
    return err;
  }

  builtinMethod(obj, t, callee, n, ctx) {
    const name = callee.name;
    const line = this.line(n);
    const err = { k: 'error', t: ERR };
    const argNodes = n.args;
    const count = (lo, hi = lo) => {
      if (argNodes.some((a) => a.name)) {
        this.error(ctx, n, `\`.${name}\` does not take named arguments`);
        return false;
      }
      if (argNodes.length < lo || argNodes.length > hi) {
        this.error(ctx, n, `\`.${name}\` takes ${lo === hi ? lo : `${lo} or ${hi}`} argument${hi === 1 ? '' : 's'}, but ${argNodes.length} ${argNodes.length === 1 ? 'was' : 'were'} given`);
        return false;
      }
      return true;
    };
    const arg = (i, want) => this.coerce(this.expr(argNodes[i].value, ctx, want), want, ctx, argNodes[i].value);
    const ret = (op, args, type) => ({ k: 'bi', op, args: [obj, ...args], t: type, line });
    if (t.k === 'text') {
      switch (name) {
        case 'upper': case 'lower': case 'trim': case 'reversed':
          if (!count(0)) return err;
          return ret('text.' + name, [], TEXT);
        case 'is_number':
          if (!count(0)) return err;
          return ret('text.is_number', [], BOOL);
        case 'parse_int':
          if (!count(0)) return err;
          return ret('text.parse_int', [], optOf(INT));
        case 'parse_float':
          if (!count(0)) return err;
          return ret('text.parse_float', [], optOf(FLOAT));
        case 'chars': case 'lines':
          if (!count(0)) return err;
          return ret('text.' + name, [], listOf(TEXT));
        case 'split':
          if (!count(0, 1)) return err;
          return argNodes.length ? ret('text.split', [arg(0, TEXT)], listOf(TEXT)) : ret('text.words', [], listOf(TEXT));
        case 'contains': case 'starts_with': case 'ends_with':
          if (!count(1)) return err;
          return ret('text.' + name, [arg(0, TEXT)], BOOL);
        case 'find': case 'count':
          if (!count(1)) return err;
          return ret('text.' + name, [arg(0, TEXT)], INT);
        case 'replace':
          if (!count(2)) return err;
          return ret('text.replace', [arg(0, TEXT), arg(1, TEXT)], TEXT);
        case 'repeat':
          if (!count(1)) return err;
          return ret('text.repeat', [arg(0, INT)], TEXT);
      }
      const hints = { length: 'use `.len`', strip: 'use `.trim()`', startswith: 'use `.starts_with(...)`', endswith: 'use `.ends_with(...)`', index: 'use `.find(...)`', format: 'interpolate: `"x is {x}"`', join: 'use `join(items, sep)`' };
      const guess = closest(name, STR_METHODS);
      this.error(ctx, callee, `\`str\` has no method \`${name}\``, hints[name] || (guess ? `did you mean \`.${guess}\`?` : null));
      return err;
    }
    if (t.k === 'list') {
      const elem = t.of;
      const known = () => {
        if (hasHole(elem)) {
          this.error(ctx, callee.obj, 'cannot infer the element type of this list', 'annotate it, like `var items: [int] = []`');
          return false;
        }
        return true;
      };
      switch (name) {
        case 'push': {
          if (!count(1)) return err;
          const e = this.expr(argNodes[0].value, ctx, elem);
          if (prune(e.t).k === 'nil' && prune(elem).k === 'hole') {
            this.error(ctx, argNodes[0].value, 'cannot infer the element type from `none`', 'annotate the list, like `var items: [Item?] = []`');
            return err;
          }
          return ret('list.add', [this.coerce(e, elem, ctx, argNodes[0].value)], NOTHING);
        }
        case 'insert':
          if (!count(2)) return err;
          return ret('list.insert', [this.intIndex(this.expr(argNodes[0].value, ctx), ctx, argNodes[0].value), arg(1, elem)], NOTHING);
        case 'pop':
          if (!count(0) || !known()) return err;
          return ret('list.pop', [], prune(elem));
        case 'remove_at':
          if (!count(1) || !known()) return err;
          return ret('list.pop_at', [this.intIndex(this.expr(argNodes[0].value, ctx), ctx, argNodes[0].value)], prune(elem));
        case 'remove':
          if (!count(1)) return err;
          return ret('list.remove', [arg(0, elem)], BOOL);
        case 'clear': case 'reverse': case 'shuffle':
          if (!count(0)) return err;
          return ret('list.' + name, [], NOTHING);
        case 'sort':
          if (!count(0) || !known()) return err;
          if (!ordered(elem)) {
            this.error(ctx, callee, `cannot sort a list of ${ty(elem)}`, 'use `sort_by(items, .key)` to sort by a field');
            return err;
          }
          return ret('list.sort', [], NOTHING);
        case 'contains':
          if (!count(1)) return err;
          return ret('list.contains', [arg(0, elem)], BOOL);
        case 'index_of':
          if (!count(1)) return err;
          return ret('list.index_of', [arg(0, elem)], INT);
        case 'copy':
          if (!count(0)) return err;
          return ret('list.copy', [], t);
        case 'pick':
          if (!count(0) || !known()) return err;
          return { k: 'random_from', list: obj, t: prune(elem), line };
        case 'extend': {
          if (!count(1)) return err;
          const other = this.expr(argNodes[0].value, ctx, t);
          if (prune(other.t).k !== 'list' || !unify(prune(other.t).of, elem)) {
            if (!isSoft(other.t)) this.error(ctx, argNodes[0].value, `mismatched types: expected ${ty(t)}, found ${ty(other.t)}`);
            return err;
          }
          return ret('list.add_all', [other], NOTHING);
        }
      }
      const hints = { append: 'use `.push(x)`', add: 'use `.push(x)`', length: 'use `.len`', size: 'use `.len`', index: 'use `.index_of(x)`', includes: 'use `.contains(x)`', join: 'use `join(items, sep)`', map: 'use `items |> map(...)`', filter: 'use `items |> filter(...)`' };
      const guess = closest(name, LIST_METHODS);
      this.error(ctx, callee, `${ty(t)} has no method \`${name}\``, hints[name] || (guess ? `did you mean \`.${guess}\`?` : null));
      return err;
    }
    if (t.k === 'map') {
      switch (name) {
        case 'get':
          if (!count(1, 2)) return err;
          if (argNodes.length === 1) return ret('map.get_opt', [arg(0, t.key)], optOf(t.val));
          return ret('map.get', [arg(0, t.key), arg(1, t.val)], prune(t.val));
        case 'has':
          if (!count(1)) return err;
          return ret('map.contains', [arg(0, t.key)], BOOL);
        case 'remove':
          if (!count(1)) return err;
          return ret('map.remove', [arg(0, t.key)], BOOL);
        case 'keys':
          if (!count(0)) return err;
          return ret('map.keys', [], listOf(t.key));
        case 'values':
          if (!count(0)) return err;
          return ret('map.values', [], listOf(t.val));
        case 'clear':
          if (!count(0)) return err;
          return ret('map.clear', [], NOTHING);
        case 'copy':
          if (!count(0)) return err;
          return ret('map.copy', [], t);
      }
      const guess = closest(name, MAP_METHODS);
      this.error(ctx, callee, `${ty(t)} has no method \`${name}\``, name === 'items' ? 'loop with two names: `for key, value in m`' : guess ? `did you mean \`.${guess}\`?` : null);
      return err;
    }
    if (t.k === 'set') {
      const of = prune(t.of);
      switch (name) {
        case 'add':
          if (!count(1)) return err;
          return ret('set.add', [arg(0, of)], NOTHING);
        case 'remove':
          if (!count(1)) return err;
          return ret('map.remove', [arg(0, of)], BOOL);
        case 'has':
        case 'contains':
          if (!count(1)) return err;
          return ret('map.contains', [arg(0, of)], BOOL);
        case 'clear':
          if (!count(0)) return err;
          return ret('map.clear', [], NOTHING);
        case 'copy':
          if (!count(0)) return err;
          return ret('map.copy', [], t);
        case 'to_list':
          if (!count(0)) return err;
          return ret('map.keys', [], listOf(of));
        case 'union':
        case 'intersect':
        case 'minus':
          if (!count(1)) return err;
          return ret('set.' + name, [arg(0, t)], t);
      }
      const guess = closest(name, ['add', 'remove', 'has', 'clear', 'copy', 'to_list', 'union', 'intersect', 'minus']);
      this.error(ctx, callee, `${ty(t)} has no method \`${name}\``, guess ? `did you mean \`.${guess}\`?` : null);
      return err;
    }
    this.error(ctx, callee, `${ty(t)} has no method \`${name}\``, isNumeric(t) ? `numeric functions are global, like \`${name}(x)\`` : null);
    return err;
  }
}

function foldInt(op, a, b) {
  if (a.k !== 'int' || b.k !== 'int') return null;
  let v;
  if (op === '+') v = a.v + b.v;
  else if (op === '-') v = a.v - b.v;
  else if (op === '*') v = a.v * b.v;
  else return null;
  if (v > 9223372036854775807n || v < -9223372036854775808n) return null;
  return { k: 'int', v, t: INT };
}
