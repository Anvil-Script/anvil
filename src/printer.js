// Anvil printer: AST -> canonical source. Used by `anvil fmt` and by the
// editor to write code back from the node graph. With `positions: true` it
// records each node's new span, so later diagnostics point into the output.

const DECLS = new Set(['Fn', 'Type', 'Enum', 'Test', 'Extern']);

export const PREC = {
  Lambda: 0, IfExpr: 0, MatchExpr: 0,
  Pipe: 1,
  or: 2, and: 3, not: 4,
  Compare: 5, Is: 5,
  '??': 5.5,
  Range: 6,
  '+': 7, '-': 7,
  '*': 8, '/': 8, '//': 8, '%': 8,
  Cast: 9,
  neg: 10,
  '**': 11,
  postfix: 12,
  atom: 13,
};

export function precedence(n) {
  switch (n.type) {
    case 'Lambda': return n.shorthand ? precedence(n.body) : 0;
    case 'IfExpr': case 'MatchExpr': return 0;
    case 'Pipe': return PREC.Pipe;
    case 'Binary': return PREC[n.op];
    case 'Unary': return n.op === 'not' ? PREC.not : PREC.neg;
    case 'Compare': case 'Is': return PREC.Compare;
    case 'Range': return PREC.Range;
    case 'Cast': return PREC.Cast;
    case 'Call': case 'Index': case 'Field': return PREC.postfix;
    case 'Int': case 'Float': return String(n.raw ?? n.value).startsWith('-') ? PREC.neg : PREC.atom;
    default: return PREC.atom;
  }
}

export function print(program, options = {}) {
  const p = new Printer(options);
  p.program(program);
  return p.out;
}

export function printExpr(expr, options = {}) {
  const p = new Printer(options);
  p.expr(expr, 0);
  return p.out;
}

export function printType(t) {
  if (!t) return '';
  let s;
  switch (t.type) {
    case 'TList': s = `[${printType(t.of)}]`; break;
    case 'TMap': s = `{${printType(t.key)}: ${printType(t.value)}}`; break;
    case 'TFn': s = `(${t.params.map(printType).join(', ')}) -> ${printType(t.ret)}`; break;
    case 'TSet': s = `{${printType(t.of)}}`; break;
    case 'TTuple': s = `(${t.items.map(printType).join(', ')})`; break;
    default: s = t.name;
  }
  return t.nullable ? s + '?' : s;
}

export function printPattern(p) {
  switch (p.type) {
    case 'PWild': return '_';
    case 'PTuple': return `(${p.items.map(printPattern).join(', ')})`;
    case 'PNone': return 'none';
    case 'PBind': return p.name;
    case 'PLit': return printExpr(p.value);
    case 'PRange': return `${printExpr(p.from)}${p.inclusive ? '..=' : '..'}${printExpr(p.to)}`;
    case 'PVariant': {
      const head = p.enumName ? `${p.enumName}.${p.name}` : p.name;
      return p.args.length ? `${head}(${p.args.map(printPattern).join(', ')})` : head;
    }
  }
  return '?';
}

export function formatNumber(n) {
  if (n.raw !== undefined && n.raw !== null && n.raw !== '') return n.raw;
  if (n.type === 'Int') return String(n.value);
  const s = String(n.value);
  return /[.eE]|Infinity|NaN/.test(s) ? s : s + '.0';
}

const OUT_ESCAPES = { '\\': '\\\\', '"': '\\"', '\n': '\\n', '\t': '\\t', '\r': '\\r', '\0': '\\0', '\x1b': '\\e', '{': '{{', '}': '}}' };

export function escapeText(text, triple = false) {
  let out = '';
  for (const ch of text) {
    if (triple && (ch === '\n' || ch === '"')) out += ch;
    else if (OUT_ESCAPES[ch]) out += OUT_ESCAPES[ch];
    else if (ch < ' ' || ch === '\x7f') out += `\\u{${ch.codePointAt(0).toString(16)}}`;
    else out += ch;
  }
  return out;
}

class Printer {
  constructor(options) {
    this.out = '';
    this.positions = !!options.positions;
    this.level = 0;
  }

  w(s) {
    this.out += s;
  }
  column() {
    return this.out.length - (this.out.lastIndexOf('\n') + 1);
  }
  nl() {
    this.out += '\n';
  }
  ind() {
    return '    '.repeat(this.level);
  }
  mark(node, from) {
    if (this.positions && node && typeof node === 'object') {
      node.start = from;
      node.end = this.out.length;
    }
  }

