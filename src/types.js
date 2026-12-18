// Anvil's types. Primitives are shared objects; lists, maps, sets, tuples,
// optionals, functions, records and enums are built on demand. A `hole` is a
// type not known yet (the items of `[]`), filled in by the first use that tells.

export const INT = { k: 'int' };
export const FLOAT = { k: 'float' };
export const BOOL = { k: 'bool' };
export const TEXT = { k: 'text' }; // shown as `str`
export const NOTHING = { k: 'nothing' }; // what a function without a result returns
export const NIL = { k: 'nil' }; // the literal `none`, before it meets an optional type
export const ERR = { k: 'error' }; // after an error: accepted everywhere, quietly
export const PENDING = { k: 'pending' }; // a recursive call whose result isn't inferred yet
export const CPTR = { k: 'cptr' }; // an opaque pointer from a C library

export const listOf = (of) => ({ k: 'list', of });
export const mapOf = (key, val) => ({ k: 'map', key, val });
export const setOf = (of) => ({ k: 'set', of });
export const tupleOf = (items) => ({ k: 'tuple', items });
export const fnOf = (params, ret) => ({ k: 'fn', params, ret });
/** `T?`. A record (a pointer) is optional through its own flag; everything else is wrapped */
export const recordOf = (info, nullable = false) => ({ k: 'thing', info, nullable });
export const enumOf = (info) => ({ k: 'enum', info });
export const optOf = (of) => {
  const t = prune(of);
  if (t.k === 'thing') return recordOf(t.info, true);
  if (t.k === 'opt') return t;
  return { k: 'opt', of: t };
};
let holeCount = 0;
export const hole = () => ({ k: 'hole', ref: null, id: ++holeCount });

export function prune(t) {
  while (t && t.k === 'hole' && t.ref) t = t.ref;
  return t;
}

export function isNumeric(t) {
  t = prune(t);
  return t.k === 'int' || t.k === 'float';
}

export function isSoft(t) {
  t = prune(t);
  return t.k === 'error' || t.k === 'pending';
}

/** an optional of any kind: `T?` for records, `opt` for the rest */
export function isOptional(t) {
  t = prune(t);
  return t.k === 'opt' || (t.k === 'thing' && t.nullable);
}

/** the type inside an optional */
export function unwrapType(t) {
  t = prune(t);
  if (t.k === 'opt') return prune(t.of);
  if (t.k === 'thing' && t.nullable) return recordOf(t.info, false);
  return t;
}

const children = (t) => {
  switch (t.k) {
    case 'list':
    case 'set':
    case 'opt': return [t.of];
    case 'map': return [t.key, t.val];
    case 'tuple': return t.items;
    case 'fn': return [...t.params, t.ret];
    default: return [];
  }
};

export function hasHole(t) {
  t = prune(t);
  if (t.k === 'hole') return true;
  return children(t).some(hasHole);
}

/** same type, ignoring whether a record type is optional */
export function same(a, b) {
  a = prune(a);
  b = prune(b);
  if (a === b) return true;
  if (a.k !== b.k) return false;
  switch (a.k) {
    case 'thing':
    case 'enum': return a.info === b.info;
    case 'hole': return a === b;
    case 'tuple':
    case 'fn': {
      const ca = children(a);
      const cb = children(b);
      return ca.length === cb.length && ca.every((x, i) => same(x, cb[i]));
    }
    default: return children(a).every((x, i) => same(x, children(b)[i]));
  }
}

function occurs(h, t) {
  t = prune(t);
  if (t === h) return true;
  return children(t).some((c) => occurs(h, c));
}

export function unify(a, b) {
  a = prune(a);
  b = prune(b);
  if (a === b) return true;
  if (isSoft(a) || isSoft(b)) return true;
  if (a.k === 'hole') {
    if (occurs(a, b)) return false;
    a.ref = b;
    return true;
  }
  if (b.k === 'hole') return unify(b, a);
  if (a.k !== b.k) return false;
  switch (a.k) {
    case 'thing':
    case 'enum': return a.info === b.info;
    case 'tuple':
    case 'fn': {
      const ca = children(a);
      const cb = children(b);
      return ca.length === cb.length && ca.every((x, i) => unify(x, cb[i]));
    }
    default: return children(a).every((x, i) => unify(x, children(b)[i]));
  }
}

