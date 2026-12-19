// Anvil parser: tokens -> AST. The editor's node graph is a view of this same
// AST, so every node keeps its source span.

import { lex, AnvilError, KEYWORDS } from './lexer.js';

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '//=', '%=', '**=']);
const COMPARE_OPS = new Set(['==', '!=', '<', '>', '<=', '>=']);

// habits from other languages, and what Anvil writes instead
const FOREIGN = {
  def: 'functions are declared with `fn`',
  function: 'functions are declared with `fn`',
  func: 'functions are declared with `fn`',
  class: 'records are declared with `type`',
  struct: 'records are declared with `type`',
  elif: 'write `else if`',
  const: 'use `let` for a value that never changes',
  lambda: 'write a lambda as `x => x * 2`',
  switch: 'use `match`',
  import: 'use `use "file.anvil"` to include another file',
  from: 'use `use "file.anvil"` to include another file',
  pass: 'an empty block is not needed; remove the line, or write a `--` comment',
};

export function parse(src) {
  return new Parser(lex(src)).program();
}

export function parseExpression(src, offset = 0) {
  let tokens;
  try {
    tokens = lex(src);
  } catch (error) {
    if (error instanceof AnvilError) error.span = { start: error.span.start + offset, end: error.span.end + offset };
    throw error;
  }
  for (const t of tokens) {
    t.s += offset;
    t.e += offset;
  }
  const p = new Parser(tokens);
  const expr = p.expr();
  while (p.at('newline') || p.at('comment')) p.i++;
  if (!p.at('eof')) p.fail(`expected end of expression, found ${p.describe(p.peek())}`);
  return expr;
}