  program(program) {
    const body = program.body;
    // a declaration and the comments right above it print as one group
    const groupStart = new Set();
    const inGroup = new Set();
    for (let j = 0; j < body.length; j++) {
      if (!DECLS.has(body[j].type)) continue;
      let k = j;
      while (k > 0 && body[k - 1].type === 'Comment' && !body[k].blank && !inGroup.has(k - 1)) k--;
      groupStart.add(k);
      for (let m = k; m <= j; m++) inGroup.add(m);
    }
    body.forEach((s, i) => {
      if (i > 0) {
        let blank;
        if (groupStart.has(i)) blank = true;
        else if (inGroup.has(i)) blank = false;
        else blank = DECLS.has(body[i - 1].type) || !!s.blank;
        if (blank) this.nl();
      }
      this.stmt(s);
    });
    if (this.positions) {
      program.start = 0;
      program.end = this.out.length;
    }
  }

  body(stmts) {
    this.level++;
    stmts.forEach((s, i) => {
      if (i > 0 && s.blank) this.nl();
      this.stmt(s);
    });
    if (!stmts.length) {
      this.w(this.ind() + '-- empty');
      this.nl();
    }
    this.level--;
  }

  trailing(s) {
    if (s.comment !== undefined && s.comment !== null) this.w('  --' + s.comment);
  }

  stmt(s, inline = false) {
    const I = this.ind();
    if (!inline) this.w(I);
    const from = this.out.length;
    switch (s.type) {
      case 'Comment':
        this.w('--' + s.text);
        this.mark(s, from);
        this.nl();
        return;
      case 'Let':
        this.w((s.mutable ? 'var ' : 'let ') + (s.names ? `(${s.names.join(', ')})` : s.name));
        if (s.annot) this.w(': ' + printType(s.annot));
        if (s.value) {
          this.w(' = ');
          this.expr(s.value, 0, true);
        }
        break;
      case 'Assign':
        this.expr(s.target, 0);
        this.w(` ${s.op} `);
        this.expr(s.value, 0, true);
        break;
      case 'ExprStmt':
        this.expr(s.expr, 0, true);
        break;
      case 'Break':
        this.w('break');
        break;
      case 'Continue':
        this.w('continue');
        break;
      case 'Return':
        this.w('return');
        if (s.value) {
          this.w(' ');
          this.expr(s.value, 0, true);
        }
        break;
      case 'Assert':
        this.w('assert ');
        this.expr(s.cond, 0);
        if (s.message) {
          this.w(', ');
          this.expr(s.message, 0);
        }
        break;
      case 'Use':
        this.w(`use "${escapeText(s.path)}"`);
        break;
      case 'If':
        s.branches.forEach((b, i) => {
          if (i) this.w(I + 'else ');
          this.w('if ');
          this.expr(b.cond, 0);
          if (i === 0) this.trailing(s);
          this.nl();
          this.body(b.body);
        });
        if (s.else) {
          this.w(I + 'else');
          this.nl();
          this.body(s.else);
        }
        this.mark(s, from);
        return;
      case 'While':
        this.w('while ');
        this.expr(s.cond, 0);
        return this.compound(s, from);
      case 'Loop':
        this.w('loop');
        return this.compound(s, from);
      case 'For':
        this.w(`for ${[...s.vars, ...(s.pattern ? [`(${s.pattern.join(', ')})`] : [])].join(', ')} in `);
        this.expr(s.iter, 0);
        return this.compound(s, from);
      case 'Match':
        this.w('match ');
        this.expr(s.subject, 0);
        this.trailing(s);
        this.nl();
        this.arms(s.arms, s.aligned);
        this.mark(s, from);
        return;
      case 'Fn':
        this.fn(s, from);
        return;
      case 'Test':
        this.w('test ');
        this.expr(s.name, 0);
        return this.compound(s, from);
      case 'Extern': {
        this.w('extern' + (s.header !== null && s.header !== undefined ? ` "${escapeText(s.header)}"` : ''));
        this.trailing(s);
        this.nl();
        this.level++;
        for (const m of s.members) {
          this.w(this.ind());
          if (m.type === 'Comment') this.w('--' + m.text);
          else if (m.type === 'Link' || m.type === 'Pkg') this.w(`${m.type === 'Link' ? 'link' : 'pkg'} "${escapeText(m.value)}"`);
          else {
            this.w(`fn ${m.name}(${m.params.map((p) => p.name + (p.annot ? ': ' + printType(p.annot) : '')).join(', ')})`);
            if (m.returns) this.w(' -> ' + printType(m.returns));
          }
          this.nl();
        }
        this.level--;
        this.mark(s, from);
        return;
      }
      case 'Type':
      case 'Enum': {
        this.w(`${s.type === 'Type' ? 'type' : 'enum'} ${s.name}`);
        this.trailing(s);
        this.nl();
        this.level++;
        s.members.forEach((m, i) => {
          const prev = s.members[i - 1];
          if (i > 0 && (m.blank || m.type === 'Fn' || (prev && prev.type === 'Fn'))) this.nl();
          if (m.type === 'Field' || m.type === 'Variant') {
            this.w(this.ind());
            const f = this.out.length;
            this.w(m.name);
            if (m.type === 'Field') {
              if (m.annot) this.w(': ' + printType(m.annot));
              if (m.default) {
                this.w(' = ');
                this.expr(m.default, 0);
              }
            } else if (m.fields.length) {
              this.w('(' + m.fields.map((f) => `${f.name}: ${printType(f.annot)}`).join(', ') + ')');
            }
            this.trailing(m);
            this.mark(m, f);
            this.nl();
          } else this.stmt(m);
        });
        this.level--;
        this.mark(s, from);
        return;
      }
      default:
        throw new Error('printer: unknown statement ' + s.type);
    }
    this.trailing(s);
    this.mark(s, from);
    this.nl();
  }

