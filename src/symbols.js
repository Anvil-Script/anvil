// Names in a checked program: what the name under the cursor refers to, where
// that is declared, and every place that uses it. For go to definition, find
// references and rename in Anvil IDE and `anvil lsp`. No Node APIs.
//
// The checker records each use it resolves (result.refs: node -> {decl, span});
// declarations are AST nodes, or stand-ins for names without a node of their
// own (loop variables, lambda parameters, `let (a, b)`; result.bindings).

import { KEYWORDS } from './lexer.js';

const KINDS = {
  Fn: 'function', ExternFn: 'function', Type: 'type', Enum: 'enum', Variant: 'variant', Field: 'field',
  Let: 'variable', Binding: 'variable', PBind: 'variable', Param: 'parameter',
};

/** what kind of name a declaration is */
export function declKind(decl) {
  if (!decl) return null;
  if (decl.type === 'Fn' && decl.params && decl.params.some((p) => p.self)) return 'method';
  return KINDS[decl.type] || (decl.type === undefined && decl.name ? 'parameter' : 'name');
}

/** where a declaration's name is written */
export function declSpan(decl) {
  if (!decl) return null;
  if (decl.nameSpan) return decl.nameSpan;
  if (decl.type === 'Binding') return null;
  if (decl.type === 'PBind') return { start: decl.start, end: decl.end };
  // fields, variants and parameters start with their name
  if (typeof decl.start === 'number' && decl.name) return { start: decl.start, end: decl.start + decl.name.length };
  return null;
}

const inside = (span, offset) => span && offset >= span.start && offset <= span.end;

/** every declaration in the program, with where its name is written */
function* declarations(program, bindings) {
  const binding = (owner, name) => (bindings && bindings.get(owner) ? bindings.get(owner).get(name) : null);
  const fn = function* (f) {
    yield f;
    for (const p of f.params || []) if (!p.self) yield p;
  };
  const walk = function* (node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) yield* walk(n);
      return;
    }
    switch (node.type) {
      case 'Fn':
        yield* fn(node);
        break;
      case 'Type':
      case 'Enum':
        yield node;
        for (const m of node.members) {
          if (m.type === 'Fn') yield* fn(m);
          else if (m.type === 'Field' || m.type === 'Variant') yield m;
        }
        break;
      case 'Extern':
        for (const f of node.fns || []) yield f;
        break;
      case 'Let':
        if (node.name) yield node;
        if (node.names) for (const n of node.names) {
          const b = binding(node, n);
          if (b) yield b;
        }
        break;
      case 'For':
        for (const n of [...node.vars, ...(node.pattern || [])]) {
          const b = binding(node, n);
          if (b) yield b;
        }
        break;
      case 'Lambda':
        for (const n of node.params) {
          const b = binding(node, n);
          if (b) yield b;
        }
        break;
      case 'PBind':
        yield node;
        break;
    }
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key.endsWith('Span') || key.endsWith('Spans')) continue;
      const v = node[key];
      if (v && typeof v === 'object') yield* walk(v);
    }
  };
  yield* walk(program.body);
}

/**
 * The name at `offset`: {decl, span, use} where span is the name under the
 * cursor, or null when there is no name there. `result` is compile()'s.
 */
export function symbolAt(program, result, offset) {
  let best = null;
  for (const r of result.refs.values()) {
    if (inside(r.span, offset) && (!best || r.span.end - r.span.start < best.span.end - best.span.start)) best = r;
  }
  if (best) return { decl: best.decl, span: best.span, use: true };
  for (const d of declarations(program, result.bindings)) {
    const span = declSpan(d);
    if (inside(span, offset)) return { decl: d, span, use: false };
  }
  return null;
}

/** the spans that use a declaration */
export function usesOf(result, decl) {
  const out = [];
  const seen = new Set();
  for (const r of result.refs.values()) {
    if (r.decl !== decl) continue;
    const key = r.span.start + ':' + r.span.end;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r.span);
  }
  return out.sort((a, b) => a.start - b.start);
}

/** null when `name` can replace a declaration's name; otherwise why not */
export function badName(name, decl) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return 'a name is letters, digits and `_`, and does not start with a digit';
  if (KEYWORDS.has(name)) return `\`${name}\` is a keyword`;
  if (['true', 'false', 'none', 'self'].includes(name)) return `\`${name}\` is reserved`;
  const kind = declKind(decl);
  if ((kind === 'type' || kind === 'enum' || kind === 'variant') && !/^[A-Z]/.test(name)) return `${kind === 'variant' ? 'variant' : 'type'} names start with a capital letter`;
  return null;
}
