// Anvil code generator: typed IR -> C (GNU C11, for GCC and Clang).
// Every list, map, record and enum type used by the program gets its own C
// struct and functions, so an `[int]` is a plain int64_t array underneath.

import { INT, FLOAT, BOOL, TEXT, listOf, mapOf, prune, mangle, show, pointerFree, ordered, hashable } from './types.js';

export const VERSION = '0.1.0010';

/** fill any type nobody pinned down (the items of a list that stays empty) with int */
export function settle(t) {
  t = prune(t);
  if (t.k === 'hole') {
    t.ref = INT;
    return INT;
  }
  if (t.k === 'list' || t.k === 'set' || t.k === 'opt') settle(t.of);
  if (t.k === 'map') {
    settle(t.key);
    settle(t.val);
  }
  if (t.k === 'tuple') t.items.forEach(settle);
  if (t.k === 'fn') {
    t.params.forEach(settle);
    settle(t.ret);
  }
  return prune(t);
}

/** a C string literal for UTF-8 text, plus its byte length and whether it's ASCII */
export function cString(str) {
  const bytes = new TextEncoder().encode(str);
  let out = '"';
  let ascii = true;
  let previousWasEscape = false;
  for (const b of bytes) {
    if (b >= 0x80) ascii = false;
    if (b === 0x22) out += '\\"';
    else if (b === 0x5c) out += '\\\\';
    else if (b >= 0x20 && b < 0x7f) {
      // a hex digit right after an octal escape is fine (octal stops at 3 digits)
      out += String.fromCharCode(b);
      previousWasEscape = false;
      continue;
    } else out += '\\' + b.toString(8).padStart(3, '0');
    previousWasEscape = true;
  }
  void previousWasEscape;
  return { c: out + '"', len: bytes.length, ascii };
}

function floatLiteral(v) {
  if (Number.isNaN(v)) return 'NAN';
  if (v === Infinity) return 'INFINITY';
  if (v === -Infinity) return '(-INFINITY)';
  if (Object.is(v, -0)) return '(-0.0)';
  let s = String(v);
  if (!/[.eE]/.test(s)) s += '.0';
  return v < 0 ? `(${s})` : s;
}

function intLiteral(v) {
  if (v === -9223372036854775808n) return '(-INT64_C(9223372036854775807) - 1)';
  if (v < 0n) return `(-INT64_C(${-v}))`;
  return `INT64_C(${v})`;
}

export function generate(ir, options = {}) {
  return new Gen(ir, options).emit();
}

class Gen {
  constructor(ir, options) {
    this.ir = ir;
    this.options = options;
    this.types = new Map(); // mangled name -> settled type, in registration order
    this.uid = 0;
    this.cur = [];
    this.argsorts = new Map();
  }

  // ---- types ----

  use(t) {
    t = settle(t);
    if (t.k === 'fn') {
      t.params.forEach((p) => this.use(p));
      this.use(t.ret);
      return t;
    }
    if ((t.k === 'tuple' || t.k === 'opt' || t.k === 'set') && !this.types.has(mangle(t))) {
      // held by value: what they hold is declared first
      if (t.k === 'tuple') t.items.forEach((x) => this.use(x));
      if (t.k === 'opt') this.use(t.of);
      if (t.k === 'set') {
        this.use(mapOf(t.of, BOOL));
        this.use(listOf(t.of));
      }
      this.types.set(mangle(t), t);
      return t;
    }
    if (t.k === 'list' || t.k === 'map' || t.k === 'thing' || t.k === 'enum') {
      const m = mangle(t);
      if (!this.types.has(m)) {
        this.types.set(m, t);
        if (t.k === 'list') this.use(t.of);
        if (t.k === 'map') {
          this.use(t.key);
          this.use(t.val);
          this.use(listOf(t.key));
          this.use(listOf(t.val));
        }
        if (t.k === 'thing') for (const f of t.info.fields) this.use(f.type);
        if (t.k === 'enum') for (const v of t.info.variants) for (const f of v.fields) this.use(f.type);
      }
    }
    return t;
  }

  ctype(t) {
    t = this.use(t);
    switch (t.k) {
      case 'int': return 'int64_t';
      case 'float': return 'double';
      case 'bool': return 'bool';
      case 'text': return 'AnvText';
      case 'nothing': return 'void';
      case 'list': return 'L_' + mangle(t.of) + ' *';
      case 'map': return 'M_' + mangle(t.key) + mangle(t.val) + ' *';
      case 'thing':
      case 'enum': return t.info.cname + ' *';
      case 'nil': return 'void *';
      case 'set': return this.sname(t) + ' *';
      case 'tuple': return 'Tup_' + mangle(t);
      case 'opt': return 'Opt_' + mangle(t);
      case 'fn': return 'AnvFn';
      case 'cptr': return 'void *';
      default: throw new Error('codegen: no C type for ' + show(t));
    }
  }

  /** the struct name (no pointer) of a list or map type */
  sname(t) {
    t = this.use(t);
    if (t.k === 'list') return 'L_' + mangle(t.of);
    if (t.k === 'map') return 'M_' + mangle(t.key) + mangle(t.val);
    if (t.k === 'thing' || t.k === 'enum') return t.info.cname;
    if (t.k === 'set') return 'M_' + mangle(t.of) + 'b';
    throw new Error('codegen: no struct for ' + show(t));
  }

  zero(t) {
    t = this.use(t);
    switch (t.k) {
      case 'int': return '0';
      case 'float': return '0.0';
      case 'bool': return 'false';
      case 'text': return 'ANV_TEXT("", 0, true)';
      case 'tuple':
      case 'opt':
      case 'fn': return `((${this.ctype(t)}){0})`;
      default: return 'NULL';
    }
  }

  /** a value of type t that is really empty (used by `x: list of int` and globals) */
  empty(t) {
    t = this.use(t);
    if (t.k === 'list') return `${this.sname(t)}_new(0)`;
    if (t.k === 'map' || t.k === 'set') return `${this.sname(t)}_new()`;
    return this.zero(t);
  }

  eqC(t, a, b) {
    t = this.use(t);
    switch (t.k) {
      case 'int': case 'float': case 'bool': return `((${a}) == (${b}))`;
      case 'text': return `eq_s(${a}, ${b})`;
      case 'set': return `eq_${mangle(mapOf(t.of, BOOL))}(${a}, ${b})`;
      case 'fn': return `anv_fn_eq(${a}, ${b})`;
      case 'cptr': return `((${a}) == (${b}))`;
      default: return `eq_${mangle(t)}(${a}, ${b})`;
    }
  }

  cmpC(t, a, b) {
    t = this.use(t);
    switch (t.k) {
      case 'int': return `cmp_i(${a}, ${b})`;
      case 'float': return `cmp_f(${a}, ${b})`;
      case 'bool': return `cmp_b(${a}, ${b})`;
      case 'text': return `cmp_s(${a}, ${b})`;
      default: return `cmp_${mangle(t)}(${a}, ${b})`;
    }
  }

  lessC(t, a, b) {
    t = this.use(t);
    if (t.k === 'int' || t.k === 'float' || t.k === 'bool') return `((${a}) < (${b}))`;
    return `(${this.cmpC(t, a, b)} < 0)`;
  }

  hashC(t, a) {
    t = this.use(t);
    return `hash_${mangle(t)}(${a})`;
  }

  /** C statement(s) that append value `a` (type t) to string builder `sb`; text raw unless quoted */
  showInto(sb, t, a, quoted) {
    t = this.use(t);
    switch (t.k) {
      case 'int': return `anv_sb_int(${sb}, ${a})`;
      case 'float': return `anv_sb_float(${sb}, ${a})`;
      case 'bool': return `anv_sb_bool(${sb}, ${a})`;
      case 'text': return quoted ? `anv_sb_quoted(${sb}, ${a})` : `anv_sb_text(${sb}, ${a})`;
      case 'opt': return `show_${mangle(t)}(${sb}, ${a}, ${quoted ? 'true' : 'false'})`;
      case 'fn': return `anv_sb_lit(${sb}, "<function>")`;
      case 'cptr': return `anv_sb_lit(${sb}, "<cptr>")`;
      default: return `show_${mangle(t)}(${sb}, ${a})`;
    }
  }

  fresh(prefix = '_a') {
    return `${prefix}${++this.uid}`;
  }

  // ---- expressions ----

