// Anvil's types. Primitives are shared objects; lists, maps, records and enums
// are built on demand. A `hole` is a type not known yet (the items of `[]`),
// filled in by the first use that tells.

export const INT = { k: 'int' };
export const FLOAT = { k: 'float' };
export const BOOL = { k: 'bool' };
export const TEXT = { k: 'text' }; // shown as `str`
export const NOTHING = { k: 'nothing' }; // what a function without a result returns
export const NIL = { k: 'nil' }; // the literal `none`, before it meets an optional type
export const ERR = { k: 'error' }; // after an error: accepted everywhere, quietly
export const PENDING = { k: 'pending' }; // a recursive call whose result isn't inferred yet

export const listOf = (of) => ({ k: 'list', of });
export const mapOf = (key, val) => ({ k: 'map', key, val });
export const recordOf = (info, nullable = false) => ({ k: 'thing', info, nullable });
export const enumOf = (info) => ({ k: 'enum', info });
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

export function hasHole(t) {
  t = prune(t);
  switch (t.k) {
    case 'hole': return true;
    case 'list': return hasHole(t.of);
    case 'map': return hasHole(t.key) || hasHole(t.val);
    default: return false;
  }
}

/** same type, ignoring whether a record type is optional */
export function same(a, b) {
  a = prune(a);
  b = prune(b);
  if (a === b) return true;
  if (a.k !== b.k) return false;
  switch (a.k) {
    case 'list': return same(a.of, b.of);
    case 'map': return same(a.key, b.key) && same(a.val, b.val);
    case 'thing':
    case 'enum': return a.info === b.info;
    case 'hole': return a === b;
    default: return true;
  }
}

function occurs(h, t) {
  t = prune(t);
  if (t === h) return true;
  if (t.k === 'list') return occurs(h, t.of);
  if (t.k === 'map') return occurs(h, t.key) || occurs(h, t.val);
  return false;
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
    case 'list': return unify(a.of, b.of);
    case 'map': return unify(a.key, b.key) && unify(a.val, b.val);
    case 'thing':
    case 'enum': return a.info === b.info;
    default: return true;
  }
}

/** the type both fit into: int and float make float, none and T make T? */
export function join(a, b) {
  a = prune(a);
  b = prune(b);
  if (isSoft(a)) return b;
  if (isSoft(b)) return a;
  if ((a.k === 'int' && b.k === 'float') || (a.k === 'float' && b.k === 'int')) return FLOAT;
  if (a.k === 'nil' && b.k === 'thing') return recordOf(b.info, true);
  if (b.k === 'nil' && a.k === 'thing') return recordOf(a.info, true);
  if (a.k === 'thing' && b.k === 'thing' && a.info === b.info) return recordOf(a.info, a.nullable || b.nullable);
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
    case 'thing': return t.info.name + (t.nullable ? '?' : '');
    case 'enum': return t.info.name;
    case 'hole': return '_';
    case 'nil': return 'none';
    case 'nothing': return 'none';
    case 'error': return '{error}';
    case 'pending': return '_';
    default: return t.k;
  }
}

/** a short, unique C identifier piece for a type */
export function mangle(t) {
  t = prune(t);
  switch (t.k) {
    case 'int': return 'i';
    case 'float': return 'f';
    case 'bool': return 'b';
    case 'text': return 's';
    case 'list': return 'L' + mangle(t.of);
    case 'map': return 'M' + mangle(t.key) + mangle(t.val);
    case 'thing': return 'T' + t.info.name.length + t.info.name;
    case 'enum': return 'E' + t.info.name.length + t.info.name;
    case 'nothing': return 'v';
    case 'nil': return 'n';
    default: throw new Error('mangle: incomplete type ' + show(t));
  }
}

export function pointerFree(t) {
  t = prune(t);
  return t.k === 'int' || t.k === 'float' || t.k === 'bool';
}

export function hashable(t) {
  t = prune(t);
  return t.k === 'int' || t.k === 'text' || t.k === 'bool' || t.k === 'float' || t.k === 'hole';
}

export function ordered(t) {
  t = prune(t);
  return t.k === 'int' || t.k === 'float' || t.k === 'text' || t.k === 'bool' || (t.k === 'list' && ordered(t.of));
}

export const describe = (t) => '`' + show(t) + '`';