  compound(s, from) {
    this.trailing(s);
    this.nl();
    this.body(s.body);
    this.mark(s, from);
  }

  fn(s, from) {
    this.w(`fn ${s.name}(`);
    s.params.forEach((p, i) => {
      if (i) this.w(', ');
      const f = this.out.length;
      this.w(p.name);
      if (p.annot) this.w(': ' + printType(p.annot));
      if (p.default) {
        this.w(' = ');
        this.expr(p.default, 0);
      }
      if (this.positions) {
        p.start = f;
        p.end = this.out.length;
      }
    });
    this.w(')');
    if (s.returns) this.w(' -> ' + printType(s.returns));
    if (s.expr) {
      this.w(' = ');
      this.expr(s.expr, 0, true);
      this.trailing(s);
      this.mark(s, from);
      this.nl();
      return;
    }
    this.trailing(s);
    this.nl();
    this.body(s.body);
    this.mark(s, from);
  }

  pattern(p) {
    const from = this.out.length;
    switch (p.type) {
      case 'PLit':
        this.expr(p.value, 0);
        break;
      case 'PRange':
        this.expr(p.from, 0);
        this.w(p.inclusive ? '..=' : '..');
        this.expr(p.to, 0);
        break;
      case 'PVariant':
        this.w(p.enumName ? `${p.enumName}.${p.name}` : p.name);
        if (p.args.length) {
          this.w('(');
          p.args.forEach((x, i) => {
            if (i) this.w(', ');
            this.pattern(x);
          });
          this.w(')');
        }
        break;
      default:
        this.w(printPattern(p));
    }
    this.mark(p, from);
  }

  /** match arms; arrows the author lined up stay lined up */
  arms(arms, aligned = false) {
    this.level++;
    const head = (a) => a.patterns.map(printPattern).join(' | ') + (a.guard ? ' if ' + printExpr(a.guard) : '');
    const oneLine = arms.every((a) => !a.body || a.inline);
    const width = Math.max(...arms.map((a) => head(a).length));
    const align = aligned && oneLine && arms.length > 1;
    for (const a of arms) {
      this.w(this.ind());
      const f = this.out.length;
      a.patterns.forEach((p, i) => {
        if (i) this.w(' | ');
        this.pattern(p);
      });
      if (a.guard) {
        this.w(' if ');
        this.expr(a.guard, PREC.Pipe);
      }
      if (align) this.w(' '.repeat(width - (this.out.length - f)));
      if (a.body && !a.inline) {
        this.w(' =>');
        this.nl();
        this.body(a.body);
      } else if (a.body) {
        this.w(' => ');
        this.stmt(a.body[0], true);
      } else {
        this.w(' => ');
        this.expr(a.value, 0, true);
        this.nl();
      }
      if (this.positions) {
        a.start = f;
        a.end = this.out.length - 1;
      }
    }
    this.level--;
  }

  /** print `n` where the context needs precedence `min`; `top` allows multi-line forms */
  expr(n, min, top = false) {
    const wrap = precedence(n) < min || (n.parens && n.type !== 'Name' && !/^(Int|Float|Str|Bool|None|List|Map|Call|Field|Index)$/.test(n.type));
    if (wrap) this.w('(');
    const from = this.out.length;
    this.inner(n, top && !wrap);
    this.mark(n, from);
    if (wrap) this.w(')');
  }

