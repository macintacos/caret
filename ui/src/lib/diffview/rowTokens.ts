// The token walk every decoration pass over a rendered row shares. shiki paints a
// source line as a sequence of classless token spans whose text concatenates to the
// line, and inlineDecorate.ts, fileRefTag.ts and tables.ts all locate a token by
// walking that sequence and accumulating text length. This module owns what "that
// sequence" means and how it is refined.
//
// It exists because a table row (EXC-864) groups its tokens into cell elements.
// Both halves live here so tables.ts can refine a row without importing the pass
// that decorates it — the import that would otherwise be a cycle.

/** Marks a table cell. Declared here rather than in tables.ts because it is what
 * `tokenChildren` reads: a pass recognises a celled row without depending on the
 * module that built it. */
export const CELL_ATTR = "data-table-cell";

/** The library's own per-token start column (@pierre/diffs writes it when
 * `useTokenTransformer` is on, and its InteractionManager reads a token's range
 * back as `[data-char, data-char + textContent.length)`). Positional, so
 * `splitTokens` has to rewrite it on every piece it cuts. */
const CHAR_ATTR = "data-char";

/**
 * A row's token elements in column order: its own children, or — when the row has
 * been split into table cells — the cells' children concatenated. Their text
 * concatenates to the row's text either way, which is the invariant every caller's
 * running-length arithmetic rests on.
 */
export function tokenChildren(row: Element): Element[] {
  // The first-child probe rather than a selector query, because this sits on the hot
  // path of three passes that each walk every row of a document on every repaint —
  // and all but a handful of those rows are not table rows. It is exact, not a
  // heuristic: tables.ts moves EVERY token into a cell before appending the cells, so
  // a celled row's children are its cells and nothing else.
  if (row.firstElementChild?.hasAttribute(CELL_ATTR) !== true) return [...row.children];
  return [...row.children].flatMap((cell) => [...cell.children]);
}

/**
 * Replaces every token a cut falls strictly inside with one clone per piece, so no
 * token straddles a boundary. A token with no interior cut is left as-is — the
 * idempotency guarantee.
 *
 * It SPLITS ONLY, and never merges. Merging would be the obvious way to make one
 * element out of one run, and it is wrong twice over: shiki colours the markers and
 * the content of an emphasis span as different tokens, so fusing them throws away
 * the marker ink the theme deliberately dims; and every walk built on this locates a
 * token by accumulating text length, so a coarser partition can hide a boundary one
 * of them needs. A resolved file reference is the one exception, and `fuseTokens`
 * owns it.
 *
 * A token holding elements of its own is skipped defensively; a shiki token holds a
 * single text node, so there is no known trigger. The landing if one ever appears is
 * silence rather than breakage: the token keeps straddling a boundary and the
 * caller's covering-run lookup simply finds none.
 */
export function splitTokens(row: Element, cuts: number[]): void {
  let col = 0;
  for (const child of tokenChildren(row)) {
    const text = child.textContent ?? "";
    const end = col + text.length;
    const inside = cuts.filter((cut) => cut > col && cut < end);
    if (inside.length > 0 && child.childElementCount === 0) {
      const bounds = [col, ...inside, end];
      child.replaceWith(
        ...bounds.slice(0, -1).map((from, i) => {
          // cloneNode(false) carries the token's inline style and attributes, so
          // the pieces are indistinguishable from the token they replace — with
          // one exception that must NOT be carried over.
          const piece = child.cloneNode(false) as Element;
          piece.textContent = text.slice(from - col, (bounds[i + 1] ?? end) - col);
          // data-char is the token's START COLUMN, and the library derives the
          // token's whole range from it plus the element's own text length, so a
          // piece past the first must claim its own start or it reports a range
          // the right width in the wrong place (EXC-1192).
          if (piece.hasAttribute(CHAR_ATTR)) piece.setAttribute(CHAR_ATTR, String(from));
          return piece;
        }),
      );
    }
    col = end;
  }
}

/**
 * Fuses the tokens inside each of `refs` into one wherever no cut separates them,
 * so a resolved file reference is a single token however shiki tokenized it.
 *
 * shiki reads a path's characters as the markdown they spell, so `a/__init__.py`
 * arrives as `a/`, `__`, `init`, `__`, `.py`, each in an emphasis ink; the
 * reference's glyph, chip and hit target want one token spanning it. A fused token
 * whose pieces wore different inks drops its inline style, leaving the theme's
 * plain foreground. A cut is never crossed, so a codespan inside a link label keeps
 * its own pill, and a settled row is left untouched.
 */
export function fuseTokens(
  row: Element,
  refs: readonly { startCol: number; endCol: number }[],
  cuts: ReadonlySet<number>,
): void {
  if (refs.length === 0) return;
  let col = 0;
  let into: Element | undefined;
  for (const child of tokenChildren(row)) {
    const start = col;
    const text = child.textContent ?? "";
    col += text.length;
    const inside =
      child.childElementCount === 0 && refs.some((r) => r.startCol <= start && col <= r.endCol);
    if (into !== undefined && inside && !cuts.has(start) && into.parentNode === child.parentNode) {
      into.textContent = (into.textContent ?? "") + text;
      if (into.getAttribute("style") !== child.getAttribute("style")) into.removeAttribute("style");
      child.remove();
      continue;
    }
    into = inside ? child : undefined;
  }
}
