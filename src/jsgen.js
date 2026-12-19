// Anvil code generator: typed IR -> JavaScript, run with src/jsruntime.js.
// It mirrors src/codegen.js case by case, so a program prints the same text
// and stops with the same errors as its native build. Used by the online
// playground, the debugger and `anvil run --js`.
//
// Values: int -> BigInt, float -> number, bool, text -> string, list -> array,
// map and set -> AMap, tuple -> array, record -> object (none is null),
// enum -> {tag, ...fields}, optional -> the value or null, function -> function.

import { prune, mangle, show as showType } from './types.js';
import { settle } from './codegen.js';

export function generateJS(ir, options = {}) {
  return new JSGen(ir, options).emit();
}

/** text as a JavaScript string literal */
const str = (s) => JSON.stringify(s);

function floatLiteral(v) {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '(-Infinity)';
  if (Object.is(v, -0)) return '(-0)';
  return v < 0 ? `(${v})` : String(v);
}

const intLiteral = (v) => (v < 0n ? `(${v}n)` : `${v}n`);

class JSGen {
  constructor(ir, options) {
    this.ir = ir;
    this.options = options;
    this.descs = new Map(); // mangled type -> {id, t, decl, patches}
    this.uid = 0;
    this.cur = [];
  }

  fresh() {
    return `$${++this.uid}`;
  }

  // ---- type descriptors, for show, equality, order and map keys ----

  d(t) {
    t = settle(t);
    const m = mangle(t);
    const known = this.descs.get(m);
    if (known) return known.id;
    const id = `D${this.descs.size + 1}`;
    const entry = { id, decl: '', patches: [] };
    this.descs.set(m, entry);
    switch (t.k) {
      case 'list':
      case 'set':
        entry.decl = `{ k: ${str(t.k)} }`;
        entry.patches.push(`${id}.of = ${this.d(t.of)};`);
        break;
      case 'opt':
        entry.decl = `{ k: 'opt' }`;
        entry.patches.push(`${id}.of = ${this.d(t.of)};`);
        break;
      case 'map':
        entry.decl = `{ k: 'map' }`;
        entry.patches.push(`${id}.key = ${this.d(t.key)}; ${id}.val = ${this.d(t.val)};`);
        break;
      case 'tuple':
        entry.decl = `{ k: 'tuple' }`;
        entry.patches.push(`${id}.items = [${t.items.map((x) => this.d(x)).join(', ')}];`);
        break;
      case 'thing': {
        const info = t.info;
        entry.decl = `{ k: 'thing', name: ${str(info.name)} }`;
        entry.patches.push(`${id}.fields = [${info.fields.map((f) => `{ name: ${str(f.name)}, c: ${str(f.cname)}, d: ${this.d(f.type)} }`).join(', ')}];`);
        break;
      }
      case 'enum': {
        const info = t.info;
        entry.decl = `{ k: 'enum', name: ${str(info.name)} }`;
        const variants = [...info.variants].sort((a, b) => a.tag - b.tag);
        entry.patches.push(
          `${id}.variants = [${variants.map((v) => `{ name: ${str(v.name)}, fields: [${v.fields.map((f) => `{ name: ${str(f.name)}, c: ${str(f.cname)}, d: ${this.d(f.type)} }`).join(', ')}] }`).join(', ')}];`,
        );
        break;
      }
      default:
        entry.decl = `{ k: ${str(t.k)} }`;
    }
    return id;
  }

  /** the JavaScript value of a type before anything is assigned */
  zero(t) {
    t = settle(t);
    switch (t.k) {
      case 'int': return '0n';
      case 'float': return '0';
      case 'bool': return 'false';
      case 'text': return '""';
      default: return 'null';
    }
  }

  /** a value of type t that is really empty (globals and `zero`) */
  empty(t) {
    t = settle(t);
    if (t.k === 'list') return '[]';
    if (t.k === 'map') return `R.newMap(${this.d(t.key)})`;
    if (t.k === 'set') return `R.newMap(${this.d(t.of)})`;
    return this.zero(t);
  }

  /** v as text the way print shows it (text unquoted) */
  showRaw(t, v) {
    t = settle(t);
    if (t.k === 'text') return v;
    if (t.k === 'int') return `(${v}).toString()`;
    return `R.show(${this.d(t)}, ${v}, false)`;
  }

  eqJS(t, a, b) {
    t = settle(t);
    if (['int', 'float', 'bool', 'text', 'fn', 'cptr'].includes(t.k)) return `(${a} === ${b})`;
    return `R.eq(${this.d(t)}, ${a}, ${b})`;
  }

  lessJS(t, a, b) {
    t = settle(t);
    if (t.k === 'int' || t.k === 'float' || t.k === 'bool') return `(${a} < ${b})`;
    if (t.k === 'text') return `(R.cmpText(${a}, ${b}) < 0)`;
    return `(R.cmp(${this.d(t)}, ${a}, ${b}) < 0)`;
  }

  /** an expression that runs statements first: an arrow function called at once */
  block(lines, result) {
    return `(() => { ${lines.join(' ')}${result !== undefined ? ` return ${result};` : ''} })()`;
  }

