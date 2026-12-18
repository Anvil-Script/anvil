// Automatic layout. Statements of a block stack in a column joined by the
// execution line; each statement's input expressions sit to its left, lined
// up with the inputs they feed; branches (then, else, loop bodies, match arms)
// stack to the right of the statement that owns them. Nothing overlaps: every
// placement starts below whatever was placed before it.

const GAP_X = 52; // expression node -> the input it feeds
const GAP_TREE = 12; // between stacked input trees
const GAP_ROW = 36; // between statements in a column
const GAP_BRANCH_X = 72; // statement -> its branch blocks
const GAP_BRANCH_Y = 28; // between branch blocks
const GAP_ENTRY = 36;

export function layoutGraph(graph) {
  const sizes = new Map();

  const treeSize = (n) => {
    let s = sizes.get(n);
    if (s) return s;
    let h = 0;
    let w = 0;
    let first = true;
    for (const r of n.rows) {
      if (r.kind !== 'in' || !r.link) continue;
      const t = treeSize(r.link);
      h += t.h + (first ? 0 : GAP_TREE);
      w = Math.max(w, t.w);
      first = false;
    }
    s = { w: n.w + (w ? GAP_X + w : 0), h: Math.max(n.h, h) };
    sizes.set(n, s);
    return s;
  };

  /** place an expression node with its right edge at `right`; returns the bottom of its subtree */
  const placeTree = (n, right, top) => {
    n.x = right - n.w;
    n.y = top;
    let bottom = top + n.h;
    let cy = top;
    for (const r of n.rows) {
      if (r.kind !== 'in' || !r.link) continue;
      const child = r.link;
      const want = n.y + r.y - child.headY;
      const b = placeTree(child, n.x - GAP_X, Math.max(cy, want));
      cy = b + GAP_TREE;
      bottom = Math.max(bottom, b);
    }
    return bottom;
  };

  const blockTreeW = (block) => {
    let w = 0;
    for (const n of block) for (const r of n.rows) if (r.kind === 'in' && r.link) w = Math.max(w, treeSize(r.link).w);
    return w;
  };

  const placeBlock = (block, x0, y0, minTreeW = 0) => {
    const treeW = Math.max(blockTreeW(block), minTreeW);
    const nodeX = x0 + (treeW ? treeW + GAP_X : 0);
    let y = y0;
    let right = nodeX;
    let bottom = y0;
    for (const n of block) {
      // notes sit right of the execution line that runs past them
      n.x = n.kind === 'note' ? nodeX + 36 : nodeX;
      n.y = y;
      let rowBottom = y + n.h;
      let cy = y;
      for (const r of n.rows) {
        if (r.kind !== 'in' || !r.link) continue;
        const want = y + r.y - r.link.headY;
        const b = placeTree(r.link, nodeX - GAP_X, Math.max(cy, want));
        cy = b + GAP_TREE;
        rowBottom = Math.max(rowBottom, b);
      }
      right = Math.max(right, nodeX + n.w);
      const bx = nodeX + n.w + GAP_BRANCH_X;
      let by = y;
      // the branches of one statement line up in one column
      let siblingsW = 0;
      for (const r of n.rows) if (r.kind === 'branch') siblingsW = Math.max(siblingsW, blockTreeW(r.block));
      for (const r of n.rows) {
        if (r.kind !== 'branch' || !r.block.length) continue;
        // the branch starts a little below its port, so its wire drops into it
        const res = placeBlock(r.block, bx, Math.max(by, y + r.y + 18), siblingsW);
        by = res.bottom + GAP_BRANCH_Y;
        right = Math.max(right, res.right);
        rowBottom = Math.max(rowBottom, res.bottom);
      }
      bottom = rowBottom;
      y = rowBottom + GAP_ROW;
    }
    return { right, bottom, nodeX };
  };

  const entry = graph.entry;
  const res = placeBlock(graph.root, 0, entry.h + GAP_ENTRY);
  entry.x = res.nodeX;
  entry.y = 0;
}

/** the bounding box of every node */
export function bounds(nodes) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const n of nodes) {
    x0 = Math.min(x0, n.x);
    y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + n.w);
    y1 = Math.max(y1, n.y + n.h);
  }
  if (!isFinite(x0)) return { x0: 0, y0: 0, x1: 0, y1: 0 };
  return { x0, y0, x1, y1 };
}
