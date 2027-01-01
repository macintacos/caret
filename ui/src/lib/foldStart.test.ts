import "@ui/support/setup.ts";
import { describe, expect, test } from "bun:test";

import {
  FOLD_START,
  foldBlocksFrom,
  foldRowsFrom,
  markFoldStart,
  shownCount,
} from "$lib/foldStart.ts";

function column(n: number): HTMLElement {
  const parent = document.createElement("div");
  for (let i = 0; i < n; i++) parent.append(document.createElement("div"));
  return parent;
}

const marked = (parent: Element) =>
  [...parent.children].flatMap((child, i) => (child.hasAttribute(FOLD_START) ? [i] : []));

describe("a closed fold's mark", () => {
  test("sits on one child, moves with the fold, and leaves when it opens", () => {
    const parent = column(5);
    markFoldStart(parent, parent.children[2] ?? null);
    expect(marked(parent)).toEqual([2]);
    markFoldStart(parent, parent.children[3] ?? null);
    expect(marked(parent)).toEqual([3]);
    markFoldStart(parent, null);
    expect(marked(parent)).toEqual([]);
  });

  test("bounds the children on screen to those above it, and to all of them without it", () => {
    const parent = column(5);
    expect(shownCount(parent)).toBe(5);
    markFoldStart(parent, parent.children[2] ?? null);
    expect(shownCount(parent)).toBe(2);
  });

  test("a mark nested inside a child bounds nothing", () => {
    const parent = column(2);
    const inner = document.createElement("i");
    inner.setAttribute(FOLD_START, "");
    parent.children[0]?.append(inner);
    expect(shownCount(parent)).toBe(2);
  });
});

describe("foldBlocksFrom", () => {
  // Blocks on lines 1, 3-4 and 6, as the preview renders them.
  function preview(): HTMLElement {
    const root = document.createElement("div");
    root.innerHTML = [
      '<div data-source-start="1" data-source-end="1"></div>',
      '<div data-source-start="3" data-source-end="4"></div>',
      '<div data-source-start="6" data-source-end="6"></div>',
    ].join("");
    return root;
  }

  test("folds from the first block that starts on the line or after it", () => {
    const root = preview();
    foldBlocksFrom(root, 5);
    expect(marked(root)).toEqual([2]);
    foldBlocksFrom(root, 3);
    expect(marked(root)).toEqual([1]);
  });

  test("opens every block for null", () => {
    const root = preview();
    foldBlocksFrom(root, 5);
    foldBlocksFrom(root, null);
    expect(marked(root)).toEqual([]);
  });
});

describe("foldRowsFrom", () => {
  // Lines 1-5 in both columns, with a comment row under line 2 and a card over 4-5.
  function source(): ParentNode & Node {
    const root = document.createElement("div");
    root.innerHTML = `
      <div data-gutter><i data-column-number="1"></i><i data-column-number="2"></i><i data-line-annotation></i><i data-column-number="3"></i><i data-code-card-gutter="4"><i data-column-number="4"></i><i data-column-number="5"></i></i></div>
      <div data-content><i data-line="1"></i><i data-line="2"></i><i data-line-annotation></i><i data-line="3"></i><i data-code-card="4"><i data-line="4"></i><i data-line="5"></i></i></div>`;
    return root;
  }
  const columns = (root: ParentNode) => [...root.children].map((column) => marked(column));

  test("folds both columns from the line's row, keeping the comment row above it", () => {
    const root = source();
    foldRowsFrom(root, 3);
    expect(columns(root)).toEqual([[3], [3]]);
  });

  test("folds from the card that holds the line", () => {
    const root = source();
    foldRowsFrom(root, 4);
    expect(columns(root)).toEqual([[4], [4]]);
  });

  test("opens both columns for null", () => {
    const root = source();
    foldRowsFrom(root, 3);
    foldRowsFrom(root, null);
    expect(columns(root)).toEqual([[], []]);
  });
});