/** a type written as text, like `[int]` or `Item?` */
export function parseType(src) {
  const p = new Parser(lex(src));
  const t = p.type();
  while (p.at('newline')) p.i++;
  if (!p.at('eof')) p.fail(`expected end of type, found ${p.describe(p.peek())}`);
  return t;
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.i = 0;
    this.inFn = 0;
    this.loops = 0;
  }

  // ---- tokens ----

  peek(k = 0) {
    return this.tokens[Math.min(this.i + k, this.tokens.length - 1)];
  }
  next() {
    return this.tokens[this.i++];
  }
  prev() {
    return this.tokens[this.i - 1];
  }
  at(t, v) {
    const tok = this.peek();
    return tok.t === t && (v === undefined || tok.v === v);
  }
  atKw(word, k = 0) {
    const tok = this.peek(k);
    return tok.t === 'name' && tok.v === word;
  }
  atOp(op, k = 0) {
    const tok = this.peek(k);
    return tok.t === 'op' && tok.v === op;
  }
  eatOp(op) {
    return this.atOp(op) ? this.next() : null;
  }
  eatKw(word) {
    return this.atKw(word) ? this.next() : null;
  }
  describe(tok) {
    switch (tok.t) {
      case 'eof': return 'end of file';
      case 'newline': return 'end of line';
      case 'indent': return 'an indented block';
      case 'dedent': return 'end of block';
      case 'string': return 'a string';
      case 'int':
      case 'float': return `\`${tok.raw}\``;
      case 'comment': return 'a comment';
      default: return `\`${tok.v}\``;
    }
  }
  fail(message, tok, help) {
    tok = tok || this.peek();
    throw new AnvilError(message, { start: tok.s, end: Math.max(tok.e, tok.s + 1) }, help);
  }
  expectOp(op, context) {
    if (this.atOp(op)) return this.next();
    const tok = this.peek();
    this.fail(`expected \`${op}\`${context ? ' ' + context : ''}, found ${this.describe(tok)}`, tok);
  }
  expectKw(word, context) {
    if (this.atKw(word)) return this.next();
    this.fail(`expected \`${word}\`${context ? ' ' + context : ''}, found ${this.describe(this.peek())}`);
  }
  expectName(what = 'a name') {
    const tok = this.peek();
    if (tok.t === 'name' && !tok.kw) return this.next();
    if (tok.t === 'name') this.fail(`\`${tok.v}\` is a keyword and cannot be used as ${what}`, tok);
    this.fail(`expected ${what}, found ${this.describe(tok)}`, tok);
  }
  node(type, startTok, props) {
    const n = { type, start: startTok.s ?? startTok.start, end: this.prev().e };
    return Object.assign(n, props);
  }

  // ---- blocks ----

  program() {
    const body = [];
    while (!this.at('eof')) {
      if (this.at('newline') || this.at('dedent')) {
        this.i++;
        continue;
      }
      if (this.at('indent')) {
        const stray = this.strayComments();
        if (stray) {
          body.push(...stray);
          continue;
        }
        this.fail('unexpected indentation', this.peek(), 'only lines inside a block are indented');
      }
      body.push(this.statement(true));
    }
    return { type: 'Program', body, start: 0, end: this.tokens[this.tokens.length - 1].e };
  }

  /** NEWLINE INDENT statements DEDENT */
  block(context) {
    if (this.atOp(':')) this.fail('unexpected `:`; a block starts on the next line, indented, without a colon', this.peek(), 'remove the `:`');
    let trailing = null;
    if (this.at('comment')) trailing = this.next();
    if (!this.at('newline')) this.fail(`expected end of line ${context}, found ${this.describe(this.peek())}`);
    this.next();
    if (!this.at('indent')) this.fail(`expected an indented block ${context}`, this.peek(), 'indent the body by 4 spaces');
    this.next();
    const body = [];
    if (trailing) body.push({ type: 'Comment', text: trailing.v, start: trailing.s, end: trailing.e });
    while (!this.at('dedent') && !this.at('eof')) {
      if (this.at('newline')) {
        this.i++;
        continue;
      }
      if (this.at('indent')) {
        const stray = this.strayComments();
        if (stray) {
          body.push(...stray);
          continue;
        }
        this.fail('unexpected indentation', this.peek(), 'statements in the same block line up');
      }
      body.push(this.statement(false));
    }
    if (this.at('dedent')) this.next();
    return body;
  }

  /** an indented group of nothing but comments where no block was expected: keep them as comments */
  strayComments() {
    let k = this.i + 1;
    while (this.tokens[k].t === 'comment' || this.tokens[k].t === 'newline') k++;
    if (this.tokens[k].t !== 'dedent') return null;
    const out = [];
    for (let m = this.i + 1; m < k; m++) {
      const t = this.tokens[m];
      if (t.t === 'comment') out.push({ type: 'Comment', text: t.v, start: t.s, end: t.e, ...(t.blank ? { blank: true } : {}) });
    }
    this.i = k + 1;
    return out;
  }

  endStatement(node) {
    if (this.at('comment')) node.comment = this.next().v;
    if (this.at('eof') || this.at('dedent')) return node;
    if (this.prev().t === 'dedent') return node; // a match expression ended with its block
    if (!this.at('newline')) {
      const tok = this.peek();
      let help;
      if (tok.t === 'op' && tok.v === ':') help = "Anvil blocks don't end with `:`; remove it";
      else if (tok.t === 'op' && tok.v === ';') help = 'statements end at the end of the line; remove the `;`';
      else if (tok.t === 'op' && tok.v === '=') help = 'to compare, write `==`';
      else if (tok.t === 'name' || tok.t === 'string' || tok.t === 'int' || tok.t === 'float') help = 'call functions with parentheses, like `print(x)`';
      this.fail(`expected end of line, found ${this.describe(tok)}`, tok, help);
    }
    this.next();
    return node;
  }

  // ---- statements ----

  statement(top) {
    const tok = this.peek();
    let node;
    if (tok.t === 'comment') {
      this.next();
      node = { type: 'Comment', text: tok.v, start: tok.s, end: tok.e };
      if (this.at('newline')) this.next();
    } else if (tok.t === 'name' && tok.kw) {
      switch (tok.v) {
        case 'fn': node = this.fnDecl(top, false); break;
        case 'type': node = this.typeDecl(top); break;
        case 'enum': node = this.enumDecl(top); break;
        case 'let':
        case 'var': node = this.letDecl(); break;
        case 'if': node = this.ifStmt(); break;
        case 'for': node = this.forStmt(); break;
        case 'while': node = this.whileStmt(); break;
        case 'loop': node = this.loopStmt(); break;
        case 'match': node = this.matchStmt(); break;
        case 'break':
        case 'continue':
          this.next();
          if (!this.loops) this.fail(`\`${tok.v}\` outside of a loop`, tok);
          node = this.endStatement(this.node(tok.v === 'break' ? 'Break' : 'Continue', tok, {}));
          break;
        case 'return': {
          this.next();
          if (!this.inFn) this.fail('`return` outside of a function', tok);
          const value = this.at('newline') || this.at('comment') || this.at('eof') || this.at('dedent') ? null : this.expr();
          node = this.endStatement(this.node('Return', tok, { value }));
          break;
        }
        case 'assert': {
          this.next();
          const cond = this.expr();
          const message = this.eatOp(',') ? this.expr() : null;
          node = this.endStatement(this.node('Assert', tok, { cond, message }));
          break;
        }
        case 'use': {
          this.next();
          const path = this.peek();
          if (path.t !== 'string' || path.v.some((p) => p.src !== undefined)) this.fail('`use` takes a file path string', path, 'like `use "geometry.anvil"`');
          this.next();
          node = this.endStatement(this.node('Use', tok, { path: path.v.map((p) => p.lit).join('') }));
          break;
        }
        case 'test': node = this.testDecl(top); break;
        case 'extern': node = this.externDecl(top); break;
        case 'else': this.fail('`else` without a matching `if`', tok, 'align `else` with its `if`'); break;
        default: node = this.simple();
      }
    } else {
      if (tok.t === 'name' && FOREIGN[tok.v]) {
        const nt = this.peek(1);
        const misuse = ['def', 'function', 'func', 'class', 'struct'].includes(tok.v) ? nt.t === 'name' : !(nt.t === 'op' && ['=', '+=', '-=', '.', '[', '(', ','].includes(nt.v));
        if (misuse) this.fail(`\`${tok.v}\` is not an Anvil keyword`, tok, FOREIGN[tok.v]);
      }
      node = this.simple();
    }
    if (tok.blank) node.blank = true;
    return node;
  }

  simple() {
    const start = this.peek();
    const target = this.expr();
    const op = this.peek();
    if (op.t === 'op' && ASSIGN_OPS.has(op.v)) {
      if (!['Name', 'Field', 'Index'].includes(target.type)) this.fail('invalid assignment target', op, 'assign to a variable, a field (`a.b`) or an element (`a[i]`)');
      this.next();
      const value = this.expr();
      return this.endStatement(this.node('Assign', start, { target, op: op.v, value }));
    }
    if (op.t === 'op' && op.v === ':' && target.type === 'Name') this.fail(`declare variables with \`let\` or \`var\``, op, `write \`var ${target.name}: ...\``);
    return this.endStatement(this.node('ExprStmt', start, { expr: target }));
  }

  letDecl() {
    const start = this.next();
    const mutable = start.v === 'var';
    if (this.atOp('(')) {
      // destructuring: let (a, b) = pair
      this.next();
      const names = [];
      const nameSpans = [];
      while (!this.atOp(')')) {
        const n = this.expectName('a variable name');
        names.push(n.v);
        nameSpans.push({ start: n.s, end: n.e });
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')', 'to close the names');
      if (names.length < 2) this.fail('destructuring needs at least two names', start);
      this.expectOp('=', 'after the names');
      const value = this.expr();
      return this.endStatement(this.node('Let', start, { mutable, name: null, names, nameSpans, annot: null, value }));
    }
    const name = this.expectName('a variable name');
    let annot = null;
    let value = null;
    if (this.eatOp(':')) annot = this.type();
    if (this.eatOp('=')) value = this.expr();
    else if (!mutable) this.fail('`let` needs a value', this.peek(), `write \`let ${name.v} = ...\`, or use \`var\` to fill it in later`);
    else if (!annot) this.fail('`var` without a value needs a type', this.peek(), `write \`var ${name.v}: int\` or \`var ${name.v} = 0\``);
    return this.endStatement(this.node('Let', start, { mutable, name: name.v, nameSpan: { start: name.s, end: name.e }, annot, value }));
  }

  params() {
    this.expectOp('(', 'after the function name');
    const params = [];
    let defaults = false;
    while (!this.atOp(')')) {
      if (this.atKw('self')) {
        const t = this.next();
        if (params.length) this.fail('`self` must be the first parameter', t);
        params.push({ name: 'self', self: true, annot: null, default: null, start: t.s, end: t.e });
      } else {
        const name = this.expectName('a parameter name');
        const annot = this.eatOp(':') ? this.type() : null;
        let def = null;
        if (this.eatOp('=')) {
          def = this.expr();
          defaults = true;
        } else if (defaults) this.fail('parameters without defaults must come before those with defaults', name);
        if (params.some((p) => p.name === name.v)) this.fail(`duplicate parameter \`${name.v}\``, name);
        params.push({ name: name.v, annot, default: def, start: name.s, end: this.prev().e });
      }
      if (!this.eatOp(',')) break;
    }
    this.expectOp(')', 'to close the parameter list');
    return params;
  }

  fnDecl(top, member) {
    const start = this.next();
    if (!top && !member) this.fail('functions must be declared at the top level or inside a `type` or `enum`', start);
    const name = this.expectName('a function name');
    const params = this.params();
    if (!member && params.some((p) => p.self)) this.fail('`self` is only allowed in functions inside a `type` or `enum`', start);
    let returns = null;
    if (this.eatOp('->')) returns = this.type();
    this.inFn++;
    const savedLoops = this.loops;
    this.loops = 0;
    let body = null;
    let expr = null;
    try {
      if (this.eatOp('=')) {
        expr = this.expr();
        this.endStatement({});
      } else body = this.block('after the function signature');
    } finally {
      this.inFn--;
      this.loops = savedLoops;
    }
    return this.node('Fn', start, { name: name.v, nameSpan: { start: name.s, end: name.e }, params, returns, body, expr });
  }

  members(kind) {
    if (this.atOp(':')) this.fail('unexpected `:`; the body starts on the next line, without a colon', this.peek(), 'remove the `:`');
    if (this.at('comment')) this.next();
    if (!this.at('newline')) this.fail(`expected end of line after the ${kind} name, found ${this.describe(this.peek())}`);
    this.next();
    if (!this.at('indent')) this.fail(`expected the ${kind}'s members, indented on the following lines`, this.peek());
    this.next();
    const out = [];
    while (!this.at('dedent') && !this.at('eof')) {
      const tok = this.peek();
      if (tok.t === 'newline') {
        this.next();
        continue;
      }
      let m;
      if (tok.t === 'comment') {
        this.next();
        m = { type: 'Comment', text: tok.v, start: tok.s, end: tok.e };
        if (this.at('newline')) this.next();
      } else if (tok.t === 'name' && tok.v === 'fn') m = this.fnDecl(false, true);
      else m = kind === 'type' ? this.field() : this.variant();
      if (tok.blank) m.blank = true;
      out.push(m);
    }
    if (this.at('dedent')) this.next();
    return out;
  }

  field() {
    const name = this.expectName('a field name');
    const annot = this.eatOp(':') ? this.type() : null;
    const def = this.eatOp('=') ? this.expr() : null;
    if (!annot && !def) this.fail(`field \`${name.v}\` needs a type`, name, `write \`${name.v}: int\` or give it a default value`);
    return this.endStatement(this.node('Field', name, { name: name.v, annot, default: def }));
  }

  variant() {
    const name = this.expectName('a variant name');
    if (!/^[A-Z]/.test(name.v)) this.fail('enum variants start with a capital letter', name, `write \`${name.v[0].toUpperCase() + name.v.slice(1)}\``);
    const fields = [];
    if (this.eatOp('(')) {
      while (!this.atOp(')')) {
        const f = this.expectName('a field name');
        this.expectOp(':', `after \`${f.v}\``);
        fields.push({ name: f.v, annot: this.type() });
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')', 'to close the variant fields');
    }
    return this.endStatement(this.node('Variant', name, { name: name.v, fields }));
  }

  typeDecl(top) {
    const start = this.next();
    if (!top) this.fail('types must be declared at the top level', start);
    const name = this.expectName('a type name');
    if (!/^[A-Z]/.test(name.v)) this.fail('type names start with a capital letter', name, `write \`type ${name.v[0].toUpperCase() + name.v.slice(1)}\``);
    const members = this.members('type');
    return this.node('Type', start, { name: name.v, nameSpan: { start: name.s, end: name.e }, members });
  }

  enumDecl(top) {
    const start = this.next();
    if (!top) this.fail('enums must be declared at the top level', start);
    const name = this.expectName('an enum name');
    if (!/^[A-Z]/.test(name.v)) this.fail('enum names start with a capital letter', name);
    const members = this.members('enum');
    if (!members.some((m) => m.type === 'Variant')) this.fail(`enum \`${name.v}\` has no variants`, name);
    return this.node('Enum', start, { name: name.v, nameSpan: { start: name.s, end: name.e }, members });
  }

  /**
   * extern "header.h"
   *     link "m"            -- a library to link (-lm)
   *     pkg "raylib"         -- a pkg-config package (cflags and libs)
   *     fn cbrt(x: float) -> float
   */
  externDecl(top) {
    const start = this.next();
    if (!top) this.fail('`extern` must be at the top level', start);
    let header = null;
    if (this.peek().t === 'string') header = this.stringLit('a header name');
    if (this.at('comment')) this.next();
    if (!this.at('newline')) this.fail(`expected end of line after \`extern\`, found ${this.describe(this.peek())}`);
    this.next();
    if (!this.at('indent')) this.fail('expected the C declarations, indented on the following lines', this.peek(), 'like `fn cbrt(x: float) -> float`');
    this.next();
    const links = [];
    const pkgs = [];
    const fns = [];
    const members = [];
    while (!this.at('dedent') && !this.at('eof')) {
      const tok = this.peek();
      if (tok.t === 'newline') {
        this.next();
        continue;
      }
      if (tok.t === 'comment') {
        this.next();
        members.push({ type: 'Comment', text: tok.v, start: tok.s, end: tok.e });
        if (this.at('newline')) this.next();
        continue;
      }
      if (tok.t === 'name' && (tok.v === 'link' || tok.v === 'pkg')) {
        this.next();
        const value = this.stringLit(tok.v === 'link' ? 'a library name' : 'a pkg-config package name');
        const m = { type: tok.v === 'link' ? 'Link' : 'Pkg', value, start: tok.s, end: this.prev().e };
        (tok.v === 'link' ? links : pkgs).push(value);
        members.push(m);
        this.endStatement({});
        continue;
      }
      if (tok.t === 'name' && tok.v === 'fn') {
        this.next();
        const name = this.expectName('a C function name');
        const params = this.params();
        const returns = this.eatOp('->') ? this.type() : null;
        const fn = { type: 'ExternFn', name: name.v, nameSpan: { start: name.s, end: name.e }, params, returns, start: tok.s, end: this.prev().e };
        fns.push(fn);
        members.push(fn);
        this.endStatement({});
        continue;
      }
      this.fail(`expected \`fn\`, \`link\` or \`pkg\` in an extern block, found ${this.describe(tok)}`, tok);
    }
    if (this.at('dedent')) this.next();
    return this.node('Extern', start, { header, links, pkgs, fns, members });
  }

  stringLit(what) {
    const tok = this.peek();
    if (tok.t !== 'string' || tok.v.some((p) => p.src !== undefined)) this.fail(`expected ${what} in quotes`, tok);
    this.next();
    return tok.v.map((p) => p.lit).join('');
  }

  testDecl(top) {
    const start = this.next();
    if (!top) this.fail('tests must be declared at the top level', start);
    const title = this.peek();
    if (title.t !== 'string') this.fail('a test needs a name string', title, 'like `test "parses numbers"`');
    const name = this.expr();
    this.inFn++;
    let body;
    try {
      body = this.block('after the test name');
    } finally {
      this.inFn--;
    }
    return this.node('Test', start, { name, body });
  }

  ifStmt() {
    const start = this.next();
    const branches = [{ cond: this.condition(), body: null, start: start.s }];
    branches[0].body = this.block('after the condition');
    let elseBody = null;
    for (;;) {
      const lead = this.commentsBefore('else');
      if (!this.atKw('else')) break;
      const e = this.next();
      if (this.eatKw('if')) {
        const cond = this.condition();
        branches.push({ cond, body: lead.concat(this.block('after the condition')), start: e.s });
        continue;
      }
      elseBody = lead.concat(this.block('after `else`'));
      break;
    }
    if (this.atKw('elif')) this.fail('write `else if`', this.peek());
    return this.node('If', start, { branches, else: elseBody });
  }

  commentsBefore(word) {
    let k = this.i;
    const found = [];
    while (this.tokens[k].t === 'comment' && this.tokens[k].own) {
      found.push(this.tokens[k]);
      k++;
      if (this.tokens[k].t === 'newline') k++;
    }
    if (!found.length || !(this.tokens[k].t === 'name' && this.tokens[k].v === word)) return [];
    this.i = k;
    return found.map((t) => ({ type: 'Comment', text: t.v, start: t.s, end: t.e }));
  }

  condition() {
    const cond = this.expr();
    if (this.atOp('=')) this.fail('`=` assigns; to compare, write `==`', this.peek());
    return cond;
  }

  forStmt() {
    const start = this.next();
    const vars = [];
    // where each name is written, for go to definition and rename
    const varSpans = [];
    const patternSpans = [];
    let pattern = null;
    const names = () => {
      this.expectOp('(');
      const out = [];
      while (!this.atOp(')')) {
        const n = this.expectName('a name');
        out.push(n.v);
        patternSpans.push({ start: n.s, end: n.e });
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')', 'to close the names');
      return out;
    };
    const loopVar = (what) => {
      const n = this.expectName(what);
      vars.push(n.v);
      varSpans.push({ start: n.s, end: n.e });
    };
    if (this.atOp('(')) pattern = names();
    else {
      loopVar('a loop variable');
      if (this.eatOp(',')) {
        if (this.atOp('(')) pattern = names();
        else loopVar('a second loop variable');
      }
    }
    if (!this.atKw('in')) {
      if (this.atOp('=')) this.fail('loops iterate over a range or a collection', this.peek(), 'write `for i in 0..10`');
      this.expectKw('in', 'after the loop variable');
    }
    this.next();
    const iter = this.expr();
    this.loops++;
    const body = this.block('after the loop header');
    this.loops--;
    return this.node('For', start, { vars, varSpans, pattern, patternSpans: pattern ? patternSpans : null, iter, body });
  }

  whileStmt() {
    const start = this.next();
    const cond = this.condition();
    this.loops++;
    const body = this.block('after the condition');
    this.loops--;
    return this.node('While', start, { cond, body });
  }

  loopStmt() {
    const start = this.next();
    this.loops++;
    const body = this.block('after `loop`');
    this.loops--;
    return this.node('Loop', start, { body });
  }

  /** match as a statement: arms may be blocks or single expressions */
  matchStmt() {
    const start = this.next();
    const subject = this.expr();
    const arms = this.arms(true);
    return this.node('Match', start, { subject, arms, aligned: this.aligned || undefined });
  }

  arms(allowBlocks) {
    if (this.atOp(':')) this.fail('unexpected `:`; the arms start on the next line, without a colon', this.peek(), 'remove the `:`');
    if (this.at('comment')) this.next();
    if (!this.at('newline')) this.fail(`expected end of line after the match subject, found ${this.describe(this.peek())}`);
    this.next();
    if (!this.at('indent')) this.fail('expected match arms, indented on the following lines', this.peek(), 'like `0 => "zero"`');
    this.next();
    const arms = [];
    const offsets = [];
    while (!this.at('dedent') && !this.at('eof')) {
      if (this.at('newline') || this.at('comment')) {
        this.next();
        continue;
      }
      const armStart = this.peek();
      const patterns = [this.pattern()];
      while (this.eatOp('|')) patterns.push(this.pattern());
      const guard = this.eatKw('if') ? this.expr() : null;
      const arrow = this.expectOp('=>', 'after the pattern');
      const arm = { patterns, guard, start: armStart.s };
      offsets.push(arrow.s - armStart.s);
      if (allowBlocks) {
        // a match statement: an indented block, or one statement on the same line
        if (this.at('newline') || this.at('comment')) arm.body = this.block('after `=>`');
        else {
          arm.body = [this.inlineStatement()];
          arm.inline = true;
        }
      } else {
        arm.value = this.expr();
        if (!this.at('dedent')) this.endStatement({});
      }
      arm.end = this.prev().e;
      arms.push(arm);
    }
    if (this.at('dedent')) this.next();
    if (!arms.length) this.fail('a match needs at least one arm', this.peek());
    this.aligned = arms.length > 1 && offsets.every((o) => o === offsets[0]);
    return arms;
  }

  inlineStatement() {
    const tok = this.peek();
    if (tok.t === 'name' && ['return', 'break', 'continue', 'assert'].includes(tok.v)) return this.statement(false);
    if (tok.t === 'name' && ['for', 'while', 'loop', 'let', 'var', 'fn', 'type', 'enum', 'test', 'use'].includes(tok.v)) {
      this.fail(`\`${tok.v}\` cannot follow \`=>\` on the same line`, tok, 'start an indented block on the next line');
    }
    return this.simple();
  }

  // ---- patterns ----

  pattern() {
    const tok = this.peek();
    if (tok.t === 'op' && tok.v === '(') {
      this.next();
      const items = [];
      while (!this.atOp(')')) {
        items.push(this.pattern());
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')', 'to close the pattern');
      if (items.length === 1) return items[0];
      return { type: 'PTuple', items, start: tok.s, end: this.prev().e };
    }
    if (tok.t === 'name' && tok.v === '_') {
      this.next();
      return { type: 'PWild', start: tok.s, end: tok.e };
    }
    if (tok.t === 'name' && tok.v === 'none') {
      this.next();
      return { type: 'PNone', start: tok.s, end: tok.e };
    }
    if (tok.t === 'name' && (tok.v === 'true' || tok.v === 'false')) {
      this.next();
      return { type: 'PLit', value: { type: 'Bool', value: tok.v === 'true', start: tok.s, end: tok.e }, start: tok.s, end: tok.e };
    }
    if (tok.t === 'int' || tok.t === 'float' || tok.t === 'string' || (tok.t === 'op' && tok.v === '-')) {
      const lit = this.literalPattern();
      if (this.atOp('..') || this.atOp('..=')) {
        const inclusive = this.next().v === '..=';
        const to = this.literalPattern();
        return { type: 'PRange', from: lit, to, inclusive, start: tok.s, end: this.prev().e };
      }
      return { type: 'PLit', value: lit, start: tok.s, end: this.prev().e };
    }
    if (tok.t === 'name' && !tok.kw) {
      this.next();
      let enumName = null;
      let name = tok.v;
      if (this.atOp('.') && /^[A-Z]/.test(name)) {
        this.next();
        enumName = name;
        name = this.expectName('a variant name').v;
      }
      if (/^[A-Z]/.test(name)) {
        const args = [];
        if (this.eatOp('(')) {
          while (!this.atOp(')')) {
            args.push(this.pattern());
            if (!this.eatOp(',')) break;
          }
          this.expectOp(')', 'to close the pattern');
        }
        return { type: 'PVariant', name, enumName, args, start: tok.s, end: this.prev().e };
      }
      return { type: 'PBind', name, start: tok.s, end: tok.e };
    }
    this.fail(`expected a pattern, found ${this.describe(tok)}`, tok, 'patterns are literals (`0`, `"a"`), ranges (`1..=9`), variants (`Circle(r)`), names, or `_`');
  }

  literalPattern() {
    const tok = this.peek();
    if (tok.t === 'op' && tok.v === '-') {
      this.next();
      const n = this.peek();
      if (n.t !== 'int' && n.t !== 'float') this.fail('expected a number after `-`', n);
      this.next();
      return { type: n.t === 'int' ? 'Int' : 'Float', value: -n.v, raw: '-' + n.raw, start: tok.s, end: n.e };
    }
    if (tok.t === 'int' || tok.t === 'float') {
      this.next();
      return { type: tok.t === 'int' ? 'Int' : 'Float', value: tok.v, raw: tok.raw, start: tok.s, end: tok.e };
    }
    if (tok.t === 'string') {
      if (tok.v.some((p) => p.src !== undefined)) this.fail('patterns cannot interpolate', tok);
      this.next();
      return { type: 'Str', parts: tok.v.map((p) => ({ lit: p.lit })), start: tok.s, end: tok.e };
    }
    this.fail(`expected a literal, found ${this.describe(tok)}`, tok);
  }

  // ---- types ----

  type() {
    const tok = this.peek();
    let t;
    if (tok.t === 'op' && tok.v === '[') {
      this.next();
      const of = this.type();
      this.expectOp(']', 'to close the list type');
      t = { type: 'TList', of, start: tok.s, end: this.prev().e };
    } else if (tok.t === 'op' && tok.v === '{') {
      this.next();
      const key = this.type();
      if (this.eatOp('}')) t = { type: 'TSet', of: key, start: tok.s, end: this.prev().e };
      else {
        this.expectOp(':', 'between the key and value types');
        const value = this.type();
        this.expectOp('}', 'to close the map type');
        t = { type: 'TMap', key, value, start: tok.s, end: this.prev().e };
      }
    } else if (tok.t === 'op' && tok.v === '(') {
      this.next();
      const params = [];
      while (!this.atOp(')')) {
        params.push(this.type());
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')', 'to close the types');
      if (this.eatOp('->')) {
        const ret = this.type();
        t = { type: 'TFn', params, ret, start: tok.s, end: this.prev().e };
      } else if (params.length >= 2) t = { type: 'TTuple', items: params, start: tok.s, end: this.prev().e };
      else if (params.length === 1) t = params[0];
      else this.fail('expected `->` after `()`', this.peek(), 'a function type looks like `() -> int`');
    } else if (tok.t === 'name' && (!tok.kw || tok.v === 'none')) {
      this.next();
      const fixes = { string: 'str', String: 'str', text: 'str', integer: 'int', i64: 'int', double: 'float', f64: 'float', number: 'float', boolean: 'bool', list: '[T]', dict: '{K: V}', void: 'none' };
      if (fixes[tok.v]) this.fail(`unknown type \`${tok.v}\``, tok, `did you mean \`${fixes[tok.v]}\`?`);
      t = { type: 'TName', name: tok.v, start: tok.s, end: tok.e };
    } else this.fail(`expected a type, found ${this.describe(tok)}`, tok, 'types: int, float, bool, str, [T], {K: V}, {T}, (A, B), (A) -> B, or a type name');
    if (this.atOp('?')) {
      this.next();
      t.nullable = true;
      t.end = this.prev().e;
    }
    return t;
  }

  // ---- expressions ----

  expr() {
    const tok = this.peek();
    if (this.isLambdaStart()) return this.lambda();
    if (tok.t === 'name' && tok.v === 'if') return this.ifExpr();
    if (tok.t === 'name' && tok.v === 'match') return this.matchExpr();
    return this.pipe();
  }

  isLambdaStart() {
    const t = this.peek();
    if (t.t === 'name' && !t.kw && this.atOp('=>', 1)) return true;
    if (t.t === 'op' && t.v === '(') {
      let depth = 0;
      for (let k = 0; ; k++) {
        const n = this.peek(k);
        if (n.t === 'eof' || n.t === 'newline') return false;
        if (n.t === 'op' && (n.v === '(' || n.v === '[' || n.v === '{')) depth++;
        if (n.t === 'op' && (n.v === ')' || n.v === ']' || n.v === '}')) depth--;
        if (depth === 0) return this.atOp('=>', k + 1);
      }
    }
    return false;
  }

  lambda() {
    const start = this.peek();
    const params = [];
    const paramSpans = [];
    const types = [];
    if (this.eatOp('(')) {
      while (!this.atOp(')')) {
        const n = this.expectName('a parameter name');
        params.push(n.v);
        paramSpans.push({ start: n.s, end: n.e });
        types.push(this.eatOp(':') ? this.type() : null);
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')');
    } else {
      const n = this.next();
      params.push(n.v);
      paramSpans.push({ start: n.s, end: n.e });
      types.push(null);
    }
    this.expectOp('=>');
    const body = this.expr();
    return this.node('Lambda', start, types.some(Boolean) ? { params, paramSpans, paramTypes: types, body } : { params, paramSpans, body });
  }

  ifExpr() {
    const start = this.next();
    const cond = this.pipe();
    if (!this.atKw('then')) this.fail('an `if` inside an expression needs `then` and `else`', this.peek(), 'like `if x > 0 then "positive" else "other"`');
    this.next();
    const then = this.expr();
    this.expectKw('else', 'in an `if ... then ... else ...` expression');
    const otherwise = this.expr();
    return this.node('IfExpr', start, { cond, then, else: otherwise });
  }

  matchExpr() {
    const start = this.next();
    const subject = this.pipe();
    const arms = this.arms(false);
    return this.node('MatchExpr', start, { subject, arms, aligned: this.aligned || undefined });
  }

  pipe() {
    const start = this.peek();
    let left = this.orExpr();
    while (this.atOp('|>')) {
      this.next();
      let right;
      if (this.isLambdaStart()) right = this.lambda();
      else right = this.shorthand(this.postfix());
      left = this.node('Pipe', start, { left, right });
    }
    return left;
  }

  orExpr() {
    const start = this.peek();
    let left = this.andExpr();
    while (this.atKw('or') || this.atOp('||')) {
      if (this.atOp('||')) this.fail('write `or`', this.peek());
      this.next();
      left = this.node('Binary', start, { op: 'or', left, right: this.andExpr() });
    }
    return left;
  }

  andExpr() {
    const start = this.peek();
    let left = this.notExpr();
    while (this.atKw('and') || this.atOp('&&')) {
      if (this.atOp('&&')) this.fail('write `and`', this.peek());
      this.next();
      left = this.node('Binary', start, { op: 'and', left, right: this.notExpr() });
    }
    return left;
  }

  notExpr() {
    const start = this.peek();
    if (this.atOp('!')) this.fail('write `not`', this.peek());
    if (this.eatKw('not')) return this.node('Unary', start, { op: 'not', expr: this.notExpr() });
    return this.comparison();
  }

  coalesce() {
    const start = this.peek();
    let left = this.rangeExpr();
    while (this.atOp('??')) {
      this.next();
      left = this.node('Binary', start, { op: '??', left, right: this.rangeExpr() });
    }
    return left;
  }

  comparison() {
    const start = this.peek();
    const first = this.coalesce();
    if (this.atKw('is')) {
      this.next();
      const negate = !!this.eatKw('not');
      const pattern = this.pattern();
      return this.node('Is', start, { expr: first, pattern, negate });
    }
    const ops = [];
    const items = [first];
    for (;;) {
      const tok = this.peek();
      let op = null;
      if (tok.t === 'op' && COMPARE_OPS.has(tok.v)) op = tok.v;
      else if (tok.t === 'name' && tok.v === 'in') op = 'in';
      else if (tok.t === 'name' && tok.v === 'not' && this.atKw('in', 1)) op = 'not in';
      if (!op) break;
      this.next();
      if (op === 'not in') this.next();
      ops.push(op);
      items.push(this.coalesce());
    }
    return ops.length ? this.node('Compare', start, { ops, items }) : first;
  }

  rangeExpr() {
    const start = this.peek();
    if (this.atOp('..') || this.atOp('..=')) {
      // an open start, only meaningful in a slice: items[..3]
      const inclusive = this.next().v === '..=';
      const to = this.additive();
      return this.node('Range', start, { from: null, to, inclusive, step: null });
    }
    const from = this.additive();
    if (!this.atOp('..') && !this.atOp('..=')) return from;
    const inclusive = this.next().v === '..=';
    let to = null;
    const t = this.peek();
    const ends = t.t === 'newline' || t.t === 'eof' || (t.t === 'op' && [']', ')', ',', '}'].includes(t.v));
    if (!ends) to = this.additive();
    let step = null;
    if (this.eatKw('by')) step = this.additive();
    return this.node('Range', start, { from, to, inclusive, step });
  }

  additive() {
    const start = this.peek();
    let left = this.multiplicative();
    while (this.atOp('+') || this.atOp('-')) {
      const op = this.next().v;
      left = this.node('Binary', start, { op, left, right: this.multiplicative() });
    }
    return left;
  }

  multiplicative() {
    const start = this.peek();
    let left = this.cast();
    while (this.atOp('*') || this.atOp('/') || this.atOp('//') || this.atOp('%')) {
      const op = this.next().v;
      left = this.node('Binary', start, { op, left, right: this.cast() });
    }
    if (this.atOp('^')) this.fail('powers are written with `**`', this.peek(), 'like `2 ** 10`');
    return left;
  }

  cast() {
    const start = this.peek();
    let e = this.unary();
    while (this.atKw('as')) {
      this.next();
      e = this.node('Cast', start, { expr: e, to: this.type() });
    }
    return e;
  }

  unary() {
    const start = this.peek();
    if (this.atOp('-')) {
      this.next();
      return this.node('Unary', start, { op: '-', expr: this.unary() });
    }
    if (this.atOp('+')) {
      this.next();
      return this.unary();
    }
    return this.power();
  }

  power() {
    const start = this.peek();
    const base = this.postfix();
    if (this.atOp('**')) {
      this.next();
      return this.node('Binary', start, { op: '**', left: base, right: this.unary() });
    }
    return base;
  }

  /** an argument that mentions `.field` of an implicit value is a lambda: `.qty > 1` means `x => x.qty > 1` */
  shorthand(expr) {
    const mentions = (n) => {
      if (!n || typeof n !== 'object') return false;
      if (Array.isArray(n)) return n.some(mentions);
      if (n.type === 'It') return true;
      if (n.type === 'Lambda') return false;
      for (const key in n) if (key !== 'start' && key !== 'end' && mentions(n[key])) return true;
      return false;
    };
    if (!mentions(expr)) return expr;
    return { type: 'Lambda', params: [], body: expr, shorthand: true, start: expr.start, end: expr.end };
  }

  postfix() {
    const start = this.peek();
    let e;
    if (this.atOp('.') && this.peek(1).t === 'name') {
      // `.price` or `.total()`: a field of the implicit value of a shorthand lambda
      this.next();
      const name = this.next();
      e = { type: 'Field', obj: { type: 'It', start: start.s, end: start.s }, name: name.v, start: start.s, end: name.e };
    } else e = this.atom();
    for (;;) {
      if (this.atOp('(')) {
        if (this.peek().first) break;
        this.next();
        const args = [];
        while (!this.atOp(')')) {
          let name = null;
          if (this.peek().t === 'name' && !this.peek().kw && this.atOp(':', 1)) {
            name = this.next().v;
            this.next();
          } else if (this.peek().t === 'name' && this.atOp('=', 1)) {
            this.fail('named arguments use `:`', this.peek(1), `write \`${this.peek().v}: value\``);
          }
          args.push({ name, value: this.shorthand(this.expr()) });
          if (!this.eatOp(',')) break;
        }
        this.expectOp(')', 'to close the argument list');
        e = this.node('Call', start, { callee: e, args });
      } else if (this.atOp('[')) {
        this.next();
        const index = this.expr();
        if (this.atOp(':')) this.fail('slices use ranges', this.peek(), 'write `items[1..3]`, `items[..3]` or `items[2..]`');
        this.expectOp(']', 'to close the index');
        e = this.node('Index', start, { obj: e, index });
      } else if (this.atOp('.') && this.peek(1).t === 'name') {
        this.next();
        const name = this.next();
        e = this.node('Field', start, { obj: e, name: name.v, nameSpan: { start: name.s, end: name.e } });
      } else break;
    }
    return e;
  }

  atom() {
    const tok = this.peek();
    switch (tok.t) {
      case 'int':
        this.next();
        return { type: 'Int', value: tok.v, raw: tok.raw, start: tok.s, end: tok.e };
      case 'float':
        this.next();
        return { type: 'Float', value: tok.v, raw: tok.raw, start: tok.s, end: tok.e };
      case 'string':
        this.next();
        return {
          type: 'Str',
          parts: tok.v.map((p) => (p.lit !== undefined ? { lit: p.lit } : { expr: parseExpression(p.src, p.offset), spec: p.spec })),
          triple: tok.triple || undefined,
          start: tok.s,
          end: tok.e,
        };
      case 'name':
        if (tok.kw) {
          if (tok.v === 'true' || tok.v === 'false') {
            this.next();
            return { type: 'Bool', value: tok.v === 'true', start: tok.s, end: tok.e };
          }
          if (tok.v === 'none') {
            this.next();
            return { type: 'None', start: tok.s, end: tok.e };
          }
          if (tok.v === 'self') {
            this.next();
            return { type: 'Self', start: tok.s, end: tok.e };
          }
          this.fail(`expected an expression, found keyword \`${tok.v}\``, tok);
        }
        this.next();
        return { type: 'Name', name: tok.v, start: tok.s, end: tok.e };
      case 'op':
        if (tok.v === '(') {
          this.next();
          const inner = this.expr();
          if (this.atOp(',')) {
            const items = [inner];
            while (this.eatOp(',')) {
              if (this.atOp(')')) break;
              items.push(this.expr());
            }
            this.expectOp(')', 'to close the tuple');
            return this.node('Tuple', tok, { items });
          }
          this.expectOp(')', 'to close the parenthesis');
          inner.parens = true;
          return inner;
        }
        if (tok.v === '[') return this.listLit();
        if (tok.v === '{') return this.mapLit();
        break;
    }
    let help;
    if (tok.t === 'newline' || tok.t === 'eof') help = 'the expression is incomplete';
    if (tok.t === 'op' && tok.v === '=') help = 'to compare, write `==`';
    this.fail(`expected an expression, found ${this.describe(tok)}`, tok, help);
  }

  listLit() {
    const start = this.next();
    const items = [];
    while (!this.atOp(']')) {
      items.push(this.expr());
      if (!this.eatOp(',')) break;
    }
    this.expectOp(']', 'to close the list');
    return this.node('List', start, { items });
  }

  mapLit() {
    const start = this.next();
    const entries = [];
    if (!this.atOp('}')) {
      const first = this.expr();
      if (!this.atOp(':')) {
        const items = [first];
        while (this.eatOp(',')) {
          if (this.atOp('}')) break;
          items.push(this.expr());
        }
        this.expectOp('}', 'to close the set');
        return this.node('Set', start, { items });
      }
      this.next();
      entries.push({ key: first, value: this.expr() });
      if (!this.eatOp(',')) {
        this.expectOp('}', 'to close the map');
        return this.node('Map', start, { entries });
      }
    }
    while (!this.atOp('}')) {
      const key = this.expr();
      this.expectOp(':', 'between a key and its value');
      entries.push({ key, value: this.expr() });
      if (!this.eatOp(',')) break;
    }
    this.expectOp('}', 'to close the map');
    return this.node('Map', start, { entries });
  }
}

export { AnvilError, KEYWORDS };