  inner(n, top) {
    switch (n.type) {
      case 'Int':
      case 'Float':
        this.w(formatNumber(n));
        return;
      case 'Bool':
        this.w(n.value ? 'true' : 'false');
        return;
      case 'None':
        this.w('none');
        return;
      case 'Self':
        this.w('self');
        return;
      case 'It':
        return;
      case 'Name':
        this.w(n.name);
        return;
      case 'Str': {
        const q = n.triple ? '"""' : '"';
        this.w(n.triple === 'block' ? q + '\n' : q);
        for (const part of n.parts) {
          if (part.lit !== undefined) this.w(escapeText(part.lit, !!n.triple));
          else {
            this.w('{');
            this.expr(part.expr, 0);
            if (part.spec) this.w(':' + part.spec);
            this.w('}');
          }
        }
        this.w(q);
        return;
      }
      case 'Field':
        this.expr(n.obj, PREC.postfix);
        this.w('.' + n.name);
        return;
      case 'Call':
        this.expr(n.callee, PREC.postfix);
        this.w('(');
        n.args.forEach((a, i) => {
          if (i) this.w(', ');
          if (a.name) this.w(a.name + ': ');
          this.expr(a.value, 0);
        });
        this.w(')');
        return;
      case 'Index':
        this.expr(n.obj, PREC.postfix);
        this.w('[');
        this.expr(n.index, 0);
        this.w(']');
        return;
      case 'Unary':
        if (n.op === 'not') {
          this.w('not ');
          this.expr(n.expr, PREC.not);
        } else {
          this.w('-');
          const neg = n.expr.type === 'Unary' && n.expr.op === '-';
          if (neg) this.w('(');
          this.expr(n.expr, PREC.neg);
          if (neg) this.w(')');
        }
        return;
      case 'Binary': {
        const p = PREC[n.op];
        if (n.op === '**') {
          this.expr(n.left, PREC.postfix);
          this.w(' ** ');
          this.expr(n.right, PREC.neg);
          return;
        }
        this.expr(n.left, p);
        this.w(` ${n.op} `);
        this.expr(n.right, p + 1);
        return;
      }
      case 'Compare':
        n.items.forEach((item, i) => {
          if (i) this.w(` ${n.ops[i - 1]} `);
          this.expr(item, PREC.Compare + 1);
        });
        return;
      case 'Is':
        this.expr(n.expr, PREC.Compare + 1);
        this.w(n.negate ? ' is not ' : ' is ');
        this.w(printPattern(n.pattern));
        return;
      case 'Range':
        if (n.from) this.expr(n.from, PREC['+']);
        this.w(n.inclusive ? '..=' : '..');
        if (n.to) this.expr(n.to, PREC['+']);
        if (n.step) {
          this.w(' by ');
          this.expr(n.step, PREC['+']);
        }
        return;
      case 'Cast':
        this.expr(n.expr, PREC.Cast);
        this.w(' as ' + printType(n.to));
        return;
      case 'Pipe': {
        // a chain of three or more stages goes one stage per line
        const stages = [];
        let cur = n;
        while (cur.type === 'Pipe') {
          stages.unshift(cur.right);
          cur = cur.left;
        }
        const multi = top && stages.length >= 2 && this.column() + printExpr(n).length > 92;
        this.expr(cur, PREC.Pipe);
        for (const st of stages) {
          if (multi) {
            this.nl();
            this.w('    '.repeat(this.level + 1) + '|> ');
          } else this.w(' |> ');
          this.expr(st, PREC.postfix);
        }
        return;
      }
      case 'Lambda':
        if (n.shorthand) {
          this.expr(n.body, 0);
          return;
        }
        if (n.paramTypes) this.w(`(${n.params.map((p, i) => (n.paramTypes[i] ? `${p}: ${printType(n.paramTypes[i])}` : p)).join(', ')})`);
        else this.w(n.params.length === 1 ? n.params[0] : `(${n.params.join(', ')})`);
        this.w(' => ');
        this.expr(n.body, 0);
        return;
      case 'IfExpr':
        this.w('if ');
        this.expr(n.cond, PREC.Pipe);
        this.w(' then ');
        this.expr(n.then, 0);
        this.w(' else ');
        this.expr(n.else, 0);
        return;
      case 'MatchExpr':
        this.w('match ');
        this.expr(n.subject, PREC.Pipe);
        this.nl();
        this.arms(n.arms, n.aligned);
        this.out = this.out.replace(/\n$/, '');
        return;
      case 'List':
        this.w('[');
        n.items.forEach((x, i) => {
          if (i) this.w(', ');
          this.expr(x, 0);
        });
        this.w(']');
        return;
      case 'Tuple':
        this.w('(');
        n.items.forEach((x, i) => {
          if (i) this.w(', ');
          this.expr(x, 0);
        });
        this.w(')');
        return;
      case 'Set':
        this.w('{');
        n.items.forEach((x, i) => {
          if (i) this.w(', ');
          this.expr(x, 0);
        });
        this.w('}');
        return;
      case 'Map':
        this.w('{');
        n.entries.forEach((e, i) => {
          if (i) this.w(', ');
          this.expr(e.key, 0);
          this.w(': ');
          this.expr(e.value, 0);
        });
        this.w('}');
        return;
      default:
        throw new Error('printer: unknown expression ' + n.type);
    }
  }
}