/** the type both fit into: int and float make float, none and T make T? */
export function join(a, b) {
  a = prune(a);
  b = prune(b);
  if (isSoft(a)) return b;
  if (isSoft(b)) return a;
  if ((a.k === 'int' && b.k === 'float') || (a.k === 'float' && b.k === 'int')) return FLOAT;
  if (a.k === 'nil' && b.k === 'nil') return a;
  if (a.k === 'nil') return b.k === 'nothing' ? null : optOf(b);
  if (b.k === 'nil') return a.k === 'nothing' ? null : optOf(a);
  if (a.k === 'thing' && b.k === 'thing' && a.info === b.info) return recordOf(a.info, a.nullable || b.nullable);
  if (a.k === 'opt' && b.k !== 'opt') {
    const inner = join(a.of, b);
    return inner ? optOf(inner) : null;
  }
  if (b.k === 'opt' && a.k !== 'opt') return join(b, a);
  if (a.k === 'list' && b.k === 'list' && prune(a.of).k !== 'hole' && prune(b.of).k !== 'hole') {
    const inner = join(a.of, b.of);
    if (inner) return listOf(inner);
  }
  if (unify(a, b)) return a;
  return null;
}

export function show(t) {
  t = prune(t);
  switch (t.k) {
    case 'text': return 'str';
    case 'list': return `[${show(t.of)}]`;
    case 'map': return `{${show(t.key)}: ${show(t.val)}}`;
    case 'set': return `{${show(t.of)}}`;
    case 'tuple': return `(${t.items.map(show).join(', ')})`;
    case 'fn': return `(${t.params.map(show).join(', ')}) -> ${show(t.ret)}`;
    case 'opt': return (t.of.k === 'fn' ? `(${show(t.of)})` : show(t.of)) + '?';
    case 'thing': return t.info.name + (t.nullable ? '?' : '');
    case 'enum': return t.info.name;
    case 'hole': return '_';
    case 'nil': return 'none';
    case 'nothing': return 'none';
    case 'error': return '{error}';
    case 'pending': return '_';
    case 'cptr': return 'cptr';
    default: return t.k;
  }
}

/** a short, unique C identifier piece for a type (prefix-free, so pieces concatenate safely) */
export function mangle(t) {
  t = prune(t);
  switch (t.k) {
    case 'int': return 'i';
    case 'float': return 'f';
    case 'bool': return 'b';
    case 'text': return 's';
    case 'list': return 'L' + mangle(t.of);
    case 'map': return 'M' + mangle(t.key) + mangle(t.val);
    case 'set': return 'S' + mangle(t.of);
    case 'opt': return 'O' + mangle(t.of);
    case 'tuple': return 'U' + t.items.length + t.items.map(mangle).join('');
    case 'fn': return 'F' + t.params.length + t.params.map(mangle).join('') + mangle(t.ret);
    case 'thing': return 'T' + t.info.name.length + t.info.name;
    case 'enum': return 'E' + t.info.name.length + t.info.name;
    case 'nothing': return 'v';
    case 'nil': return 'n';
    case 'cptr': return 'p';
    default: throw new Error('mangle: incomplete type ' + show(t));
  }
}

export function pointerFree(t) {
  t = prune(t);
  switch (t.k) {
    case 'int':
    case 'float':
    case 'bool': return true;
    case 'tuple': return t.items.every(pointerFree);
    case 'opt': return pointerFree(t.of);
    default: return false;
  }
}

export function hashable(t) {
  t = prune(t);
  if (t.k === 'tuple') return t.items.every(hashable);
  return t.k === 'int' || t.k === 'text' || t.k === 'bool' || t.k === 'float' || t.k === 'hole';
}

export function ordered(t) {
  t = prune(t);
  if (t.k === 'tuple') return t.items.every(ordered);
  return t.k === 'int' || t.k === 'float' || t.k === 'text' || t.k === 'bool' || (t.k === 'list' && ordered(t.of));
}

export const describe = (t) => '`' + show(t) + '`';
