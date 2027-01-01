// A closed fold in a rendered column: its first folded child wears FOLD_START, and the
// surface's CSS hides that child and every sibling after it. One attribute per column folds
// a plan of any length, and the folded rows stay in the DOM for search, the source map and
// the outline's peek.

/** Keep in sync with the rules that hide on it: PlanPreview.svelte and CARET_OVERRIDES
 * (coreStyles.ts). */
export const FOLD_START = "data-fold-start";

/** Folds `parent`'s children from `first` on; null unfolds them. */
export function markFoldStart(parent: Element, first: Element | null): void {
  const marked = foldStart(parent);
  if (marked === first) return;
  marked?.removeAttribute(FOLD_START);
  first?.setAttribute(FOLD_START, "");
}

/** Folds the preview's blocks from 1-based `line` on; null shows them all. */
export function foldBlocksFrom(root: Element, line: number | null): void {
  const first =
    line === null
      ? undefined
      : [...root.children].find((block) => Number(block.getAttribute("data-source-start")) >= line);
  markFoldStart(root, first ?? null);
}

/** Folds the source view's rows, gutter and text, from 1-based `line` on; null shows them
 * all. A card around the line's row folds whole. */
export function foldRowsFrom(root: ParentNode, line: number | null): void {
  const columns = [
    ["[data-gutter]", "data-column-number"],
    ["[data-content]", "data-line"],
  ] as const;
  for (const [selector, lineAttribute] of columns) {
    const column = root.querySelector(selector);
    if (column === null) continue;
    const row = line === null ? null : column.querySelector(`[${lineAttribute}="${line}"]`);
    markFoldStart(column, childHolding(column, row));
  }
}

/** How many of `parent`'s children are on screen. A folded child measures as zeros, so a
 * search over their boxes stops here. */
export function shownCount(parent: Element): number {
  const first = foldStart(parent);
  return first === null ? parent.children.length : Array.from(parent.children).indexOf(first);
}

function foldStart(parent: Element): Element | null {
  return parent.querySelector(`:scope > [${FOLD_START}]`);
}

/** The child of `parent` that is or holds `node`. */
function childHolding(parent: Element, node: Element | null): Element | null {
  let child = node;
  while (child !== null && child.parentElement !== parent) child = child.parentElement;
  return child;
}