  expr(e) {
    switch (e.k) {
      case 'int': return intLiteral(e.v);
      case 'float': return floatLiteral(e.v);
      case 'bool': return e.v ? 'true' : 'false';
      case 'text': {
        const s = cString(e.v);
        return `ANV_TEXT(${s.c}, ${s.len}, ${s.ascii})`;
      }
      case 'nil': {
        const t = prune(e.t);
        if (t.k === 'thing') return `((${this.ctype(e.t)})NULL)`;
        if (t.k === 'opt') return this.zero(t);
        return 'NULL';
      }
      case 'local':
      case 'global':
        return e.name;
      case 'me': return 'me';
      case 'cur': return this.cur[this.cur.length - 1];
      case 'zero': return this.empty(e.t);
      case 'interp': return this.interp(e);
      case 'show': {
        const sb = this.fresh('_sb');
        const t = settle(e.e.t);
        if (t.k === 'int') return `({ AnvSB ${sb}; anv_sb_init(&${sb}, 24); anv_sb_int(&${sb}, ${this.expr(e.e)}); anv_sb_done(&${sb}); })`;
        return `({ AnvSB ${sb}; anv_sb_init(&${sb}, 32); ${this.showInto('&' + sb, t, this.expr(e.e), false)}; anv_sb_done(&${sb}); })`;
      }
      case 'not': return `(!${this.expr(e.e)})`;
      case 'neg':
        return prune(e.t).k === 'int' ? `anv_neg(${this.expr(e.e)}, ${e.line || 0})` : `(-${this.expr(e.e)})`;
      case 'tofloat': return `((double)${this.expr(e.e)})`;
      case 'arith': return this.arith(e);
      case 'concat': return `anv_text_concat(${this.expr(e.a)}, ${this.expr(e.b)})`;
      case 'logic': return `(${this.expr(e.a)} ${e.op === 'and' ? '&&' : '||'} ${this.expr(e.b)})`;
      case 'cmp': return this.cmp(e);
      case 'isnil':
        if (prune(e.e.t).k === 'opt') return `(${e.negate ? '' : '!'}(${this.expr(e.e)}).has)`;
        return `(${this.expr(e.e)} ${e.negate ? '!=' : '=='} NULL)`;
      case 'some': return `((${this.ctype(e.t)}){true, ${this.expr(e.e)}})`;
      case 'unwrap_opt': {
        const o = this.fresh('_o');
        const msg = cString(`expected \`${show(e.t)}\`, found \`none\``).c;
        return `({ ${this.ctype(e.e.t)} ${o} = ${this.expr(e.e)}; if (ANV_CHECK(!${o}.has)) anv_crash(${e.line || 0}, "%s", ${msg}); ${o}.v; })`;
      }
      case 'coalesce': {
        const at = prune(e.a.t);
        const o = this.fresh('_o');
        if (at.k === 'opt') {
          const keep = prune(e.t).k === 'opt' ? o : `${o}.v`;
          return `({ ${this.ctype(at)} ${o} = ${this.expr(e.a)}; ${o}.has ? ${keep} : (${this.expr(e.b)}); })`;
        }
        return `({ ${this.ctype(at)} ${o} = ${this.expr(e.a)}; ${o} ? ${o} : (${this.expr(e.b)}); })`;
      }
      case 'tuple': return `((${this.ctype(e.t)}){${e.items.map((x) => this.expr(x)).join(', ')}})`;
      case 'tuple_get': return `(${this.expr(e.e)}).a${e.i}`;
      case 'set': {
        const S = this.sname(e.t);
        if (!e.items.length) return `${S}_new()`;
        const v = this.fresh('_s');
        return `({ ${S} *${v} = ${S}_new(); ${e.items.map((x) => `${S}_set(${v}, ${this.expr(x)}, true);`).join(' ')} ${v}; })`;
      }
      case 'closure': {
        const lam = e.lam;
        if (!lam.captures.length && !lam.self) return `((AnvFn){ (void *)${lam.cname}, NULL })`;
        const env = this.fresh('_env');
        const sets = lam.captures.map((c) => `${env}->${c.to} = ${c.from};`);
        if (lam.self) sets.push(`${env}->me = me;`);
        return `({ Env_${lam.cname} *${env} = anv_alloc(sizeof(Env_${lam.cname})); ${sets.join(' ')} (AnvFn){ (void *)${lam.cname}, ${env} }; })`;
      }
      case 'fn_ref': return `((AnvFn){ (void *)${e.cname}, NULL })`;
      case 'call_fn': {
        const ft = prune(e.f.t);
        const f = this.fresh('_f');
        const sig = `${this.ctype(ft.ret)} (*)(void *${ft.params.map((p) => ', ' + this.ctype(p)).join('')})`;
        const args = e.args.map((a) => ', ' + this.expr(a)).join('');
        return `({ AnvFn ${f} = ${this.expr(e.f)}; ((${sig})${f}.fn)(${f}.env${args}); })`;
      }
      case 'ccall': {
        const ext = e.ext;
        const args = e.args.map((a, i) => (ext.params[i].c === 'const char *' ? `anv_cstr(${this.expr(a)})` : `(${ext.params[i].c})(${this.expr(a)})`));
        const call = `${ext.name}(${args.join(', ')})`;
        switch (prune(ext.ret).k) {
          case 'nothing': return call;
          case 'text': return `anv_text_from_cstr(${call})`;
          case 'int': return `((int64_t)${call})`;
          case 'float': return `((double)${call})`;
          case 'bool': return `((bool)(${call}))`;
          default: return `((void *)${call})`;
        }
      }
      case 'with_temps': return `(${e.temps.map((t) => `${t.name} = ${this.expr(t.e)}`).join(', ')}, ${this.expr(e.e)})`;
      case 'cond': return `(${this.expr(e.c)} ? ${this.expr(e.a)} : ${this.expr(e.b)})`;
      case 'call': {
        const args = e.args.map((a, i) => {
          const c = this.expr(a);
          if (i === 0 && e.method) return this.notNone(a, c, e.line, `cannot call \`${e.inst.name}()\` on \`none\``);
          return c;
        });
        return `${e.inst.cname}(${args.join(', ')})`;
      }
      case 'field': return `${this.objRef(e.obj, e.line, e.field.name)}->${e.field.cname}`;
      case 'index': return `${this.sname(e.obj.t)}_get(${this.expr(e.obj)}, ${this.expr(e.idx)}, ${e.line || 0})`;
      case 'char_at': return `anv_text_at(${this.expr(e.obj)}, ${this.expr(e.idx)}, ${e.line || 0})`;
      case 'get_key': return `${this.sname(e.obj.t)}_get(${this.expr(e.obj)}, ${this.expr(e.key)}, ${e.line || 0})`;
      case 'slice': {
        const r = e.range;
        const step = r.step ? this.expr(r.step) : 'INT64_C(1)';
        const incl = r.kind === 'to' ? 'true' : 'false';
        if (prune(e.t).k === 'text') return `anv_text_slice(${this.expr(e.obj)}, ${this.expr(r.from)}, ${this.expr(r.to)}, ${incl}, ${step})`;
        return `${this.sname(e.t)}_slice(${this.expr(e.obj)}, ${this.expr(r.from)}, ${this.expr(r.to)}, ${incl}, ${step})`;
      }
      case 'new': return this.construct(e);
      case 'default': {
        const decls = (e.locals || []).map((v) => `${this.ctype(v.type)} ${v.cname} = ${this.zero(v.type)};`).join(' ');
        return `({ ${decls} ${this.expr(e.field.def)}; })`;
      }
      case 'scoped': {
        const decls = (e.locals || []).map((v) => `${this.ctype(v.type)} ${v.cname} = ${this.zero(v.type)};`).join(' ');
        return `({ ${decls} ${this.expr(e.e)}; })`;
      }
      case 'list': {
        const lt = this.sname(e.t);
        if (!e.items.length) return `${lt}_new(0)`;
        const l = this.fresh('_l');
        const sets = e.items.map((item, i) => `${l}->items[${i}] = ${this.expr(item)};`).join(' ');
        return `({ ${lt} *${l} = ${lt}_new(${e.items.length}); ${sets} ${l}->len = ${e.items.length}; ${l}; })`;
      }
      case 'map': {
        const mt = this.sname(e.t);
        if (!e.keys.length) return `${mt}_new()`;
        const m = this.fresh('_m');
        const sets = e.keys.map((k, i) => `${mt}_set(${m}, ${this.expr(k)}, ${this.expr(e.vals[i])});`).join(' ');
        return `({ ${mt} *${m} = ${mt}_new(); ${sets} ${m}; })`;
      }
      case 'comp': {
        const lt = this.sname(e.t);
        const lines = [];
        lines.push(`${e.result} = ${lt}_new(0);`);
        const add = `${lt}_add(${e.result}, ${this.expr(e.e)});`;
        const body = e.cond ? [`if (${this.expr(e.cond)}) ${add}`] : [add];
        this.loopHead(e.head, body, lines, '');
        return `({ ${lines.join(' ')} ${e.result}; })`;
      }
      case 'list_range': {
        const l = this.fresh('_l');
        const v = this.fresh('_v');
        const lines = [`${this.sname(e.t)} *${l} = ${this.sname(e.t)}_new(0);`, `${this.ctype(e.range.t)} ${v};`];
        this.loopHead({ k: 'for_range', v, range: e.range, t: e.range.t }, [`${this.sname(e.t)}_add(${l}, ${v});`], lines, '');
        return `({ ${lines.join(' ')} ${l}; })`;
      }
      case 'ask': {
        const has = e.prompt ? 'true' : 'false';
        const prompt = e.prompt ? this.asText(e.prompt) : 'ANV_TEXT("", 0, true)';
        return `anv_prompt(${prompt}, ${has}, ${e.line || 0})`;
      }
      case 'random': {
        const r = e.range;
        const from = this.expr(r.from);
        const to = this.expr(r.to);
        if (prune(e.t).k === 'float') {
          return r.kind === 'down to' ? `anv_rand_float(${to}, ${from})` : `anv_rand_float(${from}, ${to})`;
        }
        if (r.kind === 'until') return `anv_rand_int(${from}, (${to}) - 1, ${e.line || 0})`;
        if (r.kind === 'down to') return `anv_rand_int(${to}, ${from}, ${e.line || 0})`;
        return `anv_rand_int(${from}, ${to}, ${e.line || 0})`;
      }
      case 'random_from': return `${this.sname(e.list.t)}_random(${this.expr(e.list)}, ${e.line || 0})`;
      case 'random_char': {
        const t = this.fresh('_t');
        return `({ AnvText ${t} = ${this.expr(e.text)}; int64_t _n = anv_text_len(${t}); if (_n == 0) anv_crash(${e.line || 0}, "random can't pick from empty text"); anv_text_at(${t}, anv_rand_int(0, _n - 1, ${e.line || 0}), ${e.line || 0}); })`;
      }
      case 'in_range': {
        const r = e.range;
        const ct = this.ctype(e.x.t);
        const [x, lo, hi] = ['_x', '_lo', '_hi'].map((n) => this.fresh(n));
        const incl = r.kind === 'to';
        const head = `${ct} ${x} = ${this.expr(e.x)}; ${ct} ${lo} = ${this.expr(r.from)}; ${ct} ${hi} = ${this.expr(r.to)};`;
        const up = `${x} >= ${lo} && ${x} ${incl ? '<=' : '<'} ${hi}`;
        if (!r.step) return `({ ${head} ${up}; })`;
        const st = this.fresh('_st');
        const down = `${x} <= ${lo} && ${x} ${incl ? '>=' : '>'} ${hi}`;
        if (prune(e.x.t).k === 'int') {
          return `({ ${head} int64_t ${st} = ${this.expr(r.step)}; ${st} > 0 ? (${up}) && ((uint64_t)${x} - (uint64_t)${lo}) % (uint64_t)${st} == 0 : ${st} < 0 && (${down}) && ((uint64_t)${lo} - (uint64_t)${x}) % ((uint64_t)0 - (uint64_t)${st}) == 0; })`;
        }
        return `({ ${head} double ${st} = ${this.expr(r.step)}; ${st} > 0 ? (${up}) : ${st} < 0 && (${down}); })`;
      }
      case 'bi': return this.builtin(e);
      case 'print': return this.print(e);
      case 'unwrap':
        return `ANV_NN(${this.expr(e.e)}, ${e.line || 0}, ${cString(`expected \`${show(e.t)}\`, found \`none\``).c})`;
      case 'variant': {
        const v = e.variant;
        if (!v.fields.length) return `(&${e.info.cname}_${v.tag})`;
        const p = this.fresh('_p');
        const atomic = v.fields.every((f) => pointerFree(f.type));
        const sets = v.fields.map((f, i) => `${p}->u.v${v.tag}.${f.cname} = ${this.expr(e.args[i])};`).join(' ');
        return `({ ${e.info.cname} *${p} = ${atomic ? 'anv_alloc_atomic' : 'anv_alloc'}(sizeof(${e.info.cname})); ${p}->tag = ${v.tag}; ${sets} ${p}; })`;
      }
      case 'tag_is': return `(${this.expr(e.e)}->tag == ${e.tag})`;
      case 'payload': return `(${this.expr(e.e)}->u.v${e.variant.tag}.${e.field.cname})`;
      case 'bind': return `(${e.v} = ${this.expr(e.e)}, true)`;
      case 'let_in': return `(${e.v} = ${this.expr(e.value)}, ${this.expr(e.body)})`;
      case 'match_val': {
        const r = this.fresh('_r');
        const parts = [`${e.temp} = ${this.expr(e.subject)};`, `${this.ctype(e.t)} ${r};`];
        e.arms.forEach((a, i) => parts.push(`${i ? 'else ' : ''}if (${this.expr(a.test)}) ${r} = ${this.expr(a.value)};`));
        parts.push(`else anv_crash(${e.line || 0}, "no arm of this match covers the value");`);
        return `({ ${parts.join(' ')} ${r}; })`;
      }
      case 'hof': return this.hof(e);
      case 'error':
        throw new Error('codegen: reached an expression with an error');
      default:
        throw new Error('codegen: unknown expression ' + e.k);
    }
  }

  /** the value as text: itself if it already is, else shown */
  asText(e) {
    if (prune(e.t).k === 'text') return this.expr(e);
    return this.expr({ k: 'show', e, t: TEXT });
  }

  /** print(...): every argument is evaluated before any output, like a call */
  print(e) {
    const pre = [];
    const simple = (v) => ['local', 'global', 'int', 'float', 'bool', 'text'].includes(v.k);
    const val = (v) => {
      const c = this.expr(v);
      if (simple(v)) return c;
      const tmp = this.fresh('_v');
      pre.push(`${this.ctype(v.t)} ${tmp} = ${c};`);
      return tmp;
    };
    const cs = e.values.map(val);
    const end = e.end ? val(e.end) : null;
    const out = [...pre];
    cs.forEach((c, i) => {
      if (i) out.push(`anv_sb_char(&anv_out, ' ');`);
      out.push(this.showInto('&anv_out', e.values[i].t, c, false) + ';');
    });
    out.push(end ? `anv_sb_text(&anv_out, ${end}); anv_out_maybe_flush();` : 'anv_out_line_end();');
    return `({ ${out.join(' ')} })`;
  }

  /** a collection function with its lambda inlined into one loop */
  hof(e) {
    const src = e.src;
    const op = e.op;
    const lines = [];
    const item = op === 'fold' ? e.params[1] : e.params[0];
    const coll = e.temps.coll;
    let head;
    if (src.kind === 'range') head = { k: 'for_range', v: item, range: src.range, t: src.range.t };
    else if (src.kind === 'list') {
      lines.push(`${coll} = ${this.expr(src.ir)};`);
      head = { k: 'for_list', coll: { k: 'local', name: coll, t: src.t }, collTemp: coll, idxTemp: e.temps.idx, idx: null, item };
    } else head = { k: 'for_text', coll: src.ir, collTemp: coll, posTemp: e.temps.pos, idx: null, ch: item };
    const loop = (body) => this.loopHead(head, body, lines, '');
    const body = () => this.expr(e.body);
    const result = (r) => `({ ${lines.join(' ')} ${r}; })`;
    switch (op) {
      case 'map': {
        const L = this.sname(e.t);
        lines.push(`${e.out} = ${L}_new(${src.kind === 'list' ? `${coll}->len` : 0});`);
        loop([`${L}_add(${e.out}, ${body()});`]);
        return result(e.out);
      }
      case 'find':
        lines.push(`${e.out} = ${this.zero(e.t)};`);
        loop([`if (${body()}) { ${e.out} = (${this.ctype(e.t)}){true, ${item}}; break; }`]);
        return result(e.out);
      case 'filter': {
        const L = this.sname(e.t);
        lines.push(`${e.out} = ${L}_new(0);`);
        loop([`if (${body()}) ${L}_add(${e.out}, ${item});`]);
        return result(e.out);
      }
      case 'any':
        lines.push(`${e.out} = false;`);
        loop([`if (${body()}) { ${e.out} = true; break; }`]);
        return result(e.out);
      case 'all':
        lines.push(`${e.out} = true;`);
        loop([`if (!${body()}) { ${e.out} = false; break; }`]);
        return result(e.out);
      case 'count':
        lines.push(`${e.out} = 0;`);
        loop([`if (${body()}) ${e.out}++;`]);
        return result(e.out);
      case 'find_index': {
        const k = this.fresh('_k');
        lines.push(`${e.out} = -1; int64_t ${k} = 0;`);
        loop([`if (${body()}) { ${e.out} = ${k}; break; }`, `${k}++;`]);
        return result(e.out);
      }
      case 'each':
        loop([`${body()};`]);
        return `({ ${lines.join(' ')} })`;
      case 'fold':
        lines.push(`${e.params[0]} = ${this.expr(e.init)};`);
        loop([`${e.params[0]} = ${body()};`]);
        return result(e.params[0]);
      case 'sort_by': {
        const L = this.sname(e.t);
        const K = this.ctype(e.keyT);
        const [n, keys, ord, r, i] = ['_n', '_keys', '_ord', '_r', '_i'].map((x) => this.fresh(x));
        const alloc = pointerFree(e.keyT) ? 'anv_alloc_atomic' : 'anv_alloc';
        lines.push(`int64_t ${n} = ${coll}->len; ${K} *${keys} = ${alloc}((size_t)(${n} + 1) * sizeof(${K}));`);
        loop([`${keys}[${e.temps.idx}] = ${body()};`]);
        lines.push(`int64_t *${ord} = ${this.argsort(e.keyT)}(${keys}, ${n}); ${L} *${r} = ${L}_new(${n});`);
        lines.push(`for (int64_t ${i} = 0; ${i} < ${n}; ${i}++) ${r}->items[${i}] = ${coll}->items[${ord}[${i}]];`);
        lines.push(`${r}->len = ${n};`);
        return result(r);
      }
      case 'min_by':
      case 'max_by': {
        const K = this.ctype(e.keyT);
        const [bk, best, k] = ['_bk', '_best', '_key'].map((x) => this.fresh(x));
        lines.push(`if (${coll}->len == 0) anv_crash(${e.line || 0}, "${op}() of an empty list");`);
        lines.push(`${K} ${bk} = ${this.zero(e.keyT)}; ${this.ctype(e.t)} ${best} = ${this.zero(e.t)};`);
        const better = op === 'min_by' ? this.lessC(e.keyT, k, bk) : this.lessC(e.keyT, bk, k);
        loop([`${K} ${k} = ${body()};`, `if (${e.temps.idx} == 0 || ${better}) { ${bk} = ${k}; ${best} = ${item}; }`]);
        return result(best);
      }
    }
    throw new Error('codegen: unknown collection function ' + op);
  }

  /** a stable merge sort of indexes by key, one per key type */
  argsort(t) {
    t = this.use(t);
    const m = mangle(t);
    if (!this.argsorts.has(m)) this.argsorts.set(m, t);
    return `anv_argsort_${m}`;
  }

  argsortSupport(m, t) {
    const K = this.ctype(t);
    const less = (a, b) => this.lessC(t, a, b);
    return `static int64_t *anv_argsort_${m}(${K} *keys, int64_t n) {
  int64_t *ord = anv_alloc_atomic((size_t)(n + 1) * sizeof(int64_t));
  int64_t *tmp = anv_alloc_atomic((size_t)(n + 1) * sizeof(int64_t));
  for (int64_t i = 0; i < n; i++) ord[i] = i;
  for (int64_t w = 1; w < n; w *= 2) {
    for (int64_t lo = 0; lo + w < n; lo += 2 * w) {
      int64_t mid = lo + w, hi = lo + 2 * w < n ? lo + 2 * w : n;
      int64_t i = lo, j = mid, k = lo;
      while (i < mid && j < hi) tmp[k++] = ${less('keys[ord[j]]', 'keys[ord[i]]')} ? ord[j++] : ord[i++];
      while (i < mid) tmp[k++] = ord[i++];
      while (j < hi) tmp[k++] = ord[j++];
      memcpy(ord + lo, tmp + lo, (size_t)(hi - lo) * sizeof(int64_t));
    }
  }
  return ord;
}`;
  }

  objRef(obj, line, fieldName) {
    if (obj.k === 'me') return 'me';
    return this.notNone(obj, this.expr(obj), line, `cannot read field \`${fieldName}\` of \`none\``);
  }

  /** C for `obj` (already generated as `c`), checked against none where that is possible */
  notNone(obj, c, line, message) {
    const t = prune(obj.t);
    if (obj.k === 'me' || t.k !== 'thing') return c;
    if (t.nullable) return `ANV_NN(${c}, ${line || 0}, ${cString(message).c})`;
    // a global can be read by a function before its declaration has run
    if (obj.k === 'global') return `ANV_NN(${c}, ${line || 0}, ${cString(`\`${obj.name.slice(2)}\` is used before its declaration has run`).c})`;
    return c;
  }

  interp(e) {
    const sb = this.fresh('_sb');
    const parts = [];
    let size = 16;
    for (const part of e.parts) {
      if (part.lit !== undefined) {
        const s = cString(part.lit);
        size += s.len;
        parts.push(`anv_sb_add(&${sb}, ${s.c}, ${s.len});${s.ascii ? '' : ` ${sb}.ascii = false;`}`);
        continue;
      }
      size += 8;
      const t = settle(part.e.t);
      const v = this.expr(part.e);
      if (part.spec) {
        const spec = cString(part.spec).c;
        if (t.k === 'int') parts.push(`anv_sb_fmt_int(&${sb}, ${v}, ${spec});`);
        else if (t.k === 'float') parts.push(`anv_sb_fmt_float(&${sb}, ${v}, ${spec});`);
        else parts.push(`anv_sb_fmt_text(&${sb}, ${this.asText(part.e)}, ${spec});`);
      } else {
        parts.push(this.showInto('&' + sb, t, v, false) + ';');
      }
    }
    return `({ AnvSB ${sb}; anv_sb_init(&${sb}, ${Math.min(size, 256)}); ${parts.join(' ')} anv_sb_done(&${sb}); })`;
  }

  arith(e) {
    const a = this.expr(e.a);
    const b = this.expr(e.b);
    const line = e.line || 0;
    if (prune(e.t).k === 'int') {
      if ((e.op === '//' || e.op === '%') && e.b.k === 'int' && e.b.v > 0n && (e.b.v & (e.b.v - 1n)) === 0n) {
        const shift = e.b.v.toString(2).length - 1;
        return e.op === '//' ? `(${a} >> ${shift})` : `(${a} & INT64_C(${e.b.v - 1n}))`;
      }
      switch (e.op) {
        case '+': return `anv_add(${a}, ${b}, ${line})`;
        case '-': return `anv_sub(${a}, ${b}, ${line})`;
        case '*': return `anv_mul(${a}, ${b}, ${line})`;
        case '//': return `anv_idiv(${a}, ${b}, ${line})`;
        case '%': return `anv_mod(${a}, ${b}, ${line})`;
        case '^': return `anv_ipow(${a}, ${b}, ${line})`;
      }
    } else {
      switch (e.op) {
        case '+': return `(${a} + ${b})`;
        case '-': return `(${a} - ${b})`;
        case '*': return `(${a} * ${b})`;
        case '/': return `anv_fdiv(${a}, ${b}, ${line})`;
        case '//': return `anv_ffloordiv(${a}, ${b}, ${line})`;
        case '%': return `anv_fmod(${a}, ${b}, ${line})`;
        case '^': return `pow(${a}, ${b})`;
      }
    }
    throw new Error('codegen: bad arithmetic ' + e.op);
  }

  cmp(e) {
    const t = settle(e.a.t);
    const a = this.expr(e.a);
    const b = this.expr(e.b);
    if (e.op === '==' || e.op === '!=') {
      const eq = this.eqC(t, a, b);
      return e.op === '==' ? eq : `(!${eq})`;
    }
    if (t.k === 'int' || t.k === 'float' || t.k === 'bool') return `(${a} ${e.op} ${b})`;
    return `(${this.cmpC(t, a, b)} ${e.op} 0)`;
  }

  construct(e) {
    const info = e.info;
    const p = this.fresh('_p');
    const atomic = info.fields.every((f) => pointerFree(f.type));
    const sets = info.fields.map((f, i) => `${p}->${f.cname} = ${this.expr(e.args[i])};`).join(' ');
    return `({ ${info.cname} *${p} = ${atomic ? 'anv_alloc_atomic' : 'anv_alloc'}(sizeof(${info.cname})); ${sets} ${p}; })`;
  }

  builtin(e) {
    const a = e.args.map((x) => this.expr(x));
    const line = e.line || 0;
    const op = e.op;
    const list = () => this.sname(e.args[0].t);
    switch (op) {
      case 'text.len': return `anv_text_len(${a[0]})`;
      case 'text.upper': case 'text.lower': case 'text.trim': case 'text.reversed': case 'text.capitalize':
      case 'text.chars': case 'text.lines': case 'text.words': case 'text.is_number':
        return `anv_${op.replace('.', '_')}(${a[0]})`;
      case 'text.is_empty': return `(ANV_LEN(${a[0]}) == 0)`;
      case 'text.split': return `anv_text_split(${a[0]}, ${a[1]}, ${line})`;
      case 'text.contains': case 'text.starts_with': case 'text.ends_with': case 'text.find': case 'text.count':
        return `anv_${op.replace('.', '_')}(${a[0]}, ${a[1]})`;
      case 'text.replace': return `anv_text_replace(${a[0]}, ${a[1]}, ${a[2]})`;
      case 'text.repeat': return `anv_text_repeat(${a[0]}, ${a[1]}, ${line})`;

      case 'list.len': return `(${a[0]})->len`;
      case 'list.is_empty': return `((${a[0]})->len == 0)`;
      case 'list.add': return `${list()}_add(${a[0]}, ${a[1]})`;
      case 'list.insert': return `${list()}_insert(${a[0]}, ${a[1]}, ${a[2]})`;
      case 'list.pop': case 'list.first': case 'list.last': case 'list.sum': case 'list.min': case 'list.max':
        return `${list()}_${op.slice(5)}(${a[0]}, ${line})`;
      case 'list.pop_at': return `${list()}_pop_at(${a[0]}, ${a[1]}, ${line})`;
      case 'list.remove': case 'list.contains': case 'list.index_of': case 'list.count': case 'list.add_all': case 'list.concat':
        return `${list()}_${op.slice(5)}(${a[0]}, ${a[1]})`;
      case 'list.clear': case 'list.reverse': case 'list.shuffle': case 'list.sort': case 'list.sorted': case 'list.reversed': case 'list.copy':
        return `${list()}_${op.slice(5)}(${a[0]})`;
      case 'list.repeat': return `${list()}_repeat(${a[0]}, ${a[1]}, ${line})`;
      case 'list.join': return `anv_text_join(${a[0]}, ${a[1]})`;

      case 'map.len': return `(${a[0]})->len`;
      case 'map.is_empty': return `((${a[0]})->len == 0)`;
      case 'map.get': return `${list()}_get_or(${a[0]}, ${a[1]}, ${a[2]})`;
      case 'map.remove': case 'map.contains': return `${list()}_${op.slice(4)}(${a[0]}, ${a[1]})`;
      case 'map.keys': case 'map.values': case 'map.clear': case 'map.copy': return `${list()}_${op.slice(4)}(${a[0]})`;

      case 'abs': return prune(e.t).k === 'int' ? `anv_abs_i(${a[0]}, ${line})` : `fabs(${a[0]})`;
      case 'min':
      case 'max': {
        const t = settle(e.t);
        if (t.k === 'int' || t.k === 'float') {
          const fn = `anv_${op}_${t.k === 'int' ? 'i' : 'f'}`;
          return a.slice(1).reduce((acc, x) => `${fn}(${acc}, ${x})`, a[0]);
        }
        const ct = this.ctype(t);
        return a.slice(1).reduce((acc, x) => {
          const p = this.fresh('_x');
          const q = this.fresh('_y');
          const better = op === 'min' ? this.lessC(t, q, p) : this.lessC(t, p, q);
          return `({ ${ct} ${p} = ${acc}; ${ct} ${q} = ${x}; ${better} ? ${q} : ${p}; })`;
        }, a[0]);
      }
      case 'round': return `anv_float_to_int(round(${a[0]}), ${line}, "round")`;
      case 'round.digits': return `anv_round_digits(${a[0]}, ${a[1]})`;
      case 'floor': case 'ceil': return `anv_float_to_int(${op}(${a[0]}), ${line}, "round")`;
      case 'math.sqrt': return `anv_sqrt(${a[0]}, ${line})`;
      case 'math.log': case 'math.log10': case 'math.log2': return `anv_log(${a[0]}, ${op.slice(5)}, ${line})`;
      case 'math.sin': case 'math.cos': case 'math.tan': case 'math.asin': case 'math.acos': case 'math.atan': case 'math.exp':
        return `${op.slice(5)}(${a[0]})`;
      case 'math.atan2': return `atan2(${a[0]}, ${a[1]})`;
      case 'int.float': return `anv_float_to_int(${a[0]}, ${line}, "convert")`;
      case 'int.text': return `anv_int_of_text(${a[0]}, ${line})`;
      case 'int.bool': return `((int64_t)${a[0]})`;
      case 'float.text': return `anv_float_of_text(${a[0]}, ${line})`;
      case 'bool.text': return `anv_bool_of_text(${a[0]}, ${line})`;
      case 'char': return `anv_char(${a[0]}, ${line})`;
      case 'code': return `anv_code(${a[0]}, ${line})`;
      case 'hex': return `anv_hex(${a[0]})`;
      case 'bin': return `anv_bin(${a[0]})`;
      case 'time': return 'anv_time()';
      case 'now': return 'anv_now()';
      case 'shell': return `anv_shell(${a[0]}, ${line})`;
      case 'format_time': return `anv_format_time(${a[0]}, ${a[1]})`;
      case 'input_lines': return 'anv_input_lines()';
      case 'fail': {
        const m = this.fresh('_m');
        return `({ AnvText ${m} = ${a[0]}; anv_crash(${line}, "%.*s", (int)ANV_LEN(${m}), ${m}.p); })`;
      }
      case 'env': {
        const v = this.fresh('_v');
        const O = this.ctype(e.t);
        return `({ const char *${v} = getenv(anv_cstr(${a[0]})); ${v} ? (${O}){true, anv_text_from_cstr(${v})} : (${O}){0}; })`;
      }
      case 'clamp': {
        const T = this.ctype(e.t);
        const [x, lo, hi] = ['_x', '_lo', '_hi'].map((n) => this.fresh(n));
        return `({ ${T} ${x} = ${a[0]}, ${lo} = ${a[1]}, ${hi} = ${a[2]}; ${x} < ${lo} ? ${lo} : ${x} > ${hi} ? ${hi} : ${x}; })`;
      }
      case 'text.parse_int':
      case 'text.parse_float': {
        const isInt = op === 'text.parse_int';
        const v = this.fresh('_v');
        const O = this.ctype(e.t);
        return `({ ${isInt ? 'int64_t' : 'double'} ${v}; anv_parse_${isInt ? 'int' : 'float'}(${a[0]}, &${v}) ? (${O}){true, ${v}} : (${O}){0}; })`;
      }
      case 'map.get_opt': {
        const M = this.sname(e.args[0].t);
        const [mv, ev] = ['_m', '_e'].map((n) => this.fresh(n));
        const O = this.ctype(e.t);
        return `({ ${M} *${mv} = ${a[0]}; int64_t ${ev} = ${M}_find(${mv}, ${a[1]}); ${ev} < 0 ? (${O}){0} : (${O}){true, ${mv}->vals[${ev}]}; })`;
      }
      case 'set.add': return `${this.sname(e.args[0].t)}_set(${a[0]}, ${a[1]}, true)`;
      case 'set.union':
      case 'set.intersect':
      case 'set.minus': return `set_${op.slice(4)}_${mangle(e.args[0].t)}(${a[0]}, ${a[1]})`;
      case 'list.unique': return `${this.sname(e.args[0].t)}_unique(${a[0]})`;
      case 'zip': {
        const [x, y, r, n, i] = ['_x', '_y', '_r', '_n', '_i'].map((v) => this.fresh(v));
        const LX = this.sname(e.args[0].t);
        const LY = this.sname(e.args[1].t);
        const LR = this.sname(e.t);
        const T = this.ctype(prune(e.t).of);
        return `({ ${LX} *${x} = ${a[0]}; ${LY} *${y} = ${a[1]}; int64_t ${n} = ${x}->len < ${y}->len ? ${x}->len : ${y}->len; ${LR} *${r} = ${LR}_new(${n}); for (int64_t ${i} = 0; ${i} < ${n}; ${i}++) ${r}->items[${i}] = (${T}){${x}->items[${i}], ${y}->items[${i}]}; ${r}->len = ${n}; ${r}; })`;
      }
      case 'sleep': return `anv_wait(${a[0]})`;
      case 'exit': return `anv_exit((int)${a[0]})`;
      case 'args': return 'anv_args()';
      case 'read_file': return `anv_read_file(${a[0]}, ${line})`;
      case 'write_file': return `anv_write_file(${a[0]}, ${a[1]}, false, ${line})`;
      case 'append_file': return `anv_write_file(${a[0]}, ${a[1]}, true, ${line})`;
      case 'file_exists': return `anv_file_exists(${a[0]})`;
      case 'clear_screen': return 'anv_clear_screen()';
      case 'hide_cursor': return 'anv_cursor(false)';
      case 'show_cursor': return 'anv_cursor(true)';
      case 'move_cursor': return `anv_move_cursor(${a[0]}, ${a[1]})`;
      case 'terminal_width': return 'anv_terminal_size(true)';
      case 'terminal_height': return 'anv_terminal_size(false)';
      case 'key_pressed': return 'anv_key_pressed()';
      case 'seed_random': return `anv_seed_random(${a[0]})`;
      case 'ansi': return `anv_text_ansi(${this.asText(e.args[0])}, "${e.code}", "${e.reset}")`;
    }
    throw new Error('codegen: unknown builtin ' + op);
  }

  // ---- statements ----

  block(stmts, out, ind) {
    for (const s of stmts) this.stmt(s, out, ind);
  }

  stmt(s, out, ind) {
    const I = ind;
    const line = s.line || 0;
    switch (s.k) {
      case 'expr':
        out.push(`${I}${this.expr(s.e)};`);
        return;
      case 'assign': {
        if (s.locals && s.locals.length) {
          out.push(`${I}{`);
          for (const v of s.locals) out.push(`${I}  ${this.ctype(v.type)} ${v.cname} = ${this.zero(v.type)};`);
          out.push(`${I}  ${s.target.name} = ${this.expr(s.e)};`);
          out.push(`${I}}`);
          return;
        }
        out.push(`${I}${s.target.name} = ${this.expr(s.e)};`);
        return;
      }
      case 'set_index':
        out.push(`${I}${this.sname(s.obj.t)}_set(${this.expr(s.obj)}, ${this.expr(s.idx)}, ${this.expr(s.e)}, ${line});`);
        return;
      case 'set_key':
        out.push(`${I}${this.sname(s.obj.t)}_set(${this.expr(s.obj)}, ${this.expr(s.key)}, ${this.expr(s.e)});`);
        return;
      case 'set_field':
        out.push(`${I}${this.objRef(s.obj, line, s.field.name)}->${s.field.cname} = ${this.expr(s.e)};`);
        return;
      case 'update':
        this.update(s, out, I);
        return;
      case 'if': {
        s.branches.forEach((b, i) => {
          out.push(`${I}${i ? '} else if' : 'if'} (${this.expr(b.c)}) {`);
          this.block(b.body, out, I + '  ');
        });
        if (s.else && s.else.length) {
          out.push(`${I}} else {`);
          this.block(s.else, out, I + '  ');
        }
        out.push(`${I}}`);
        return;
      }
      case 'while':
        out.push(`${I}while (${this.expr(s.c)}) {`);
        this.block(s.body, out, I + '  ');
        out.push(`${I}}`);
        return;
      case 'forever':
        out.push(`${I}for (;;) {`);
        this.block(s.body, out, I + '  ');
        out.push(`${I}}`);
        return;
      case 'for_range':
      case 'for_list':
      case 'for_text':
      case 'for_map': {
        const body = [];
        this.block(s.body, body, I + '    ');
        this.loopHead(s, body, out, I);
        return;
      }
      case 'break':
        out.push(`${I}break;`);
        return;
      case 'skip':
        out.push(`${I}continue;`);
        return;
      case 'give':
        out.push(s.e ? `${I}return ${this.expr(s.e)};` : `${I}return;`);
        return;
      case 'check': {
        const cond = cString(s.text).c;
        const msg = s.msg ? this.asText(s.msg) : 'ANV_TEXT("", 0, true)';
        out.push(`${I}if (ANV_UNLIKELY(!${this.expr(s.c)})) anv_crash_check(${line}, ${cond}, ${msg}, ${s.msg ? 'true' : 'false'});`);
        return;
      }
      default:
        throw new Error('codegen: unknown statement ' + s.k);
    }
  }

  update(s, out, I) {
    const tgt = s.target;
    if (tgt.k === 'local' || tgt.k === 'global') {
      this.cur.push(tgt.name);
      out.push(`${I}${tgt.name} = ${this.expr(s.e)};`);
      this.cur.pop();
      return;
    }
    const o = this.fresh('_o');
    if (tgt.k === 'index') {
      const lt = this.sname(tgt.obj.t);
      const i = this.fresh('_i');
      out.push(`${I}{ ${lt} *${o} = ${this.expr(tgt.obj)}; int64_t ${i} = ${lt}_idx(${o}, ${this.expr(tgt.idx)}, ${tgt.line || 0});`);
      this.cur.push(`${o}->items[${i}]`);
      out.push(`${I}  ${o}->items[${i}] = ${this.expr(s.e)}; }`);
      this.cur.pop();
      return;
    }
    if (tgt.k === 'key') {
      const mt = this.sname(tgt.obj.t);
      const k = this.fresh('_k');
      out.push(`${I}{ ${mt} *${o} = ${this.expr(tgt.obj)}; ${this.ctype(prune(tgt.obj.t).key)} ${k} = ${this.expr(tgt.key)};`);
      this.cur.push(`${mt}_get(${o}, ${k}, ${tgt.line || 0})`);
      out.push(`${I}  ${mt}_set(${o}, ${k}, ${this.expr(s.e)}); }`);
      this.cur.pop();
      return;
    }
    if (tgt.k === 'field') {
      const ct = this.ctype(tgt.obj.t);
      out.push(`${I}{ ${ct} ${o} = ${this.objRef(tgt.obj, tgt.line, tgt.field.name)};`);
      this.cur.push(`${o}->${tgt.field.cname}`);
      out.push(`${I}  ${o}->${tgt.field.cname} = ${this.expr(s.e)}; }`);
      this.cur.pop();
      return;
    }
    throw new Error('codegen: bad update target ' + tgt.k);
  }

  /** a loop over a range, list, text or map around `body` (an array of C lines) */
  loopHead(h, body, out, I) {
    const flat = I === '';
    const push = (text) => out.push(flat ? text : I + text);
    switch (h.k) {
      case 'for_range': {
        const r = h.range;
        const isFloat = prune(h.t).k === 'float';
        const [from, to, step, n, c] = ['_from', '_to', '_step', '_n', '_c'].map((x) => this.fresh(x));
        const T = isFloat ? 'double' : 'int64_t';
        const incl = r.kind === 'to';
        // the sign of the step, when it is written as a literal
        const known = !r.step ? 1 : r.step.k === 'int' || r.step.k === 'float' ? Math.sign(Number(r.step.v)) : 0;
        push(`{ ${T} ${from} = ${this.expr(r.from)}; ${T} ${to} = ${this.expr(r.to)}; ${T} ${step} = ${r.step ? this.expr(r.step) : isFloat ? '1.0' : '1'};`);
        if (!known) push(`  if (ANV_UNLIKELY(${step} == 0)) anv_crash(${r.line || 0}, "range step cannot be zero");`);
        let up;
        let down;
        if (isFloat) {
          up = incl ? `${to} >= ${from} ? (uint64_t)(floor((${to} - ${from}) / ${step} + 1e-9) + 1) : 0` : `${to} > ${from} ? (uint64_t)ceil((${to} - ${from}) / ${step} - 1e-9) : 0`;
          down = incl ? `${from} >= ${to} ? (uint64_t)(floor((${from} - ${to}) / -${step} + 1e-9) + 1) : 0` : `${from} > ${to} ? (uint64_t)ceil((${from} - ${to}) / -${step} - 1e-9) : 0`;
        } else {
          const us = `(uint64_t)${step}`;
          const neg = `((uint64_t)0 - (uint64_t)${step})`;
          up = incl ? `${to} >= ${from} ? ((uint64_t)${to} - (uint64_t)${from}) / ${us} + 1 : 0` : `${to} > ${from} ? ((uint64_t)${to} - (uint64_t)${from} - 1) / ${us} + 1 : 0`;
          down = incl ? `${from} >= ${to} ? ((uint64_t)${from} - (uint64_t)${to}) / ${neg} + 1 : 0` : `${from} > ${to} ? ((uint64_t)${from} - (uint64_t)${to} - 1) / ${neg} + 1 : 0`;
        }
        if (known > 0) push(`  uint64_t ${n} = ${up};`);
        else if (known < 0) push(`  uint64_t ${n} = ${down};`);
        else push(`  uint64_t ${n} = ${step} > 0 ? (${up}) : (${down});`);
        push(`  for (uint64_t ${c} = 0; ${c} < ${n}; ${c}++) {`);
        if (isFloat) push(`    ${h.v} = ${from} + (double)${c} * ${step};`);
        else push(`    ${h.v} = (int64_t)((uint64_t)${from} + ${c} * (uint64_t)${step});`);
        for (const l of body) out.push(l);
        push('  }');
        push('}');
        return;
      }
      case 'for_list': {
        push(`${h.collTemp} = ${this.expr(h.coll)};`);
        push(`for (${h.idxTemp} = 0; ${h.idxTemp} < ${h.collTemp}->len; ${h.idxTemp}++) {`);
        push(`  ${h.item} = ${h.collTemp}->items[${h.idxTemp}];`);
        if (h.idx) push(`  ${h.idx} = ${h.idxTemp};`);
        for (const l of body) out.push(l);
        push('}');
        return;
      }
      case 'for_text': {
        push(`${h.collTemp} = ${this.expr(h.coll)}; ${h.posTemp} = 0;${h.idx ? ` ${h.idx} = -1;` : ''}`);
        push(`while (${h.posTemp} < ANV_LEN(${h.collTemp})) {`);
        push(`  ${h.ch} = anv_text_next_char(${h.collTemp}, &${h.posTemp});`);
        if (h.idx) push(`  ${h.idx}++;`);
        for (const l of body) out.push(l);
        push('}');
        return;
      }
      case 'for_map': {
        push(`${h.collTemp} = ${this.expr(h.coll)};`);
        push(`for (${h.idxTemp} = 0; ${h.idxTemp} < ${h.collTemp}->used; ${h.idxTemp}++) {`);
        push(`  if (!${h.collTemp}->hashes[${h.idxTemp}]) continue;`);
        push(`  ${h.key} = ${h.collTemp}->keys[${h.idxTemp}];`);
        if (h.val) push(`  ${h.val} = ${h.collTemp}->vals[${h.idxTemp}];`);
        for (const l of body) out.push(l);
        push('}');
        return;
      }
    }
    throw new Error('codegen: bad loop ' + h.k);
  }

  // ---- functions ----

  signature(inst) {
    const params = [];
    if (inst.thing) params.push(`${inst.thing.cname} *me`);
    for (const p of inst.params) params.push(`${this.ctype(p.type)} ${p.cname}`);
    return `static ${this.ctype(inst.ret)} ${inst.cname}(${params.join(', ') || 'void'})`;
  }

  lambdaSignature(lam) {
    const params = lam.params.map((p) => `, ${this.ctype(p.type)} ${p.cname}`).join('');
    return `static ${this.ctype(lam.ret)} ${lam.cname}(void *env_${params})`;
  }

  lambdaFunction(lam, sig) {
    const out = [`${sig} {`];
    if (lam.captures.length || lam.self) out.push(`  Env_${lam.cname} *env = env_;`);
    else out.push('  (void)env_;');
    for (const c of lam.captures) out.push(`  ${this.ctype(c.t)} ${c.to} = env->${c.to};`);
    if (lam.self) out.push(`  ${this.ctype(lam.self)} me = env->me;`);
    this.locals(lam.locals, out, '  ');
    const body = this.expr(lam.body);
    out.push(prune(lam.ret).k === 'nothing' ? `  ${body};` : `  return ${body};`);
    out.push('}');
    return out.join('\n');
  }

  locals(vars, out, I) {
    for (const v of vars) out.push(`${I}${this.ctype(v.type)} ${v.cname} = ${this.zero(v.type)};`);
  }

  function(inst) {
    const out = [];
    out.push(`${this.signature(inst)} {`);
    const body = [];
    this.block(inst.body, body, '  ');
    this.locals(inst.locals, out, '  ');
    out.push(...body);
    if (prune(inst.ret).k !== 'nothing') out.push('  __builtin_unreachable();');
    out.push('}');
    return out.join('\n');
  }

  // ---- per-type support code ----

  typeDecls() {
    const forward = [];
    const byValue = []; // tuples and optionals: complete before anything holds them
    const structs = [];
    const protos = [];
    const bodies = [];
    for (const [m, t] of this.types) {
      if (t.k === 'thing') {
        const info = t.info;
        forward.push(`typedef struct ${info.cname} ${info.cname};`);
        const fields = info.fields.map((f) => `  ${this.ctype(f.type)} ${f.cname};`);
        structs.push(`struct ${info.cname} {\n${fields.join('\n') || '  char _empty;'}\n};`);
        protos.push(`static bool eq_${m}(${info.cname} *a, ${info.cname} *b);`, `static void show_${m}(AnvSB *sb, ${info.cname} *v);`);
        bodies.push(this.thingSupport(m, info));
      } else if (t.k === 'tuple') {
        const T = this.ctype(t);
        forward.push(`typedef struct ${T} ${T};`);
        byValue.push(`struct ${T} { ${t.items.map((x, i) => `${this.ctype(x)} a${i};`).join(' ')} };`);
        protos.push(`static bool eq_${m}(${T} a, ${T} b);`, `static void show_${m}(AnvSB *sb, ${T} v);`);
        if (ordered(t)) protos.push(`static int cmp_${m}(${T} a, ${T} b);`);
        if (hashable(t)) protos.push(`static uint64_t hash_${m}(${T} v);`);
        bodies.push(this.tupleSupport(m, t));
      } else if (t.k === 'opt') {
        const T = this.ctype(t);
        forward.push(`typedef struct ${T} ${T};`);
        byValue.push(`struct ${T} { bool has; ${this.ctype(t.of)} v; };`);
        protos.push(`static bool eq_${m}(${T} a, ${T} b);`, `static void show_${m}(AnvSB *sb, ${T} v, bool quoted);`);
        bodies.push(this.optSupport(m, t));
      } else if (t.k === 'set') {
        protos.push(`static void show_${m}(AnvSB *sb, ${this.ctype(t)} v);`);
        bodies.push(this.setSupport(m, t));
      } else if (t.k === 'enum') {
        const info = t.info;
        forward.push(`typedef struct ${info.cname} ${info.cname};`);
        const withFields = info.variants.filter((v) => v.fields.length);
        const union = withFields.length
          ? ` union { ${withFields.map((v) => `struct { ${v.fields.map((f) => `${this.ctype(f.type)} ${f.cname};`).join(' ')} } v${v.tag};`).join(' ')} } u;`
          : '';
        structs.push(`struct ${info.cname} { int64_t tag;${union} };`);
        protos.push(`static bool eq_${m}(${info.cname} *a, ${info.cname} *b);`, `static void show_${m}(AnvSB *sb, ${info.cname} *v);`);
        bodies.push(this.enumSupport(m, info));
      } else if (t.k === 'list') {
        const name = this.sname(t);
        if (name !== 'L_s') {
          forward.push(`typedef struct ${name} ${name};`);
          structs.push(`struct ${name} { int64_t len, cap; ${this.ctype(t.of)} *items; };`);
        }
        protos.push(`static bool eq_${m}(${name} *a, ${name} *b);`, `static void show_${m}(AnvSB *sb, ${name} *v);`, `static ${name} *${name}_new(int64_t cap);`);
        if (ordered(t)) protos.push(`static int cmp_${m}(${name} *a, ${name} *b);`);
        bodies.push(this.listSupport(m, t));
      } else if (t.k === 'map') {
        const name = this.sname(t);
        forward.push(`typedef struct ${name} ${name};`);
        structs.push(`struct ${name} { int64_t len, used, cap, mask; int64_t *index; uint64_t *hashes; ${this.ctype(t.key)} *keys; ${this.ctype(t.val)} *vals; };`);
        protos.push(`static bool eq_${m}(${name} *a, ${name} *b);`, `static void show_${m}(AnvSB *sb, ${name} *v);`);
        bodies.push(this.mapSupport(m, t));
      }
    }
    return [forward.join('\n'), byValue.join('\n'), structs.join('\n'), protos.join('\n'), bodies.join('\n\n')].filter(Boolean).join('\n\n');
  }

  thingSupport(m, info) {
    const eqs = info.fields.map((f) => this.eqC(f.type, `a->${f.cname}`, `b->${f.cname}`));
    const shows = info.fields.map((f, i) => {
      const label = cString(`${i ? ', ' : ''}${f.name}: `);
      return `  anv_sb_add(sb, ${label.c}, ${label.len}); ${this.showInto('sb', f.type, `v->${f.cname}`, true)};`;
    });
    const open = cString(info.name + '(');
    const deep = cString(info.name + '(...)');
    return [
      `static bool eq_${m}(${info.cname} *a, ${info.cname} *b) {`,
      `  if (a == b) return true;`,
      `  if (!a || !b) return false;`,
      `  return ${eqs.join(' && ') || 'true'};`,
      `}`,
      `static void show_${m}(AnvSB *sb, ${info.cname} *v) {`,
      `  if (!v) { anv_sb_add(sb, "none", 4); return; }`,
      `  if (anv_show_depth > 6) { anv_sb_add(sb, ${deep.c}, ${deep.len}); return; }`,
      `  anv_show_depth++;`,
      `  anv_sb_add(sb, ${open.c}, ${open.len});`,
      ...shows,
      `  anv_sb_char(sb, ')');`,
      `  anv_show_depth--;`,
      `}`,
    ].join('\n');
  }

  tupleSupport(m, t) {
    const T = this.ctype(t);
    const parts = t.items.map((x, i) => ({ t: settle(x), f: `a${i}` }));
    const out = [
      `static bool eq_${m}(${T} a, ${T} b) { return ${parts.map((p) => this.eqC(p.t, `a.${p.f}`, `b.${p.f}`)).join(' && ')}; }`,
      `static void show_${m}(AnvSB *sb, ${T} v) {`,
      `  anv_sb_char(sb, '(');`,
      ...parts.map((p, i) => `  ${i ? 'anv_sb_add(sb, ", ", 2); ' : ''}${this.showInto('sb', p.t, `v.${p.f}`, true)};`),
      `  anv_sb_char(sb, ')');`,
      `}`,
    ];
    if (ordered(t)) {
      out.push(`static int cmp_${m}(${T} a, ${T} b) {`, '  int c;', ...parts.map((p) => `  if ((c = ${this.cmpC(p.t, `a.${p.f}`, `b.${p.f}`)})) return c;`), '  return 0;', '}');
    }
    if (hashable(t)) {
      out.push(`static uint64_t hash_${m}(${T} v) {`, '  uint64_t h = 0x9E3779B97F4A7C15u;', ...parts.map((p) => `  h = (h ^ ${this.hashC(p.t, `v.${p.f}`)}) * 0x100000001B3u;`), '  return h;', '}');
    }
    return out.join('\n');
  }

  optSupport(m, t) {
    const T = this.ctype(t);
    const of = settle(t.of);
    return [
      `static bool eq_${m}(${T} a, ${T} b) { return a.has == b.has && (!a.has || ${this.eqC(of, 'a.v', 'b.v')}); }`,
      `static void show_${m}(AnvSB *sb, ${T} v, bool quoted) {`,
      `  if (!v.has) { anv_sb_add(sb, "none", 4); return; }`,
      of.k === 'text' ? `  if (quoted) anv_sb_quoted(sb, v.v); else anv_sb_text(sb, v.v);` : `  (void)quoted; ${this.showInto('sb', of, 'v.v', true)};`,
      `}`,
    ].join('\n');
  }

  setSupport(m, t) {
    const M = this.sname(t);
    const K = this.ctype(t.of);
    const of = settle(t.of);
    const each = (set, body) => `for (int64_t e = 0; e < ${set}->used; e++) { if (!${set}->hashes[e]) continue; ${K} k = ${set}->keys[e]; ${body} }`;
    return [
      `static void show_${m}(AnvSB *sb, ${M} *v) {`,
      `  anv_sb_char(sb, '{'); bool first = true;`,
      `  ${each('v', `if (!first) anv_sb_add(sb, ", ", 2); first = false; ${this.showInto('sb', of, 'k', true)};`)}`,
      `  anv_sb_char(sb, '}');`,
      `}`,
      `static __attribute__((unused)) ${M} *set_union_${m}(${M} *a, ${M} *b) { ${M} *r = ${M}_copy(a); ${each('b', `${M}_set(r, k, true);`)} return r; }`,
      `static __attribute__((unused)) ${M} *set_intersect_${m}(${M} *a, ${M} *b) { ${M} *r = ${M}_new(); ${each('a', `if (${M}_contains(b, k)) ${M}_set(r, k, true);`)} return r; }`,
      `static __attribute__((unused)) ${M} *set_minus_${m}(${M} *a, ${M} *b) { ${M} *r = ${M}_new(); ${each('a', `if (!${M}_contains(b, k)) ${M}_set(r, k, true);`)} return r; }`,
    ].join('\n');
  }

  enumSupport(m, info) {
    const E = info.cname;
    const field = (v, f, side) => `${side}->u.v${v.tag}.${f.cname}`;
    const eqs = info.variants.map((v) => `    case ${v.tag}: return ${v.fields.map((f) => this.eqC(f.type, field(v, f, 'a'), field(v, f, 'b'))).join(' && ') || 'true'};`);
    const shows = info.variants.map((v) => {
      if (!v.fields.length) {
        const name = cString(v.name);
        return `    case ${v.tag}: anv_sb_add(sb, ${name.c}, ${name.len}); break;`;
      }
      const open = cString(v.name + '(');
      const parts = v.fields.map((f, i) => {
        const label = cString(`${i ? ', ' : ''}${f.name}: `);
        return `anv_sb_add(sb, ${label.c}, ${label.len}); ${this.showInto('sb', f.type, field(v, f, 'v'), true)};`;
      });
      return `    case ${v.tag}: anv_sb_add(sb, ${open.c}, ${open.len}); ${parts.join(' ')} anv_sb_char(sb, ')'); break;`;
    });
    // variants without fields are shared constants: no allocation
    const singletons = info.variants.filter((v) => !v.fields.length).map((v) => `static ${E} ${E}_${v.tag} = { .tag = ${v.tag} };`);
    return [
      ...singletons,
      `static bool eq_${m}(${E} *a, ${E} *b) {`,
      `  if (a == b) return true;`,
      `  if (!a || !b || a->tag != b->tag) return false;`,
      `  switch (a->tag) {`,
      ...eqs,
      `    default: return true;`,
      `  }`,
      `}`,
      `static void show_${m}(AnvSB *sb, ${E} *v) {`,
      `  if (anv_show_depth > 6) { anv_sb_add(sb, "...", 3); return; }`,
      `  anv_show_depth++;`,
      `  switch (v->tag) {`,
      ...shows,
      `  }`,
      `  anv_show_depth--;`,
      `}`,
    ].join('\n');
  }

  listSupport(m, t) {
    const L = this.sname(t);
    const E = this.ctype(t.of);
    const et = settle(t.of);
    const alloc = pointerFree(et) ? 'anv_alloc_atomic' : 'anv_alloc';
    const isNum = et.k === 'int' || et.k === 'float';
    const eq = (a, b) => this.eqC(et, a, b);
    const less = (a, b) => this.lessC(et, a, b);
    const zero = this.zero(et);
    const lines = [];
    const fn = (text) => lines.push(text);
    fn(`static __attribute__((unused)) ${L} *${L}_new(int64_t cap) {
  ${L} *l = anv_alloc(sizeof(${L}));
  l->len = 0; l->cap = cap;
  l->items = cap > 0 ? ${alloc}((size_t)cap * sizeof(${E})) : NULL;
  return l;
}
static __attribute__((unused, noinline)) void ${L}_grow(${L} *l, int64_t need) {
  int64_t cap = l->cap ? l->cap * 2 : 4;
  while (cap < need) cap *= 2;
  ${E} *items = ${alloc}((size_t)cap * sizeof(${E}));
  if (l->len) memcpy(items, l->items, (size_t)l->len * sizeof(${E}));
  l->items = items; l->cap = cap;
}
static inline __attribute__((unused)) void ${L}_add(${L} *l, ${E} v) {
  if (ANV_UNLIKELY(l->len == l->cap)) ${L}_grow(l, l->len + 1);
  l->items[l->len++] = v;
}
static __attribute__((unused, noinline)) int64_t ${L}_idx_slow(${L} *l, int64_t i, int line) {
  int64_t j = i + l->len;  /* items[-1] is the last item */
  if (i >= 0 || j < 0) anv_crash_index(line, i, l->len);
  return j;
}
static inline __attribute__((unused)) int64_t ${L}_idx(${L} *l, int64_t i, int line) {
#ifdef ANV_UNCHECKED
  (void)line;
  return i >= 0 ? i : i + l->len;  /* --unchecked: no bounds check */
#else
  if (ANV_LIKELY((uint64_t)i < (uint64_t)l->len)) return i;
  return ${L}_idx_slow(l, i, line);
#endif
}
static inline __attribute__((unused)) ${E} ${L}_get(${L} *l, int64_t i, int line) { return l->items[${L}_idx(l, i, line)]; }
static inline __attribute__((unused)) void ${L}_set(${L} *l, int64_t i, ${E} v, int line) { l->items[${L}_idx(l, i, line)] = v; }
static __attribute__((unused)) void ${L}_insert(${L} *l, int64_t i, ${E} v) {
  if (i < 0) i += l->len;
  if (i < 0) i = 0;
  if (i > l->len) i = l->len;
  if (l->len == l->cap) ${L}_grow(l, l->len + 1);
  memmove(&l->items[i + 1], &l->items[i], (size_t)(l->len - i) * sizeof(${E}));
  l->items[i] = v; l->len++;
}
static __attribute__((unused)) ${E} ${L}_pop(${L} *l, int line) {
  if (l->len == 0) anv_crash(line, "pop from an empty list");
  ${E} v = l->items[--l->len];
  l->items[l->len] = ${zero};
  return v;
}
static __attribute__((unused)) ${E} ${L}_pop_at(${L} *l, int64_t i, int line) {
  int64_t j = ${L}_idx(l, i, line);
  ${E} v = l->items[j];
  memmove(&l->items[j], &l->items[j + 1], (size_t)(l->len - j - 1) * sizeof(${E}));
  l->items[--l->len] = ${zero};
  return v;
}
static __attribute__((unused)) int64_t ${L}_index_of(${L} *l, ${E} v) {
  for (int64_t i = 0; i < l->len; i++) if (${eq('l->items[i]', 'v')}) return i;
  return -1;
}
static __attribute__((unused)) bool ${L}_contains(${L} *l, ${E} v) { return ${L}_index_of(l, v) >= 0; }
static __attribute__((unused)) int64_t ${L}_count(${L} *l, ${E} v) {
  int64_t n = 0;
  for (int64_t i = 0; i < l->len; i++) if (${eq('l->items[i]', 'v')}) n++;
  return n;
}
static __attribute__((unused)) bool ${L}_remove(${L} *l, ${E} v) {
  int64_t i = ${L}_index_of(l, v);
  if (i < 0) return false;
  ${L}_pop_at(l, i, 0);
  return true;
}
static __attribute__((unused)) void ${L}_clear(${L} *l) { l->len = 0; l->cap = 0; l->items = NULL; }
static __attribute__((unused)) void ${L}_reverse(${L} *l) {
  for (int64_t i = 0, j = l->len - 1; i < j; i++, j--) { ${E} tmp = l->items[i]; l->items[i] = l->items[j]; l->items[j] = tmp; }
}
static __attribute__((unused)) ${L} *${L}_copy(${L} *l) {
  ${L} *r = ${L}_new(l->len);
  if (l->len) memcpy(r->items, l->items, (size_t)l->len * sizeof(${E}));
  r->len = l->len;
  return r;
}
static __attribute__((unused)) ${L} *${L}_reversed(${L} *l) { ${L} *r = ${L}_copy(l); ${L}_reverse(r); return r; }
static __attribute__((unused)) void ${L}_add_all(${L} *l, ${L} *other) {
  int64_t n = other->len;
  if (l->len + n > l->cap) ${L}_grow(l, l->len + n);
  if (n) memmove(&l->items[l->len], other->items, (size_t)n * sizeof(${E}));
  l->len += n;
}
static __attribute__((unused)) ${L} *${L}_concat(${L} *a, ${L} *b) {
  ${L} *r = ${L}_new(a->len + b->len);
  if (a->len) memcpy(r->items, a->items, (size_t)a->len * sizeof(${E}));
  if (b->len) memcpy(r->items + a->len, b->items, (size_t)b->len * sizeof(${E}));
  r->len = a->len + b->len;
  return r;
}
static __attribute__((unused)) ${L} *${L}_repeat(${L} *l, int64_t n, int line) {
  if (n <= 0 || l->len == 0) return ${L}_new(0);
  if (l->len > ((int64_t)1 << 36) / n) anv_crash(line, "repeated list is too large");
  ${L} *r = ${L}_new(l->len * n);
  for (int64_t i = 0; i < n; i++) memcpy(r->items + i * l->len, l->items, (size_t)l->len * sizeof(${E}));
  r->len = l->len * n;
  return r;
}
static __attribute__((unused)) ${L} *${L}_slice(${L} *l, int64_t from, int64_t to, bool inclusive, int64_t step) {
  int64_t n = l->len;
  if (from < 0) from += n;
  if (to < 0) to += n;
  if (inclusive) to += 1;
  if (from < 0) from = 0;
  if (to > n) to = n;
  if (step < 1) step = 1;
  ${L} *r = ${L}_new(to > from ? (to - from + step - 1) / step : 0);
  for (int64_t i = from; i < to; i += step) r->items[r->len++] = l->items[i];
  return r;
}
static __attribute__((unused)) ${E} ${L}_first(${L} *l, int line) {
  if (l->len == 0) anv_crash(line, "first element of an empty list");
  return l->items[0];
}
static __attribute__((unused)) ${E} ${L}_last(${L} *l, int line) {
  if (l->len == 0) anv_crash(line, "last element of an empty list");
  return l->items[l->len - 1];
}
static __attribute__((unused)) ${E} ${L}_random(${L} *l, int line) {
  if (l->len == 0) anv_crash(line, "pick from an empty list");
  return l->items[anv_rand_int(0, l->len - 1, line)];
}
static __attribute__((unused)) void ${L}_shuffle(${L} *l) {
  for (int64_t i = l->len - 1; i > 0; i--) {
    int64_t j = anv_rand_int(0, i, 0);
    ${E} tmp = l->items[i]; l->items[i] = l->items[j]; l->items[j] = tmp;
  }
}
static bool eq_${m}(${L} *a, ${L} *b) {
  if (a == b) return true;
  if (!a || !b || a->len != b->len) return false;
  for (int64_t i = 0; i < a->len; i++) if (!${eq('a->items[i]', 'b->items[i]')}) return false;
  return true;
}
static void show_${m}(AnvSB *sb, ${L} *v) {
  if (anv_show_depth > 6) { anv_sb_add(sb, "[...]", 5); return; }
  anv_show_depth++;
  anv_sb_char(sb, '[');
  for (int64_t i = 0; i < v->len; i++) {
    if (i) anv_sb_add(sb, ", ", 2);
    ${this.showInto('sb', et, 'v->items[i]', true)};
  }
  anv_sb_char(sb, ']');
  anv_show_depth--;
}`);
    if (ordered(t)) {
      fn(`static int cmp_${m}(${L} *a, ${L} *b) {
  int64_t n = a->len < b->len ? a->len : b->len;
  for (int64_t i = 0; i < n; i++) { int c = ${this.cmpC(et, 'a->items[i]', 'b->items[i]')}; if (c) return c; }
  return (a->len > b->len) - (a->len < b->len);
}`);
    }
    if (ordered(et)) {
      fn(`static void ${L}_msort(${E} *a, ${E} *tmp, int64_t n) {
  if (n <= 24) {
    for (int64_t i = 1; i < n; i++) {
      ${E} x = a[i];
      int64_t j = i - 1;
      while (j >= 0 && ${less('x', 'a[j]')}) { a[j + 1] = a[j]; j--; }
      a[j + 1] = x;
    }
    return;
  }
  int64_t h = n / 2;
  ${L}_msort(a, tmp, h);
  ${L}_msort(a + h, tmp, n - h);
  if (!${less('a[h]', 'a[h - 1]')}) return;
  memcpy(tmp, a, (size_t)h * sizeof(${E}));
  int64_t i = 0, j = h, k = 0;
  while (i < h && j < n) a[k++] = ${less('a[j]', 'tmp[i]')} ? a[j++] : tmp[i++];
  while (i < h) a[k++] = tmp[i++];
}
static __attribute__((unused)) void ${L}_sort(${L} *l) {
  if (l->len < 2) return;
  ${E} *tmp = ${alloc}((size_t)(l->len / 2 + 1) * sizeof(${E}));
  ${L}_msort(l->items, tmp, l->len);
}
static __attribute__((unused)) ${L} *${L}_sorted(${L} *l) { ${L} *r = ${L}_copy(l); ${L}_sort(r); return r; }
static __attribute__((unused)) ${E} ${L}_min(${L} *l, int line) {
  if (l->len == 0) anv_crash(line, "min() of an empty list");
  ${E} best = l->items[0];
  for (int64_t i = 1; i < l->len; i++) if (${less('l->items[i]', 'best')}) best = l->items[i];
  return best;
}
static __attribute__((unused)) ${E} ${L}_max(${L} *l, int line) {
  if (l->len == 0) anv_crash(line, "max() of an empty list");
  ${E} best = l->items[0];
  for (int64_t i = 1; i < l->len; i++) if (${less('best', 'l->items[i]')}) best = l->items[i];
  return best;
}`);
    }
    if (isNum) {
      fn(`static __attribute__((unused)) ${E} ${L}_sum(${L} *l, int line) {
  ${E} total = 0;
  (void)line;
  for (int64_t i = 0; i < l->len; i++) total = ${et.k === 'int' ? 'anv_add(total, l->items[i], line)' : 'total + l->items[i]'};
  return total;
}`);
    }
    fn(`static __attribute__((unused)) ${L} *${L}_unique(${L} *l) {
  ${L} *r = ${L}_new(l->len);
  for (int64_t i = 0; i < l->len; i++) if (!${L}_contains(r, l->items[i])) r->items[r->len++] = l->items[i];
  return r;
}`);
    return lines.join('\n');
  }

  mapSupport(m, t) {
    const M = this.sname(t);
    const K = this.ctype(t.key);
    const V = this.ctype(t.val);
    const kt = settle(t.key);
    const vt = settle(t.val);
    const KL = this.sname(listOf(kt));
    const VL = this.sname(listOf(vt));
    const kalloc = pointerFree(kt) ? 'anv_alloc_atomic' : 'anv_alloc';
    const valloc = pointerFree(vt) ? 'anv_alloc_atomic' : 'anv_alloc';
    const hash = (x) => this.hashC(kt, x);
    const eqk = (a, b) => this.eqC(kt, a, b);
    const eqv = (a, b) => this.eqC(vt, a, b);
    return `static __attribute__((unused)) ${M} *${M}_new(void) {
  ${M} *m = anv_alloc(sizeof(${M}));
  m->len = 0; m->used = 0; m->cap = 4; m->mask = 7;
  m->index = anv_alloc_atomic(8 * sizeof(int64_t));
  memset(m->index, 0xff, 8 * sizeof(int64_t));
  m->hashes = anv_alloc_atomic(4 * sizeof(uint64_t));
  m->keys = ${kalloc}(4 * sizeof(${K}));
  m->vals = ${valloc}(4 * sizeof(${V}));
  return m;
}
/* the slot in the index that holds key k, or -1 */
static inline int64_t ${M}_slot(${M} *m, ${K} k, uint64_t h) {
  int64_t i = (int64_t)(h & (uint64_t)m->mask);
  for (;;) {
    int64_t e = m->index[i];
    if (e == -1) return -1;
    if (e >= 0 && m->hashes[e] == h && ${eqk('m->keys[e]', 'k')}) return i;
    i = (i + 1) & m->mask;
  }
}
static inline int64_t ${M}_find(${M} *m, ${K} k) {
  uint64_t h = ${hash('k')} | 1;
  int64_t s = ${M}_slot(m, k, h);
  return s < 0 ? -1 : m->index[s];
}
/* drop deleted entries and rebuild the index with room for growth */
static __attribute__((noinline)) void ${M}_rebuild(${M} *m, int64_t cap) {
  if (cap < 4) cap = 4;
  uint64_t *hashes = anv_alloc_atomic((size_t)cap * sizeof(uint64_t));
  ${K} *keys = ${kalloc}((size_t)cap * sizeof(${K}));
  ${V} *vals = ${valloc}((size_t)cap * sizeof(${V}));
  int64_t n = 0;
  for (int64_t e = 0; e < m->used; e++) {
    if (!m->hashes[e]) continue;
    hashes[n] = m->hashes[e]; keys[n] = m->keys[e]; vals[n] = m->vals[e]; n++;
  }
  int64_t slots = 8;
  while (slots < cap * 2) slots *= 2;
  int64_t *index = anv_alloc_atomic((size_t)slots * sizeof(int64_t));
  memset(index, 0xff, (size_t)slots * sizeof(int64_t));
  for (int64_t e = 0; e < n; e++) {
    int64_t i = (int64_t)(hashes[e] & (uint64_t)(slots - 1));
    while (index[i] != -1) i = (i + 1) & (slots - 1);
    index[i] = e;
  }
  m->hashes = hashes; m->keys = keys; m->vals = vals; m->index = index;
  m->used = n; m->len = n; m->cap = cap; m->mask = slots - 1;
}
static __attribute__((unused)) void ${M}_set(${M} *m, ${K} k, ${V} v) {
  uint64_t h = ${hash('k')} | 1;
  int64_t s = ${M}_slot(m, k, h);
  if (s >= 0) { m->vals[m->index[s]] = v; return; }
  if (m->used == m->cap) ${M}_rebuild(m, m->len * 2 > m->cap ? m->cap * 2 : m->cap);
  int64_t e = m->used++;
  m->hashes[e] = h; m->keys[e] = k; m->vals[e] = v; m->len++;
  int64_t i = (int64_t)(h & (uint64_t)m->mask);
  while (m->index[i] >= 0) i = (i + 1) & m->mask;
  m->index[i] = e;
}
static __attribute__((unused)) ${V} ${M}_get(${M} *m, ${K} k, int line) {
  int64_t e = ${M}_find(m, k);
  if (ANV_UNLIKELY(e < 0)) {
    AnvSB sb; anv_sb_init(&sb, 32);
    ${this.showInto('&sb', kt, 'k', true)};
    anv_crash(line, "key not found in map: %.*s", (int)sb.len, sb.buf);
  }
  return m->vals[e];
}
static __attribute__((unused)) ${V} ${M}_get_or(${M} *m, ${K} k, ${V} d) {
  int64_t e = ${M}_find(m, k);
  return e < 0 ? d : m->vals[e];
}
static __attribute__((unused)) bool ${M}_contains(${M} *m, ${K} k) { return ${M}_find(m, k) >= 0; }
static __attribute__((unused)) bool ${M}_remove(${M} *m, ${K} k) {
  uint64_t h = ${hash('k')} | 1;
  int64_t s = ${M}_slot(m, k, h);
  if (s < 0) return false;
  int64_t e = m->index[s];
  m->index[s] = -2;
  m->hashes[e] = 0; m->keys[e] = ${this.zero(kt)}; m->vals[e] = ${this.zero(vt)};
  m->len--;
  return true;
}
static __attribute__((unused)) void ${M}_clear(${M} *m) { ${M} *n = ${M}_new(); *m = *n; }
static __attribute__((unused)) ${M} *${M}_copy(${M} *m) {
  ${M} *r = ${M}_new();
  for (int64_t e = 0; e < m->used; e++) if (m->hashes[e]) ${M}_set(r, m->keys[e], m->vals[e]);
  return r;
}
static __attribute__((unused)) ${KL} *${M}_keys(${M} *m) {
  ${KL} *r = ${KL}_new(m->len);
  for (int64_t e = 0; e < m->used; e++) if (m->hashes[e]) r->items[r->len++] = m->keys[e];
  return r;
}
static __attribute__((unused)) ${VL} *${M}_values(${M} *m) {
  ${VL} *r = ${VL}_new(m->len);
  for (int64_t e = 0; e < m->used; e++) if (m->hashes[e]) r->items[r->len++] = m->vals[e];
  return r;
}
static bool eq_${m}(${M} *a, ${M} *b) {
  if (a == b) return true;
  if (!a || !b || a->len != b->len) return false;
  for (int64_t e = 0; e < a->used; e++) {
    if (!a->hashes[e]) continue;
    int64_t f = ${M}_find(b, a->keys[e]);
    if (f < 0 || !${eqv('a->vals[e]', 'b->vals[f]')}) return false;
  }
  return true;
}
static void show_${m}(AnvSB *sb, ${M} *v) {
  if (anv_show_depth > 6) { anv_sb_add(sb, "{...}", 5); return; }
  anv_show_depth++;
  anv_sb_char(sb, '{');
  bool first = true;
  for (int64_t e = 0; e < v->used; e++) {
    if (!v->hashes[e]) continue;
    if (!first) anv_sb_add(sb, ", ", 2);
    first = false;
    ${this.showInto('sb', kt, 'v->keys[e]', true)};
    anv_sb_add(sb, ": ", 2);
    ${this.showInto('sb', vt, 'v->vals[e]', true)};
  }
  anv_sb_char(sb, '}');
  anv_show_depth--;
}`;
  }

  // ---- the whole file ----

  emit() {
    const ir = this.ir;
    // functions first: generating them registers every type they use
    const fnBodies = ir.instances.map((inst) => this.function(inst));
    const protos = ir.instances.map((inst) => this.signature(inst) + ';');
    const envs = [];
    for (const lam of ir.lambdas || []) {
      const sig = this.lambdaSignature(lam);
      protos.push(sig + ';');
      if (lam.captures.length || lam.self) {
        const fields = lam.captures.map((c) => `${this.ctype(c.t)} ${c.to};`);
        if (lam.self) fields.push(`${this.ctype(lam.self)} me;`);
        envs.push(`typedef struct { ${fields.join(' ')} } Env_${lam.cname};`);
      }
      fnBodies.push(this.lambdaFunction(lam, sig));
    }
    for (const ref of ir.fnRefs || []) {
      const inst = ref.inst;
      const params = inst.params.map((p) => `${this.ctype(p.type)} ${p.cname}`);
      const sig = `static ${this.ctype(inst.ret)} ${ref.cname}(void *env_${params.map((p) => ', ' + p).join('')})`;
      protos.push(sig + ';');
      const call = `${inst.cname}(${inst.params.map((p) => p.cname).join(', ')})`;
      fnBodies.push(`${sig} {\n  (void)env_;\n  ${prune(inst.ret).k === 'nothing' ? call + ';' : 'return ' + call + ';'}\n}`);
    }
    for (const ext of ir.externs || []) {
      if (!ext.header) protos.push(`${ext.cret} ${ext.name}(${ext.params.map((p) => p.c).join(', ') || 'void'});`);
    }
    // top-level variables that no function touches live in main(), where C can keep them in registers
    const shared = ir.globals.filter((g) => g.shared);
    const own = ir.globals.filter((g) => !g.shared);
    const main = [];
    this.locals(ir.mainLocals, main, '  ');
    for (const g of own) main.push(`  ${this.ctype(g.type)} ${g.cname} = ${this.zero(g.type)};`);
    for (const g of shared) main.push(`  ${g.cname} = ${this.empty(g.type)};`);
    const mainBody = [];
    this.block(ir.main, mainBody, '  ');
    main.push(...mainBody);
    const globals = shared.map((g) => `static ${this.ctype(g.type)} ${g.cname};`);
    for (const info of ir.things) this.use({ k: 'thing', info });
    for (const info of ir.enums || []) this.use({ k: 'enum', info });

    let tests = '';
    if (ir.tests && ir.tests.length) {
      const parts = ir.tests.map((t, i) => {
        const out = [];
        out.push(`static void anv_test_${i}(void) {`);
        const body = [];
        this.block(t.body, body, '  ');
        this.locals(t.locals, out, '  ');
        out.push(...body);
        out.push('}');
        return out.join('\n');
      });
      tests = parts.join('\n\n');
    }

    const lines = (ir.src || '').split('\n');
    const src = lines.map((l) => '  ' + cString(l.replace(/\r$/, '')).c + ',').join('\n');
    const file = cString(ir.file || 'program.anvil').c;

    const out = [];
    out.push(`/* Generated by Anvil ${VERSION} from ${(ir.file || 'program.anvil').replace(/\*\//g, '* /')}. Do not edit. */`);
    out.push('#include "anvil.h"');
    for (const h of (ir.cdeps && ir.cdeps.headers) || []) out.push(`#include "${h.replace(/["\\]/g, '')}"`);
    out.push('');
    out.push(`static const char *const anv_src[] = {\n${src}\n};`);
    out.push('');
    out.push(this.typeDecls());
    out.push('');
    if (this.argsorts.size) out.push([...this.argsorts].map(([m, t]) => this.argsortSupport(m, t)).join('\n\n'), '');
    if (envs.length) out.push(envs.join('\n'), '');
    if (globals.length) out.push(globals.join('\n'), '');
    if (protos.length) out.push(protos.join('\n'), '');
    if (fnBodies.length) out.push(fnBodies.join('\n\n'), '');
    if (tests) out.push(tests, '');
    out.push('int main(int argc, char **argv) {');
    out.push('  anv_init(argc, argv);');
    out.push(`  anv_set_source(${file}, anv_src, ${lines.length});`);
    if (ir.files && ir.files.length > 1) {
      const names = ir.files.map((f) => cString(f.name).c).join(', ');
      const starts = ir.files.map((f) => f.startLine).join(', ');
      out.push(`  { static const char *const names[] = {${names}}; static const int starts[] = {${starts}}; anv_set_files(names, starts, ${ir.files.length}); }`);
    }
    if (ir.tests && ir.tests.length && this.options.test) {
      for (const g of own) out.push(`  ${this.ctype(g.type)} ${g.cname} = ${this.zero(g.type)};`);
      for (const g of shared) out.push(`  ${g.cname} = ${this.empty(g.type)};`);
      const inits = [];
      // only what functions and tests can see: the rest of the top level doesn't run under test
      this.block((ir.globalInits || []).filter((g) => g.global && g.global.shared), inits, '  ');
      out.push(...inits);
      // ANVIL_TEST_FROM skips the tests before an index, ANVIL_TEST_ONLY runs one (Anvil IDE's test runner)
      out.push('  const char *test_from = getenv("ANVIL_TEST_FROM"), *test_only = getenv("ANVIL_TEST_ONLY");');
      out.push('  int from = test_from ? atoi(test_from) : 0, only = test_only ? atoi(test_only) : -1, ran = 0;');
      ir.tests.forEach((t, i) => {
        const name = cString(t.name);
        out.push(`  if (${i} >= from && (only < 0 || only == ${i})) {`);
        out.push(`    anv_sb_lit(&anv_out, "test "); anv_sb_add(&anv_out, ${name.c}, ${name.len}); anv_sb_lit(&anv_out, " ... "); anv_out_flush();`);
        out.push(`    anv_test_${i}();`);
        out.push(`    anv_sb_lit(&anv_out, "ok"); anv_out_line_end(); ran++;`);
        out.push('  }');
      });
      out.push('  anv_sb_int(&anv_out, ran); if (ran == 1) anv_sb_lit(&anv_out, " test passed"); else anv_sb_lit(&anv_out, " tests passed"); anv_out_line_end();');
    } else {
      out.push(...main);
    }
    out.push('  anv_exit(0);');
    out.push('}');
    out.push('');
    return out.join('\n');
  }
}