  // ---- expressions ----

  expr(e) {
    const line = e.line || 0;
    switch (e.k) {
      case 'int': return intLiteral(e.v);
      case 'float': return floatLiteral(e.v);
      case 'bool': return e.v ? 'true' : 'false';
      case 'text': return str(e.v);
      case 'nil': return 'null';
      case 'local':
      case 'global': return e.name;
      case 'me': return 'me';
      case 'cur': return this.cur[this.cur.length - 1];
      case 'zero': return this.empty(e.t);
      case 'interp': return this.interp(e);
      case 'show': return this.showRaw(e.e.t, this.expr(e.e));
      case 'not': return `(!${this.expr(e.e)})`;
      case 'neg': return prune(e.t).k === 'int' ? `R.neg(${this.expr(e.e)}, ${line})` : `(-${this.expr(e.e)})`;
      case 'tofloat': return `Number(${this.expr(e.e)})`;
      case 'arith': return this.arith(e);
      case 'concat': return `(${this.expr(e.a)} + ${this.expr(e.b)})`;
      case 'logic': return `(${this.expr(e.a)} ${e.op === 'and' ? '&&' : '||'} ${this.expr(e.b)})`;
      case 'cmp': return this.cmp(e);
      case 'isnil': return `(${this.expr(e.e)} ${e.negate ? '!==' : '==='} null)`;
      case 'some': return this.expr(e.e);
      case 'unwrap_opt': return `R.nn(${this.expr(e.e)}, ${line}, ${str(`expected \`${showType(e.t)}\`, found \`none\``)})`;
      case 'coalesce': return `(${this.expr(e.a)} ?? ${this.expr(e.b)})`;
      case 'tuple': return `[${e.items.map((x) => this.expr(x)).join(', ')}]`;
      case 'tuple_get': return `(${this.expr(e.e)})[${e.i}]`;
      case 'set': return `R.setOf(${this.d(prune(e.t).of)}, [${e.items.map((x) => this.expr(x)).join(', ')}])`;
      case 'closure': {
        const lam = e.lam;
        const args = lam.captures.map((c) => c.from);
        if (lam.self) args.push('me');
        return `${lam.cname}(${args.join(', ')})`;
      }
      case 'fn_ref': return e.cname;
      case 'call_fn': return `(${this.expr(e.f)})(${e.args.map((a) => this.expr(a)).join(', ')})`;
      case 'ccall': throw new Error(`C functions (\`${e.ext.name}\` from an extern block) can only run in the native build`);
      case 'with_temps': return `(${e.temps.map((t) => `${t.name} = ${this.expr(t.e)}`).join(', ')}, ${this.expr(e.e)})`;
      case 'cond': return `(${this.expr(e.c)} ? ${this.expr(e.a)} : ${this.expr(e.b)})`;
      case 'call': {
        const args = e.args.map((a, i) => {
          const c = this.expr(a);
          if (i === 0 && e.method) return this.notNone(a, c, line, `cannot call \`${e.inst.name}()\` on \`none\``);
          return c;
        });
        return `${e.inst.cname}(${args.join(', ')})`;
      }
      case 'field': return `${this.objRef(e.obj, line, e.field.name)}.${e.field.cname}`;
      case 'index': return `R.lget(${this.expr(e.obj)}, ${this.expr(e.idx)}, ${line})`;
      case 'char_at': return `R.textAt(${this.expr(e.obj)}, ${this.expr(e.idx)}, ${line})`;
      case 'get_key': return `R.mget(${this.d(prune(e.obj.t).key)}, ${this.expr(e.obj)}, ${this.expr(e.key)}, ${line})`;
      case 'slice': {
        const r = e.range;
        const step = r.step ? this.expr(r.step) : '1n';
        const incl = r.kind === 'to';
        const fn = prune(e.t).k === 'text' ? 'R.textSlice' : 'R.lslice';
        return `${fn}(${this.expr(e.obj)}, ${this.expr(r.from)}, ${this.expr(r.to)}, ${incl}, ${step})`;
      }
      case 'new': return `{ ${e.info.fields.map((f, i) => `${f.cname}: ${this.expr(e.args[i])}`).join(', ')} }`;
      case 'default':
      case 'scoped': {
        const decls = (e.locals || []).map((v) => `let ${v.cname} = ${this.zero(v.type)};`);
        return this.block(decls, this.expr(e.k === 'default' ? e.field.def : e.e));
      }
      case 'list': return `[${e.items.map((x) => this.expr(x)).join(', ')}]`;
      case 'map': {
        const t = prune(e.t);
        return `R.mapOf(${this.d(t.key)}, [${e.keys.map((k, i) => `[${this.expr(k)}, ${this.expr(e.vals[i])}]`).join(', ')}])`;
      }
      case 'comp': {
        const lines = [`${e.result} = [];`];
        const add = `${e.result}.push(${this.expr(e.e)});`;
        this.loopHead(e.head, [e.cond ? `if (${this.expr(e.cond)}) ${add}` : add], lines);
        return this.block(lines, e.result);
      }
      case 'list_range': {
        const l = this.fresh();
        const v = this.fresh();
        const lines = [`const ${l} = []; let ${v};`];
        this.loopHead({ k: 'for_range', v, range: e.range, t: e.range.t }, [`${l}.push(${v});`], lines);
        return this.block(lines, l);
      }
      case 'ask': return `R.prompt(${e.prompt ? this.asText(e.prompt) : '""'}, ${!!e.prompt}, ${line})`;
      case 'random': {
        const r = e.range;
        const from = this.expr(r.from);
        const to = this.expr(r.to);
        if (prune(e.t).k === 'float') return r.kind === 'down to' ? `R.randFloat(${to}, ${from})` : `R.randFloat(${from}, ${to})`;
        if (r.kind === 'until') return `R.randInt(${from}, (${to}) - 1n, ${line})`;
        if (r.kind === 'down to') return `R.randInt(${to}, ${from}, ${line})`;
        return `R.randInt(${from}, ${to}, ${line})`;
      }
      case 'random_from': return `R.lrandom(${this.expr(e.list)}, ${line})`;
      case 'random_char': return `R.randChar(${this.expr(e.text)}, ${line})`;
      case 'in_range': {
        const r = e.range;
        const isInt = prune(e.x.t).k === 'int';
        return `R.inRange(${this.expr(e.x)}, ${this.expr(r.from)}, ${this.expr(r.to)}, ${r.kind === 'to'}, ${r.step ? this.expr(r.step) : 'null'}, ${isInt})`;
      }
      case 'bi': return this.builtin(e);
      case 'print': return this.print(e);
      case 'unwrap': return `R.nn(${this.expr(e.e)}, ${line}, ${str(`expected \`${showType(e.t)}\`, found \`none\``)})`;
      case 'variant': {
        const v = e.variant;
        if (!v.fields.length) return `${e.info.cname}_${v.tag}`;
        return `{ tag: ${v.tag}, ${v.fields.map((f, i) => `${f.cname}: ${this.expr(e.args[i])}`).join(', ')} }`;
      }
      case 'tag_is': return `(${this.expr(e.e)}.tag === ${e.tag})`;
      case 'payload': return `(${this.expr(e.e)}).${e.field.cname}`;
      case 'bind': return `(${e.v} = ${this.expr(e.e)}, true)`;
      case 'let_in': return `(${e.v} = ${this.expr(e.value)}, ${this.expr(e.body)})`;
      case 'match_val': {
        const lines = [`${e.temp} = ${this.expr(e.subject)};`];
        for (const a of e.arms) lines.push(`if (${this.expr(a.test)}) return ${this.expr(a.value)};`);
        lines.push(`return R.crash(${line}, "no arm of this match covers the value");`);
        return this.block(lines);
      }
      case 'hof': return this.hof(e);
      case 'error': throw new Error('jsgen: reached an expression with an error');
    }
    throw new Error('jsgen: unknown expression ' + e.k);
  }

  asText(e) {
    if (prune(e.t).k === 'text') return this.expr(e);
    return this.showRaw(e.t, this.expr(e));
  }

  /** print(...): every argument is evaluated before any output, like a call */
  print(e) {
    const vals = e.values.map((v) => this.expr(v));
    const descs = e.values.map((v) => {
      const t = settle(v.t);
      return t.k === 'text' ? 'null' : this.d(t);
    });
    const end = e.end ? this.expr(e.end) : 'null';
    const v = this.fresh();
    return `((${v}) => R.print(${v}.map((x, i) => (${'['}${descs.join(', ')}${']'})[i] === null ? x : R.show((${'['}${descs.join(', ')}${']'})[i], x, false)), ${end}))([${vals.join(', ')}])`;
  }

  interp(e) {
    const parts = e.parts.map((part) => {
      if (part.lit !== undefined) return str(part.lit);
      const t = settle(part.e.t);
      if (part.spec) {
        if (t.k === 'int') return `R.fmtIntSpec(${this.expr(part.e)}, ${str(part.spec)})`;
        if (t.k === 'float') return `R.fmtFloatSpec(${this.expr(part.e)}, ${str(part.spec)})`;
        return `R.fmtTextSpec(${this.asText(part.e)}, ${str(part.spec)})`;
      }
      return this.showRaw(t, this.expr(part.e));
    });
    return parts.length ? `(${parts.join(' + ')})` : '""';
  }

  arith(e) {
    const a = this.expr(e.a);
    const b = this.expr(e.b);
    const line = e.line || 0;
    if (prune(e.t).k === 'int') {
      const fn = { '+': 'add', '-': 'sub', '*': 'mul', '//': 'idiv', '%': 'mod', '^': 'ipow' }[e.op];
      if (!fn) throw new Error('jsgen: bad arithmetic ' + e.op);
      return `R.${fn}(${a}, ${b}, ${line})`;
    }
    switch (e.op) {
      case '+': case '-': case '*': case '/': return `(${a} ${e.op} ${b})`;
      case '//': return `Math.floor(${a} / ${b})`;
      case '%': return `R.fmod(${a}, ${b})`;
      case '^': return `Math.pow(${a}, ${b})`;
    }
    throw new Error('jsgen: bad arithmetic ' + e.op);
  }

  cmp(e) {
    const t = settle(e.a.t);
    const a = this.expr(e.a);
    const b = this.expr(e.b);
    if (e.op === '==' || e.op === '!=') {
      const eq = this.eqJS(t, a, b);
      return e.op === '==' ? eq : `(!${eq})`;
    }
    if (t.k === 'int' || t.k === 'float' || t.k === 'bool') return `(${a} ${e.op} ${b})`;
    if (t.k === 'text') return `(R.cmpText(${a}, ${b}) ${e.op} 0)`;
    return `(R.cmp(${this.d(t)}, ${a}, ${b}) ${e.op} 0)`;
  }

  objRef(obj, line, fieldName) {
    if (obj.k === 'me') return 'me';
    return this.notNone(obj, this.expr(obj), line, `cannot read field \`${fieldName}\` of \`none\``);
  }

  notNone(obj, c, line, message) {
    const t = prune(obj.t);
    if (obj.k === 'me' || t.k !== 'thing') return c;
    if (t.nullable) return `R.nn(${c}, ${line}, ${str(message)})`;
    if (obj.k === 'global') return `R.nn(${c}, ${line}, ${str(`\`${obj.name.slice(2)}\` is used before its declaration has run`)})`;
    return c;
  }

  builtin(e) {
    const a = e.args.map((x) => this.expr(x));
    const line = e.line || 0;
    const op = e.op;
    const elemD = () => this.d(prune(e.args[0].t).of);
    switch (op) {
      case 'text.len': return `BigInt(R.textLen(${a[0]}))`;
      case 'text.upper': return `R.upper(${a[0]})`;
      case 'text.lower': return `R.lower(${a[0]})`;
      case 'text.trim': return `R.trim(${a[0]})`;
      case 'text.reversed': return `R.reversed(${a[0]})`;
      case 'text.capitalize': return `R.capitalize(${a[0]})`;
      case 'text.chars': return `R.chars(${a[0]})`;
      case 'text.lines': return `R.lines(${a[0]})`;
      case 'text.words': return `R.words(${a[0]})`;
      case 'text.is_number': return `R.isNumber(${a[0]})`;
      case 'text.is_empty': return `(${a[0]}.length === 0)`;
      case 'text.split': return `R.split(${a[0]}, ${a[1]}, ${line})`;
      case 'text.contains': return `${a[0]}.includes(${a[1]})`;
      case 'text.starts_with': return `${a[0]}.startsWith(${a[1]})`;
      case 'text.ends_with': return `${a[0]}.endsWith(${a[1]})`;
      case 'text.find': return `R.find(${a[0]}, ${a[1]})`;
      case 'text.count': return `R.count(${a[0]}, ${a[1]})`;
      case 'text.replace': return `R.replace(${a[0]}, ${a[1]}, ${a[2]})`;
      case 'text.repeat': return `R.repeat(${a[0]}, ${a[1]}, ${line})`;
      case 'text.parse_int': return `R.parseInt(${a[0]})`;
      case 'text.parse_float': return `R.parseFloat(${a[0]})`;

      case 'list.len': return `BigInt(${a[0]}.length)`;
      case 'list.is_empty': return `(${a[0]}.length === 0)`;
      case 'list.add': return `void ${a[0]}.push(${a[1]})`;
      case 'list.insert': return `R.insert(${a[0]}, ${a[1]}, ${a[2]})`;
      case 'list.pop': return `R.pop(${a[0]}, ${line})`;
      case 'list.first': return `R.first(${a[0]}, ${line})`;
      case 'list.last': return `R.last(${a[0]}, ${line})`;
      case 'list.sum': return prune(prune(e.args[0].t).of).k === 'int' ? `R.sumI(${a[0]}, ${line})` : `R.sumF(${a[0]})`;
      case 'list.min': return `R.lmin(${elemD()}, ${a[0]}, ${line})`;
      case 'list.max': return `R.lmax(${elemD()}, ${a[0]}, ${line})`;
      case 'list.pop_at': return `R.popAt(${a[0]}, ${a[1]}, ${line})`;
      case 'list.remove': return `R.lremove(${elemD()}, ${a[0]}, ${a[1]})`;
      case 'list.contains': return `(R.indexOf(${elemD()}, ${a[0]}, ${a[1]}) >= 0)`;
      case 'list.index_of': return `BigInt(R.indexOf(${elemD()}, ${a[0]}, ${a[1]}))`;
      case 'list.count': return `R.lcount(${elemD()}, ${a[0]}, ${a[1]})`;
      case 'list.add_all': return `void ${a[0]}.push(...${a[1]}.slice())`;
      case 'list.concat': return `${a[0]}.concat(${a[1]})`;
      case 'list.clear': return `void (${a[0]}.length = 0)`;
      case 'list.reverse': return `void ${a[0]}.reverse()`;
      case 'list.shuffle': return `R.shuffle(${a[0]})`;
      case 'list.sort': return `R.sort(${elemD()}, ${a[0]})`;
      case 'list.sorted': return `((l) => (R.sort(${elemD()}, l), l))(${a[0]}.slice())`;
      case 'list.reversed': return `${a[0]}.slice().reverse()`;
      case 'list.copy': return `${a[0]}.slice()`;
      case 'list.repeat': return `R.repeatList(${a[0]}, ${a[1]}, ${line})`;
      case 'list.join': return `${a[0]}.join(${a[1]})`;
      case 'list.unique': return `R.unique(${elemD()}, ${a[0]})`;

      case 'map.len': return `BigInt(${a[0]}.size)`;
      case 'map.is_empty': return `(${a[0]}.size === 0)`;
      case 'map.get': return `R.mgetOr(${a[0]}, ${a[1]}, ${a[2]})`;
      case 'map.get_opt': return `R.mgetOpt(${a[0]}, ${a[1]})`;
      case 'map.remove': return `${a[0]}.delete(${a[1]})`;
      case 'map.contains': return `${a[0]}.has(${a[1]})`;
      case 'map.keys': return `R.keys(${a[0]})`;
      case 'map.values': return `R.vals(${a[0]})`;
      case 'map.clear': return `${a[0]}.clear()`;
      case 'map.copy': return `R.mcopy(${a[0]})`;
      case 'set.add': return `${a[0]}.set(${a[1]}, true)`;
      case 'set.union': return `R.union(${a[0]}, ${a[1]})`;
      case 'set.intersect': return `R.intersect(${a[0]}, ${a[1]})`;
      case 'set.minus': return `R.minus(${a[0]}, ${a[1]})`;

      case 'abs': return prune(e.t).k === 'int' ? `R.absI(${a[0]}, ${line})` : `Math.abs(${a[0]})`;
      case 'min':
      case 'max': {
        const t = settle(e.t);
        if (t.k === 'int' || t.k === 'float') {
          const fn = op === 'min' ? 'R.minI' : 'R.maxI';
          return a.slice(1).reduce((acc, x) => `${fn}(${acc}, ${x})`, a[0]);
        }
        return a.slice(1).reduce((acc, x) => {
          const better = op === 'min' ? this.lessJS(t, 'q', 'p') : this.lessJS(t, 'p', 'q');
          return `((p, q) => ${better} ? q : p)(${acc}, ${x})`;
        }, a[0]);
      }
      case 'round': return `R.round(${a[0]}, ${line})`;
      case 'round.digits': return `R.roundDigits(${a[0]}, ${a[1]})`;
      case 'floor': return `R.toInt(Math.floor(${a[0]}), ${line}, "round")`;
      case 'ceil': return `R.toInt(Math.ceil(${a[0]}), ${line}, "round")`;
      case 'math.sqrt': return `Math.sqrt(${a[0]})`;
      case 'math.log': return `Math.log(${a[0]})`;
      case 'math.log10': return `Math.log10(${a[0]})`;
      case 'math.log2': return `Math.log2(${a[0]})`;
      case 'math.sin': case 'math.cos': case 'math.tan': case 'math.asin': case 'math.acos': case 'math.atan': case 'math.exp':
        return `Math.${op.slice(5)}(${a[0]})`;
      case 'math.atan2': return `Math.atan2(${a[0]}, ${a[1]})`;
      case 'int.float': return `R.toInt(${a[0]}, ${line}, "convert")`;
      case 'int.text': return `R.intOfText(${a[0]}, ${line})`;
      case 'int.bool': return `(${a[0]} ? 1n : 0n)`;
      case 'float.text': return `R.floatOfText(${a[0]}, ${line})`;
      case 'bool.text': return `R.boolOfText(${a[0]}, ${line})`;
      case 'char': return `R.char(${a[0]}, ${line})`;
      case 'code': return `R.code(${a[0]}, ${line})`;
      case 'hex': return `R.hex(${a[0]})`;
      case 'bin': return `R.bin(${a[0]})`;
      case 'time': return 'R.time()';
      case 'now': return 'R.now()';
      case 'shell': return `R.shell(${a[0]}, ${line})`;
      case 'format_time': return `R.formatTime(${a[0]}, ${a[1]})`;
      case 'input_lines': return 'R.inputLines()';
      case 'fail': return `R.crash(${line}, ${a[0]})`;
      case 'env': return `R.env(${a[0]})`;
      case 'clamp': return `R.clamp(${a[0]}, ${a[1]}, ${a[2]})`;
      case 'zip': return `((x, y) => x.slice(0, Math.min(x.length, y.length)).map((v, i) => [v, y[i]]))(${a[0]}, ${a[1]})`;
      case 'sleep': return `R.sleep(${a[0]})`;
      case 'exit': return `R.exit(${a[0]})`;
      case 'args': return 'R.args()';
      case 'read_file': return `R.readFile(${a[0]}, ${line})`;
      case 'write_file': return `R.writeFile(${a[0]}, ${a[1]}, false, ${line})`;
      case 'append_file': return `R.writeFile(${a[0]}, ${a[1]}, true, ${line})`;
      case 'file_exists': return `R.fileExists(${a[0]})`;
      case 'clear_screen': return 'R.clearScreen()';
      case 'hide_cursor': return 'R.cursor(false)';
      case 'show_cursor': return 'R.cursor(true)';
      case 'move_cursor': return `R.moveCursor(${a[0]}, ${a[1]})`;
      case 'terminal_width': return 'R.terminalSize(true)';
      case 'terminal_height': return 'R.terminalSize(false)';
      case 'key_pressed': return 'R.keyPressed()';
      case 'seed_random': return `R.seedRandom(${a[0]})`;
      case 'ansi': return `R.ansi(${this.asText(e.args[0])}, ${str(e.code)}, ${str(e.reset)})`;
    }
    throw new Error('jsgen: unknown builtin ' + op);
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
    const loop = (body) => this.loopHead(head, body, lines);
    const body = () => this.expr(e.body);
    const out = e.out;
    switch (op) {
      case 'map':
        lines.push(`${out} = [];`);
        loop([`${out}.push(${body()});`]);
        return this.block(lines, out);
      case 'find':
        lines.push(`${out} = null;`);
        loop([`if (${body()}) { ${out} = ${item}; break; }`]);
        return this.block(lines, out);
      case 'filter':
        lines.push(`${out} = [];`);
        loop([`if (${body()}) ${out}.push(${item});`]);
        return this.block(lines, out);
      case 'any':
        lines.push(`${out} = false;`);
        loop([`if (${body()}) { ${out} = true; break; }`]);
        return this.block(lines, out);
      case 'all':
        lines.push(`${out} = true;`);
        loop([`if (!${body()}) { ${out} = false; break; }`]);
        return this.block(lines, out);
      case 'count':
        lines.push(`${out} = 0n;`);
        loop([`if (${body()}) ${out}++;`]);
        return this.block(lines, out);
      case 'find_index': {
        const k = this.fresh();
        lines.push(`${out} = -1n; let ${k} = 0n;`);
        loop([`if (${body()}) { ${out} = ${k}; break; }`, `${k}++;`]);
        return this.block(lines, out);
      }
      case 'each':
        loop([`${body()};`]);
        return this.block(lines);
      case 'fold':
        lines.push(`${e.params[0]} = ${this.expr(e.init)};`);
        loop([`${e.params[0]} = ${body()};`]);
        return this.block(lines, e.params[0]);
      case 'sort_by': {
        const keys = this.fresh();
        lines.push(`const ${keys} = [];`);
        loop([`${keys}[${e.temps.idx}] = ${body()};`]);
        return this.block(lines, `R.argsort(${this.d(e.keyT)}, ${keys}).map((i) => ${coll}[i])`);
      }
      case 'min_by':
      case 'max_by': {
        const [bk, best, k] = [this.fresh(), this.fresh(), this.fresh()];
        lines.push(`if (${coll}.length === 0) R.crash(${e.line || 0}, "${op}() of an empty list");`);
        lines.push(`let ${bk} = null, ${best} = null;`);
        const better = op === 'min_by' ? this.lessJS(e.keyT, k, bk) : this.lessJS(e.keyT, bk, k);
        loop([`const ${k} = ${body()};`, `if (${e.temps.idx} === 0 || ${better}) { ${bk} = ${k}; ${best} = ${item}; }`]);
        return this.block(lines, best);
      }
    }
    throw new Error('jsgen: unknown collection function ' + op);
  }

  // ---- statements ----

  stmts(list, out, I) {
    for (const s of list) this.stmt(s, out, I);
  }

  /** debugger hook before a statement */
  hook(s, out, I) {
    if (this.options.debug && s.line) out.push(`${I}$dbg(${s.line});`);
  }

  stmt(s, out, I) {
    const line = s.line || 0;
    this.hook(s, out, I);
    switch (s.k) {
      case 'expr':
        out.push(`${I}${this.expr(s.e)};`);
        return;
      case 'assign':
        if (s.locals && s.locals.length) {
          out.push(`${I}{`);
          for (const v of s.locals) out.push(`${I}  let ${v.cname} = ${this.zero(v.type)};`);
          out.push(`${I}  ${s.target.name} = ${this.expr(s.e)};`);
          out.push(`${I}}`);
          return;
        }
        out.push(`${I}${s.target.name} = ${this.expr(s.e)};`);
        return;
      case 'set_index':
        out.push(`${I}R.lset(${this.expr(s.obj)}, ${this.expr(s.idx)}, ${this.expr(s.e)}, ${line});`);
        return;
      case 'set_key':
        out.push(`${I}${this.expr(s.obj)}.set(${this.expr(s.key)}, ${this.expr(s.e)});`);
        return;
      case 'set_field':
        out.push(`${I}${this.objRef(s.obj, line, s.field.name)}.${s.field.cname} = ${this.expr(s.e)};`);
        return;
      case 'update':
        this.update(s, out, I);
        return;
      case 'if':
        s.branches.forEach((b, i) => {
          out.push(`${I}${i ? '} else if' : 'if'} (${this.expr(b.c)}) {`);
          this.stmts(b.body, out, I + '  ');
        });
        if (s.else && s.else.length) {
          out.push(`${I}} else {`);
          this.stmts(s.else, out, I + '  ');
        }
        out.push(`${I}}`);
        return;
      case 'while':
        out.push(`${I}while (${this.expr(s.c)}) {`);
        this.stmts(s.body, out, I + '  ');
        out.push(`${I}}`);
        return;
      case 'forever':
        out.push(`${I}for (;;) {`);
        this.stmts(s.body, out, I + '  ');
        out.push(`${I}}`);
        return;
      case 'for_range':
      case 'for_list':
      case 'for_text':
      case 'for_map': {
        const body = [];
        this.stmts(s.body, body, I + '    ');
        const head = [];
        this.loopHead(s, body, head);
        out.push(...head.map((l) => I + l));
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
        const msg = s.msg ? this.asText(s.msg) : '""';
        out.push(`${I}R.check(${this.expr(s.c)}, ${line}, ${str(s.text)}, ${msg}, ${!!s.msg});`);
        return;
      }
    }
    throw new Error('jsgen: unknown statement ' + s.k);
  }

  update(s, out, I) {
    const tgt = s.target;
    if (tgt.k === 'local' || tgt.k === 'global') {
      this.cur.push(tgt.name);
      out.push(`${I}${tgt.name} = ${this.expr(s.e)};`);
      this.cur.pop();
      return;
    }
    const o = this.fresh();
    if (tgt.k === 'index') {
      const i = this.fresh();
      out.push(`${I}{ const ${o} = ${this.expr(tgt.obj)}; const ${i} = R.lidx(${o}, ${this.expr(tgt.idx)}, ${tgt.line || 0});`);
      this.cur.push(`${o}[${i}]`);
      out.push(`${I}  ${o}[${i}] = ${this.expr(s.e)}; }`);
      this.cur.pop();
      return;
    }
    if (tgt.k === 'key') {
      const k = this.fresh();
      out.push(`${I}{ const ${o} = ${this.expr(tgt.obj)}; const ${k} = ${this.expr(tgt.key)};`);
      this.cur.push(`R.mget(${this.d(prune(tgt.obj.t).key)}, ${o}, ${k}, ${tgt.line || 0})`);
      out.push(`${I}  ${o}.set(${k}, ${this.expr(s.e)}); }`);
      this.cur.pop();
      return;
    }
    if (tgt.k === 'field') {
      out.push(`${I}{ const ${o} = ${this.objRef(tgt.obj, tgt.line, tgt.field.name)};`);
      this.cur.push(`${o}.${tgt.field.cname}`);
      out.push(`${I}  ${o}.${tgt.field.cname} = ${this.expr(s.e)}; }`);
      this.cur.pop();
      return;
    }
    throw new Error('jsgen: bad update target ' + tgt.k);
  }

  /** a loop over a range, list, text or map around `body` (lines of JavaScript) */
  loopHead(h, body, out) {
    switch (h.k) {
      case 'for_range': {
        const r = h.range;
        const isFloat = prune(h.t).k === 'float';
        const [from, to, step, n, c] = [this.fresh(), this.fresh(), this.fresh(), this.fresh(), this.fresh()];
        const incl = r.kind === 'to';
        const known = !r.step ? 1 : r.step.k === 'int' || r.step.k === 'float' ? Math.sign(Number(r.step.v)) : 0;
        out.push(`{ const ${from} = ${this.expr(r.from)}, ${to} = ${this.expr(r.to)}, ${step} = ${r.step ? this.expr(r.step) : isFloat ? '1' : '1n'};`);
        if (!known) out.push(`  if (${step} == 0) R.crash(${r.line || 0}, "range step cannot be zero");`);
        if (isFloat) {
          out.push(`  const ${n} = R.frangeCount(${from}, ${to}, ${step}, ${incl});`);
          out.push(`  for (let ${c} = 0; ${c} < ${n}; ${c}++) {`);
          out.push(`    ${h.v} = ${from} + ${c} * ${step};`);
        } else {
          out.push(`  const ${n} = R.rangeCount(${from}, ${to}, ${step}, ${incl});`);
          out.push(`  for (let ${c} = 0n; ${c} < ${n}; ${c}++) {`);
          out.push(`    ${h.v} = ${from} + ${c} * ${step};`);
        }
        out.push(...body);
        out.push('  }');
        out.push('}');
        return;
      }
      case 'for_list':
        out.push(`${h.collTemp} = ${this.expr(h.coll)};`);
        out.push(`for (${h.idxTemp} = 0; ${h.idxTemp} < ${h.collTemp}.length; ${h.idxTemp}++) {`);
        out.push(`  ${h.item} = ${h.collTemp}[${h.idxTemp}];`);
        if (h.idx) out.push(`  ${h.idx} = BigInt(${h.idxTemp});`);
        out.push(...body);
        out.push('}');
        return;
      case 'for_text': {
        const cp = this.fresh();
        out.push(`${h.collTemp} = ${this.expr(h.coll)}; ${h.posTemp} = 0;${h.idx ? ` ${h.idx} = -1n;` : ''}`);
        out.push(`while (${h.posTemp} < ${h.collTemp}.length) {`);
        out.push(`  const ${cp} = ${h.collTemp}.codePointAt(${h.posTemp}); ${h.ch} = String.fromCodePoint(${cp}); ${h.posTemp} += ${cp} > 0xffff ? 2 : 1;`);
        if (h.idx) out.push(`  ${h.idx}++;`);
        out.push(...body);
        out.push('}');
        return;
      }
      case 'for_map': {
        const ent = this.fresh();
        out.push(`${h.collTemp} = ${this.expr(h.coll)};`);
        out.push(`for (const ${ent} of ${h.collTemp}.values()) {`);
        out.push(`  ${h.key} = ${ent}.k;`);
        if (h.val) out.push(`  ${h.val} = ${ent}.v;`);
        out.push(...body);
        out.push('}');
        return;
      }
    }
    throw new Error('jsgen: bad loop ' + h.k);
  }

  // ---- functions and the program ----

  locals(vars, I) {
    return vars.map((v) => `${I}let ${v.cname} = ${this.zero(v.type)};`);
  }

  function(inst) {
    const params = [];
    if (inst.thing) params.push('me');
    for (const p of inst.params) params.push(p.cname);
    const body = [];
    this.stmts(inst.body, body, '  ');
    const out = [`function ${inst.cname}(${params.join(', ')}) {`];
    // the locals first: the debugger's frame reads them
    out.push(...this.locals(inst.locals, '  '));
    if (this.options.debug) {
      const name = inst.thing ? `${inst.thing.name}.${inst.name}` : inst.name || inst.cname;
      out.push(`  $enter(${str(name)}, () => ({ ${this.frameVars(inst.params, inst.locals, inst.thing)} }));`, '  try {');
    }
    out.push(...body);
    if (this.options.debug) out.push('  } finally { $leave(); }');
    out.push('}');
    return out.join('\n');
  }

  /** for the debugger: the variables a frame shows, by their Anvil names */
  frameVars(params, locals, owner) {
    const named = [...params, ...locals].filter((v) => v.name && !v.name.startsWith('$'));
    const parts = named.map((v) => `${str(v.name)}: [${this.d(v.type)}, () => ${v.cname}]`);
    if (owner) parts.unshift(`self: [${this.d({ k: owner.kind === 'enum' ? 'enum' : 'thing', info: owner })}, () => me]`);
    return parts.join(', ');
  }

  lambda(lam) {
    const outer = lam.captures.map((c) => c.to);
    if (lam.self) outer.push('me');
    const params = lam.params.map((p) => p.cname);
    const out = [`function ${lam.cname}(${outer.join(', ')}) {`, `  return function (${params.join(', ')}) {`];
    out.push(...this.locals(lam.locals, '    '));
    out.push(`    return ${this.expr(lam.body)};`);
    out.push('  };', '}');
    return out.join('\n');
  }

  emit() {
    const ir = this.ir;
    const fns = ir.instances.map((inst) => this.function(inst));
    for (const lam of ir.lambdas || []) fns.push(this.lambda(lam));
    for (const ref of ir.fnRefs || []) fns.push(`const ${ref.cname} = ${ref.inst.cname};`);
    for (const info of ir.things) this.d({ k: 'thing', info });
    for (const info of ir.enums || []) this.d({ k: 'enum', info });

    const main = [];
    const own = ir.globals.filter((g) => !g.shared);
    const shared = ir.globals.filter((g) => g.shared);
    let program;
    if (this.options.test && ir.tests && ir.tests.length) {
      const tests = ir.tests.map((t, i) => {
        const body = [];
        this.stmts(t.body, body, '  ');
        return [`function $test${i}() {`, ...this.locals(t.locals, '  '), ...body, '}'].join('\n');
      });
      main.push(...tests);
      for (const g of own) main.push(`let ${g.cname} = ${this.zero(g.type)};`);
      for (const g of shared) main.push(`let ${g.cname} = ${this.empty(g.type)};`);
      this.stmts((ir.globalInits || []).filter((g) => g.global && g.global.shared), main, '');
      ir.tests.forEach((t, i) => {
        main.push(`R.write(${str(`test ${t.name} ... `)}); R.flush();`, `$test${i}();`, `R.write("ok"); R.lineEnd();`);
      });
      main.push(`R.write(${str(`${ir.tests.length} test${ir.tests.length === 1 ? '' : 's'} passed`)}); R.lineEnd();`);
      program = main;
    } else {
      main.push(...this.locals(ir.mainLocals, ''));
      for (const g of own) main.push(`let ${g.cname} = ${this.zero(g.type)};`);
      for (const g of shared) main.push(`let ${g.cname} = ${this.empty(g.type)};`);
      if (this.options.debug) main.push(`$enter("main", () => ({ ${this.frameVars([], [...ir.mainLocals, ...ir.globals.map((g) => ({ ...g, name: g.name || g.cname.replace(/^g_/, '') }))], null)} }));`);
      this.stmts(ir.main, main, '');
      program = main;
    }

    // descriptors last: generating the code above registers every type it uses
    const decls = [];
    const patches = [];
    for (const e of this.descs.values()) {
      decls.push(`const ${e.id} = ${e.decl};`);
      patches.push(...e.patches);
    }
    for (const info of ir.enums || []) {
      for (const v of info.variants) if (!v.fields.length) decls.push(`const ${info.cname}_${v.tag} = { tag: ${v.tag} };`);
    }
    return ['"use strict";', ...decls, ...patches, ...fns, ...program].join('\n');
  }
}

