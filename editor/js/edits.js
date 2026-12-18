// Graph actions as source edits: each one copies the AST, changes it, and
// prints it back with the formatter. The source stays the only truth.

import { parse, parseExpression } from '/src/parser.js';
import { print } from '/src/printer.js';
import { getAt } from './graph-model.js';

const clone = (ast) => structuredClone(ast);
const HOLE = () => ({ type: 'Name', name: '_' });
const PLACEHOLDERS = new Set([' empty', ' then', ' else', ' body', ' do something']);

function setAt(root, path, value) {
  const parent = getAt(root, path.slice(0, -1));
  parent[path[path.length - 1]] = value;
}

/** an expression typed into an input; empty text leaves a hole (`_`) */
export function replaceExpr(program, path, text) {
  let expr;
  if (!text.trim()) expr = HOLE();
  else {
    try {
      expr = parseExpression(text);
    } catch (error) {
      return { error: error.message };
    }
  }
  const ast = clone(program);
  setAt(ast, path, expr);
  return { source: print(ast) };
}

/** a statement node's place: the array that holds it and its index there */
export function stmtSlot(node) {
  const path = node.path;
  // else-if nodes stand for `branches[i]` of their `if`; their place is the `if`'s
  if (path[path.length - 2] === 'branches') return stmtSlot({ path: path.slice(0, -2) });
  if (typeof path[path.length - 1] !== 'number') return null;
  return { block: path.slice(0, -1), index: path[path.length - 1] };
}

export function deleteNode(program, node) {
  const ast = clone(program);
  if (node.kind === 'expr') {
    setAt(ast, node.path, HOLE());
    return { source: print(ast) };
  }
  const path = node.path;
  if (path[path.length - 2] === 'branches') {
    // an `else if`: drop that condition and its body; the rest of the chain closes up
    const ifNode = getAt(ast, path.slice(0, -2));
    ifNode.branches.splice(path[path.length - 1], 1);
    return { source: print(ast) };
  }
  const slot = stmtSlot(node);
  if (!slot) return { error: 'this node cannot be removed' };
  getAt(ast, slot.block).splice(slot.index, 1);
  return { source: print(ast) };
}

export function clearInput(program, path) {
  const ast = clone(program);
  setAt(ast, path, HOLE());
  return { source: print(ast) };
}

/** swap a statement with its neighbour above (-1) or below (+1) */
export function moveNode(program, node, delta) {
  const slot = stmtSlot(node);
  if (!slot) return { error: 'only statements can be moved' };
  const ast = clone(program);
  const list = getAt(ast, slot.block);
  let j = slot.index + delta;
  // top-level declarations are not part of the program's statements; step over them
  const isDecl = (s) => ['Fn', 'Type', 'Enum', 'Test', 'Use'].includes(s.type);
  while (j >= 0 && j < list.length && slot.block.length === 1 && isDecl(list[j])) j += delta;
  if (j < 0 || j >= list.length) return { error: delta < 0 ? 'already first' : 'already last' };
  [list[slot.index], list[j]] = [list[j], list[slot.index]];
  return { source: print(ast), path: [...slot.block, j] };
}

/**
 * Insert statements (source text) after `after` (a node), or at the start of
 * the body of `scope` when `after` is the entry, or at its end when nothing
 * is selected. Returns the new source and the path of the first new statement.
 */
export function insertStatements(program, scope, after, text) {
  let stmts;
  try {
    stmts = parse(text).body;
  } catch (error) {
    return { error: error.message };
  }
  const ast = clone(program);
  let block;
  let index;
  if (scope.kind === 'type' || scope.kind === 'enum') return { error: 'open a function or the program to add statements' };
  const decl = scope.kind === 'main' ? null : getAt(ast, scope.path);
  if (decl && decl.expr) {
    // `fn f() = expr` becomes a block whose last line is that expression
    decl.body = [{ type: 'ExprStmt', expr: decl.expr }];
    decl.expr = null;
  }
  const bodyPath = scope.kind === 'main' ? ['body'] : [...scope.path, 'body'];
  if (after && after.kind !== 'entry') {
    const slot = stmtSlot(after);
    if (!slot) return { error: 'select a statement to insert after it' };
    block = slot.block;
    index = slot.index + 1;
    const list = getAt(ast, block);
    const prev = list[slot.index];
    if (prev && prev.type === 'Comment' && PLACEHOLDERS.has(prev.text)) {
      // fill an empty body instead of adding below its placeholder
      list.splice(slot.index, 1);
      index = slot.index;
    }
  } else if (after && after.kind === 'entry') {
    block = bodyPath;
    index = 0;
    if (scope.kind === 'main') {
      const body = ast.body;
      while (index < body.length && ['Fn', 'Type', 'Enum', 'Test', 'Use', 'Comment'].includes(body[index].type)) index++;
    }
  } else {
    block = bodyPath;
    index = getAt(ast, block).length;
  }
  getAt(ast, block).splice(index, 0, ...stmts);
  return { source: print(ast), path: [...block, index] };
}

/** rename a `let`/`var` and every use of it in the same function */
export function renameVariable(program, scope, node, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return { error: 'names start with a letter and use letters, digits and _' };
  const stmt = node.ast;
  const old = stmt.name;
  const ast = clone(program);
  const root = scope.kind === 'main' ? ast : getAt(ast, scope.path);
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (scope.kind === 'main' && ['Fn', 'Type', 'Enum', 'Test'].includes(n.type)) return;
    if ((n.type === 'Name' && n.name === old) || (n.type === 'Let' && n.name === old)) n.name = name;
    if (n.type === 'For') n.vars = n.vars.map((v) => (v === old ? name : v));
    if (n.type === 'Lambda' && n.params.includes(old)) return;
    for (const key of Object.keys(n)) if (key !== 'start' && key !== 'end' && typeof n[key] === 'object') walk(n[key]);
  };
  walk(scope.kind === 'main' ? root.body : root.body || root.expr);
  return { source: print(ast) };
}

/** a name that the program doesn't use yet */
export function freshName(source, base) {
  const used = new Set(source.match(/[A-Za-z_][A-Za-z0-9_]*/g) || []);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(base + i)) return base + i;
}

export function format(source) {
  return print(parse(source));
}
