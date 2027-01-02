import "@ui/support/setup.ts";
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import type { ThemedToken } from "shiki/core";

import { markFoldStart } from "$lib/foldStart.ts";
import type { Box, RectReader } from "$lib/geometry.ts";
import { renderPlanMarkdown } from "$lib/planMarkdown.ts";
import { createPlanSourceMap, type PlanSourceMap } from "$lib/planSourceMap.ts";
import { highlightPreviewCode } from "$lib/previewCode.ts";
import {
  cursorBand,
  heldRows,
  lastVisualLine,
  lineAfter,
  linesBand,
  pointForLine,
  previewPlanLines,
  type RangeRects,
  readingPoint,
  rowAt,
  stepVisualLine,
  type TextPoint,
  visualLineBox,
  visualLineRange,
  withinLines,
} from "$lib/previewLines.ts";

const ROW = 10;

let mounted: HTMLElement[] = [];

afterEach(() => {
  for (const el of mounted) el.remove();
  mounted = [];
});

function mount(text: string): { root: HTMLElement; map: PlanSourceMap } {
  const root = document.createElement("div");
  root.innerHTML = renderPlanMarkdown(text).html;
  document.body.append(root);
  mounted.push(root);
  return { root, map: createPlanSourceMap(root) };
}

interface Grid {
  read: RangeRects;
  /** The root child index of every range handed to `read`, in order. */
  blocksRead: number[];
  /** Each block's rect; only its bottom edge is laid out. */
  rect: RectReader;
}

/** Lays each block's text out as a monospace grid `width` characters wide, one `ROW`
 * high per row, blocks stacked. Code wraps at its newlines, which have no rect;
 * structural whitespace between tags and whitespace after whitespace in prose render
 * nothing, as in a browser. */
function grid(root: Element, width: number): Grid {
  const cells = new Map<Text, ({ row: number; col: number } | null)[]>();
  const bottoms = new Map<Element, number>();
  let top = 0;
  for (const block of root.children) {
    let row = 0;
    let col = 0;
    let space = false;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = node as Text;
      const code = text.parentElement?.closest("pre") !== null;
      if (!code && text.data.trim() === "") {
        cells.set(
          text,
          [...text.data].map(() => null),
        );
        continue;
      }
      cells.set(
        text,
        [...text.data].map((ch) => {
          if (code && ch === "\n") {
            row++;
            col = 0;
            return null;
          }
          const collapsed = !code && space && /\s/.test(ch);
          space = /\s/.test(ch);
          if (collapsed) return null;
          if (col === width) {
            row++;
            col = 0;
          }
          return { row: top + row, col: col++ };
        }),
      );
    }
    top += row + (col > 0 ? 1 : 0);
    bottoms.set(block, top * ROW);
  }
  const blocksRead: number[] = [];
  const read: RangeRects = (range) => {
    const node = range.startContainer as Text;
    blocksRead.push([...root.children].findIndex((b) => b.contains(node)));
    const rows = new Map<number, Box>();
    for (const cell of (cells.get(node) ?? []).slice(range.startOffset, range.endOffset)) {
      if (cell === null) continue;
      const box = rows.get(cell.row);
      const left = cell.col;
      if (box === undefined) {
        rows.set(cell.row, {
          top: cell.row * ROW,
          bottom: (cell.row + 1) * ROW,
          left,
          right: left + 1,
        });
      } else box.right = left + 1;
    }
    return [...rows.values()];
  };
  const rect: RectReader = (el) => ({ top: 0, bottom: bottoms.get(el) ?? 0, left: 0, right: 0 });
  return { read, blocksRead, rect };
}

/** `g` with the blocks from `first` on folded away: marked, and laid out nowhere. */
function folded(root: Element, g: Grid, first: number): Pick<Grid, "read" | "rect"> {
  const blocks = [...root.children];
  markFoldStart(root, blocks[first] ?? null);
  const hidden = (node: Node) => blocks.findIndex((b) => b.contains(node)) >= first;
  return {
    read: (range) => (hidden(range.startContainer) ? [] : g.read(range)),
    rect: (el) => (hidden(el) ? { top: 0, bottom: 0, left: 0, right: 0 } : g.rect(el)),
  };
}

/** The point at the start of the first occurrence of `needle`. */
function at(root: Element, map: PlanSourceMap, needle: string): TextPoint {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const index = (node as Text).data.indexOf(needle);
    if (index === -1) continue;
    const line = map.lineAt(node, index) as number;
    const range = map.rangeOf(line) as Range;
    range.setEnd(node, index);
    return { line, column: range.toString().length };
  }
  throw new Error(`no text holds ${JSON.stringify(needle)}`);
}

/** The text a point's line renders from the point on. */
function textFrom(map: PlanSourceMap, p: TextPoint): string {
  return (map.rangeOf(p.line)?.toString() ?? "").slice(p.column);
}

function walk(root: Element, map: PlanSourceMap, from: TextPoint, read: RangeRects, count = 1) {
  const points: TextPoint[] = [];
  let p = from;
  for (;;) {
    const next = stepVisualLine(root, map, p, count, read);
    if (next.line === p.line && next.column === p.column) return points;
    points.push(next);
    p = next;
  }
}

/** A layout read placing each text node, by its text, on the given line boxes, its
 * characters split evenly across them. */
function readByText(lines: Map<string, Box[]>): RangeRects {
  return (range) => {
    const node = range.startContainer as Text;
    const boxes = lines.get(node.data) ?? [];
    const of = (k: number) => Math.floor((k * boxes.length) / node.data.length);
    return boxes.slice(of(range.startOffset), of(range.endOffset - 1) + 1);
  };
}

const LONG = "abcdefghij".repeat(5); // 50 characters

describe("stepVisualLine", () => {
  test("steps a wrapped paragraph one visual line per call, fewer lines at a wider width", () => {
    const { root, map } = mount(`${LONG}\n`);
    const narrow = walk(root, map, { line: 1, column: 0 }, grid(root, 20).read);
    expect(narrow).toEqual([
      { line: 1, column: 20 },
      { line: 1, column: 40 },
    ]);
    const wide = walk(root, map, { line: 1, column: 0 }, grid(root, 30).read);
    expect(wide).toEqual([{ line: 1, column: 30 }]);
  });

  test("crosses into the next and previous block, skipping blocks with no text", () => {
    const { root, map } = mount("one\n\n![a](https://x.test/a.png)\n\n---\n\ntwo\n");
    const { read } = grid(root, 20);
    const down = stepVisualLine(root, map, { line: 1, column: 0 }, 1, read);
    expect(down).toEqual({ line: 7, column: 0 });
    expect(stepVisualLine(root, map, down, -1, read)).toEqual({ line: 1, column: 0 });
  });

  test("stops at the first and last visual line", () => {
    const { root, map } = mount(`${LONG}\n\ntail\n`);
    const { read } = grid(root, 20);
    expect(stepVisualLine(root, map, { line: 1, column: 0 }, -1, read)).toEqual({
      line: 1,
      column: 0,
    });
    expect(stepVisualLine(root, map, { line: 3, column: 0 }, 1, read)).toEqual({
      line: 3,
      column: 0,
    });
    expect(stepVisualLine(root, map, { line: 1, column: 0 }, 99, read)).toEqual({
      line: 3,
      column: 0,
    });
  });

  test("a count above one walks several lines across blocks", () => {
    const { root, map } = mount(`${LONG}\n\n${LONG}\n`);
    const { read } = grid(root, 20);
    expect(stepVisualLine(root, map, { line: 1, column: 20 }, 3, read)).toEqual({
      line: 3,
      column: 20,
    });
    expect(stepVisualLine(root, map, { line: 3, column: 20 }, -3, read)).toEqual({
      line: 1,
      column: 20,
    });
  });

  test("a point mid-line steps to the next line's start", () => {
    const { root, map } = mount(`${LONG}\n`);
    const { read } = grid(root, 20);
    expect(stepVisualLine(root, map, { line: 1, column: 7 }, 1, read)).toEqual({
      line: 1,
      column: 20,
    });
    expect(stepVisualLine(root, map, { line: 1, column: 27 }, -1, read)).toEqual({
      line: 1,
      column: 0,
    });
  });

  test("in a hard-wrapped paragraph each step lands on the source line of its first character", () => {
    const { root, map } = mount("aaaaaaaaaa bbbbbbbbbb\ncccccccccc dddddddddd\n");
    const points = walk(root, map, { line: 1, column: 0 }, grid(root, 15).read);
    expect(points.map((p) => [p.line, textFrom(map, p).slice(0, 4)])).toEqual([
      [1, "bbbb"],
      [2, "cc d"],
    ]);
  });

  test("a highlighted code block steps one code line at a time", async () => {
    const { root, map } = mount("```ts\nconst a = 1;\nlet b = 2;\nc();\n```\n");
    await highlightPreviewCode(root, new Map([[2, "ts"]]), {
      tokenize: async (code) =>
        code.split("\n").map((line) => {
          const [head = "", ...rest] = line.split(" ");
          return [
            { content: head, offset: 0, color: "#f00" },
            { content: rest.length > 0 ? ` ${rest.join(" ")}` : "", offset: 0, color: "#0f0" },
          ] as ThemedToken[];
        }),
      nextTask: async () => {},
      signal: new AbortController().signal,
    });
    expect(root.querySelector("code span")).not.toBe(null);
    const points = walk(root, map, { line: 2, column: 0 }, grid(root, 80).read);
    expect(points).toEqual([
      { line: 3, column: 0 },
      { line: 4, column: 0 },
    ]);
  });

  test("a plain code block steps onto each code line's own source line", () => {
    const { root, map } = mount("```\nconst a = 1;\nlet b = 2;\nc();\n```\n");
    const points = walk(root, map, { line: 2, column: 0 }, grid(root, 80).read);
    expect(points).toEqual([
      { line: 3, column: 0 },
      { line: 4, column: 0 },
    ]);
  });

  test("collapsed whitespace on an earlier row does not pull a step back", () => {
    const { root, map } = mount(`aaaa  ${"b".repeat(17)}\n`);
    const points = walk(root, map, { line: 1, column: 0 }, grid(root, 10).read);
    expect(points).toEqual([
      { line: 1, column: 11 },
      { line: 1, column: 21 },
    ]);
  });

  test("a paragraph set tighter than its glyph rects still steps every wrapped line", () => {
    const { root, map } = mount(`${LONG}\n`);
    // 13px glyph rects at a 12px pitch: each line's rect overlaps the next one's.
    const read: RangeRects = (range) => {
      const rows = new Set<number>();
      for (let k = range.startOffset; k < range.endOffset; k++) rows.add(Math.floor(k / 20));
      return [...rows].map((r) => ({ top: r * 12, bottom: r * 12 + 13, left: 0, right: 1 }));
    };
    expect(walk(root, map, { line: 1, column: 0 }, read)).toEqual([
      { line: 1, column: 20 },
      { line: 1, column: 40 },
    ]);
  });

  test("a table row with middle-aligned cells steps once per line of its tallest cell", () => {
    const { root, map } = mount("| a | b |\n|---|---|\n| two | note |\n| xx | yyy |\n");
    // Glyph rects are shorter than the line pitch, leaving a gap between lines.
    const box = (top: number): Box => ({ top, bottom: top + 8, left: 0, right: 1 });
    // "two" sits a half line down beside the two-line "note"; the two-line "xx" sits a
    // half line down beside the three-line "yyy". Each cell's characters split evenly
    // across its lines.
    const lines = new Map<string, Box[]>([
      ["a", [box(0)]],
      ["b", [box(0)]],
      ["two", [box(15)]],
      ["note", [box(10), box(20)]],
      ["xx", [box(35), box(45)]],
      ["yyy", [box(30), box(40), box(50)]],
    ]);
    const read = readByText(lines);
    const points = [{ line: 1, column: 0 }, ...walk(root, map, { line: 1, column: 0 }, read)];
    const tops = points.map((p) => visualLineBox(root, map, p, read)?.top);
    expect(tops).toEqual([0, 10, 20, 30, 40, 50]);
    const bottoms = points.map((p) => visualLineBox(root, map, p, read)?.bottom);
    expect(bottoms).toEqual([8, 18, 28, 38, 48, 58]);
  });

  test("a one-line step reads layout only in the blocks it crosses", () => {
    const blocks = Array.from({ length: 300 }, (_, i) => `para ${i}`);
    const { root, map } = mount(`${blocks.join("\n\n")}\n`);
    const g = grid(root, 20);
    const from = at(root, map, "para 150");
    g.blocksRead.length = 0;
    expect(stepVisualLine(root, map, from, 1, g.read)).toEqual(at(root, map, "para 151"));
    expect([...new Set(g.blocksRead)].sort((a, b) => a - b)).toEqual([150, 151]);
  });
});

describe("withinLines", () => {
  test("counts the visual lines between two points either way, across blocks", () => {
    const { root, map } = mount(`${LONG}\n\n${LONG}\n`);
    const { read } = grid(root, 20);
    const lastOfFirst = { line: 1, column: 40 };
    const firstOfSecond = { line: 3, column: 0 };
    expect(withinLines(root, map, lastOfFirst, firstOfSecond, 1, read)).toBe(true);
    expect(withinLines(root, map, firstOfSecond, lastOfFirst, 1, read)).toBe(true);
    expect(withinLines(root, map, { line: 1, column: 20 }, firstOfSecond, 1, read)).toBe(false);
    expect(withinLines(root, map, firstOfSecond, { line: 1, column: 20 }, 2, read)).toBe(true);
  });

  test("a block with no text between two lines adds none", () => {
    const { root, map } = mount("one\n\n![a](https://x.test/a.png)\n\n---\n\ntwo\n");
    const { read } = grid(root, 20);
    expect(withinLines(root, map, { line: 1, column: 0 }, { line: 7, column: 0 }, 1, read)).toBe(
      true,
    );
  });
});

describe("visualLineBox", () => {
  test("measures the DOMRects a browser hands back", () => {
    const { root, map } = mount(`${LONG}\n`);
    const gridRects = grid(root, 20).read;
    const read: RangeRects = (range) =>
      gridRects(range).map((b) => new DOMRect(b.left, b.top, b.right - b.left, b.bottom - b.top));
    expect(visualLineBox(root, map, { line: 1, column: 25 }, read)).toMatchObject({
      top: 10,
      bottom: 20,
    });
  });

  test("after a reflow, boxes the row now holding the point's character", () => {
    const { root, map } = mount(`${LONG}\n`);
    const p = { line: 1, column: 25 };
    expect(visualLineBox(root, map, p, grid(root, 20).read)).toMatchObject({ top: 10, bottom: 20 });
    expect(visualLineBox(root, map, p, grid(root, 10).read)).toMatchObject({ top: 20, bottom: 30 });
  });
});

describe("cursorBand", () => {
  test("spans the root in the scroller's content coordinates, padded to the line-height", () => {
    const { root, map } = mount(`${LONG}\n`);
    const scroller = document.createElement("div");
    scroller.scrollTop = 40;
    const rect: RectReader = (el) =>
      el === scroller
        ? { top: 100, bottom: 1100, left: 5, right: 505 }
        : { top: 50, bottom: 1050, left: 25, right: 325 };
    const read = grid(root, 20).read;
    expect(cursorBand(root, scroller, map, { line: 1, column: 25 }, 16, read, rect)).toEqual({
      top: 10 - 3 - 60,
      left: 20,
      width: 300,
      height: 16,
    });
    expect(cursorBand(root, scroller, map, { line: 1, column: 25 }, 0, read, rect)?.height).toBe(
      10,
    );
  });

  test("is null for a point the preview does not render", () => {
    const { root, map } = mount("");
    expect(cursorBand(root, root, map, { line: 1, column: 0 }, 16)).toBe(null);
  });
});

describe("linesBand", () => {
  // The root's own box, so a band's top is its first row's top and its height counts rows.
  const flat: RectReader = () => ({ top: 0, bottom: 1000, left: 0, right: 300 });

  test("spans every row the lines are laid out on, across blocks", () => {
    const { root, map } = mount(`${LONG}\n\nmiddle\n\n${LONG}\n`);
    const band = linesBand(root, root, map, { start: 1, end: 5 }, 0, grid(root, 20).read, flat);
    expect(band).toEqual({ top: 0, left: 0, width: 300, height: 7 * ROW });
  });

  test("ends on the row of a line's last character, not the soft break that wraps past it", () => {
    const { root, map } = mount("aaaaaaaaaa bbbbbbbbbb\ncccccccccc dddddddddd\n");
    const band = linesBand(root, root, map, { start: 1, end: 1 }, 0, grid(root, 21).read, flat);
    expect(band).toEqual({ top: 0, left: 0, width: 300, height: ROW });
  });

  test("lines with no text at either end give way to the lines with text between", () => {
    const { root, map } = mount(`${LONG}\n\nmiddle\n\n${LONG}\n`);
    const band = linesBand(root, root, map, { start: 2, end: 4 }, 0, grid(root, 20).read, flat);
    expect(band).toEqual({ top: 3 * ROW, left: 0, width: 300, height: ROW });
  });

  test("is null when none of the lines renders text", () => {
    const { root, map } = mount(`${LONG}\n\n\n\nmiddle\n`);
    expect(linesBand(root, root, map, { start: 2, end: 3 }, 0, grid(root, 20).read, flat)).toBe(
      null,
    );
  });

  test("leaves out an end row that also holds another line's text", () => {
    const { root, map } = mount(`${LONG}\n${LONG}\n`);
    const band = linesBand(root, root, map, { start: 1, end: 1 }, 0, grid(root, 20).read, flat);
    expect(band).toEqual({ top: 0, left: 0, width: 300, height: 2 * ROW });
  });
});

describe("heldRows", () => {
  test("are the starts of the rows the lines are laid out on, less an end row another line shares", () => {
    const { root, map } = mount(`${LONG}\n${LONG}\n`);
    const { read } = grid(root, 20);
    // Line 1 ends on the third 20-column row, at its tenth cell; line 2 runs on from there.
    expect(heldRows(root, map, { start: 1, end: 1 }, read)).toEqual([
      { line: 1, column: 0 },
      { line: 1, column: 20 },
    ]);
    expect(heldRows(root, map, { start: 2, end: 2 }, read)).toEqual([
      { line: 2, column: 9 },
      { line: 2, column: 49 },
    ]);
    expect(heldRows(root, map, { start: 1, end: 2 }, read)).toEqual([
      { line: 1, column: 0 },
      { line: 2, column: 49 },
    ]);
  });

  test("keep every row the lines are laid out on when each also holds another line's text", () => {
    const { root, map } = mount(`${LONG}\n${"x".repeat(25)}\n${LONG}\n`);
    // Line 2 starts on line 1's last row and ends on line 3's first.
    expect(heldRows(root, map, { start: 2, end: 2 }, grid(root, 20).read)).toEqual([
      { line: 1, column: 40 },
      { line: 2, column: 9 },
    ]);
  });

  test("is null when none of the lines renders text", () => {
    const { root, map } = mount(`${LONG}\n\n\n\nmiddle\n`);
    expect(heldRows(root, map, { start: 2, end: 3 }, grid(root, 20).read)).toBe(null);
  });
});

describe("lineAfter", () => {
  test("is the start of the row after a point's, inside its block", () => {
    const { root, map } = mount(`${LONG}\n${LONG}\n`);
    // Line 1 ends on the third 20-column row, at its tenth cell; line 2 runs on from there.
    expect(lineAfter(root, map, { line: 1, column: 45 }, grid(root, 20).read)).toEqual({
      line: 2,
      column: 9,
    });
  });

  test("is null on a block's last row, and for a point the preview does not render", () => {
    const { root, map } = mount(`${LONG}\n\n\n\nmiddle\n`);
    const { read } = grid(root, 20);
    expect(lineAfter(root, map, { line: 1, column: 45 }, read)).toBe(null);
    expect(lineAfter(root, map, { line: 2, column: 0 }, read)).toBe(null);
  });
});

describe("pointForLine", () => {
  const PLAN = "# Head\n\npara\n\n";

  test("a line with text maps to its start", () => {
    const { map } = mount(PLAN);
    expect(pointForLine(map, 1, 4)).toEqual({ line: 1, column: 0 });
  });

  test("a blank line maps to the next line with text", () => {
    const { map } = mount(PLAN);
    expect(pointForLine(map, 2, 4)).toEqual({ line: 3, column: 0 });
  });

  test("a trailing blank maps to the last line with text", () => {
    const { map } = mount(PLAN);
    expect(pointForLine(map, 4, 4)).toEqual({ line: 3, column: 0 });
  });

  test("an empty preview has no point", () => {
    const { map } = mount("");
    expect(pointForLine(map, 1, 1)).toBe(null);
  });
});

describe("lastVisualLine", () => {
  test("is the last line of the last block with text", () => {
    const { root, map } = mount(`one\n\n${LONG}\n\n---\n`);
    expect(lastVisualLine(root, map, grid(root, 20).read)).toEqual({ line: 3, column: 40 });
  });
});

describe("readingPoint", () => {
  test("is the first visual line whose bottom clears the reading zone", () => {
    const { root, map } = mount(`${LONG}\n\n${LONG}\n`);
    const g = grid(root, 20);
    // Rows sit at 0, 10, 20 (block 0) and 30, 40, 50 (block 1); the zone is 13 below the top.
    expect(readingPoint(root, map, 25, g.read, g.rect)).toEqual({ line: 3, column: 0 });
    expect(readingPoint(root, map, 10, g.read, g.rect)).toEqual({ line: 1, column: 40 });
  });

  test("passes over a block whose padding, not its text, reaches the reading zone", () => {
    const { root, map } = mount(`${LONG}\n\n${LONG}\n`);
    const g = grid(root, 20);
    const padded: RectReader = (el) =>
      el === root.firstElementChild ? { ...g.rect(el), bottom: 300 } : g.rect(el);
    expect(readingPoint(root, map, 25, g.read, padded)).toEqual({ line: 3, column: 0 });
  });

  test("reads only the blocks above a closed fold", () => {
    const { root, map } = mount("one\n\ntwo\n\nthree\n\nfour\n\nfive\n\nsix\n");
    const g = folded(root, grid(root, 20), 2);
    // Rows sit at 0 and 10; the zone is 13 below the top.
    expect(readingPoint(root, map, -8, g.read, g.rect)).toEqual({ line: 1, column: 0 });
    expect(readingPoint(root, map, 90, g.read, g.rect)).toEqual({ line: 3, column: 0 });
  });

  test("measuring lines across blocks leaves at most one range alive", () => {
    const { root, map } = mount(`${LONG}\n\n${LONG}\n\n${LONG}\n`);
    const g = grid(root, 20);
    const createRange = spyOn(document, "createRange");
    try {
      const point = readingPoint(root, map, 45, g.read, g.rect);
      expect(point).not.toBeNull();
      expect(visualLineBox(root, map, point as TextPoint, g.read)).not.toBeNull();
      expect(g.blocksRead.length).toBeGreaterThan(1);
      expect(createRange.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      createRange.mockRestore();
    }
  });
});

describe("visualLineRange", () => {
  test("a point's own line runs to the next line's first character", () => {
    const { root, map } = mount(`${LONG}\n`);
    const p = { line: 1, column: 25 };
    const range = visualLineRange(root, map, p, p, grid(root, 20).read);
    expect(range?.toString()).toBe(LONG.slice(20, 40));
  });

  test("spans from the first point's line through the second's", () => {
    const { root, map } = mount(`${LONG}\n`);
    const range = visualLineRange(
      root,
      map,
      { line: 1, column: 5 },
      { line: 1, column: 25 },
      grid(root, 20).read,
    );
    expect(range?.toString()).toBe(LONG.slice(0, 40));
  });

  test("a block's last visual line ends at the block's end", () => {
    const { root, map } = mount(`${LONG}\n`);
    const p = { line: 1, column: 45 };
    const range = visualLineRange(root, map, p, p, grid(root, 20).read);
    expect(range?.toString().trimEnd()).toBe(LONG.slice(40));
  });

  test("spans the blocks between two blocks' lines", () => {
    const { root, map } = mount(`${LONG}\n\nmiddle\n\n${LONG}\n`);
    const range = visualLineRange(
      root,
      map,
      { line: 1, column: 0 },
      { line: 5, column: 45 },
      grid(root, 20).read,
    ) as Range;
    expect(range.toString()).toContain("middle");
    expect(map.linesOf(range)).toEqual({ start: 1, end: 5 });
  });

  test("a visual line across a soft break covers both source lines, as a drag does", () => {
    const { root, map } = mount("aaaaaaaaaa bbbbbbbbbb\ncccccccccc dddddddddd\n");
    const { read } = grid(root, 15);
    const range = visualLineRange(
      root,
      map,
      { line: 1, column: 15 },
      { line: 1, column: 15 },
      read,
    ) as Range;
    expect(map.linesOf(range)).toEqual({ start: 1, end: 2 });
    const nodeWith = (needle: string) =>
      [...(root.querySelector("p")?.childNodes ?? [])].find((n) =>
        n.textContent?.includes(needle),
      ) as Text;
    const drag = document.createRange();
    drag.setStart(nodeWith("bbbb"), 15);
    drag.setEnd(nodeWith("cccc"), 8);
    expect(drag.toString()).toBe(range.toString());
    expect(map.linesOf(drag)).toEqual({ start: 1, end: 2 });
  });

  test("a table row's visual lines cover the whole row, as a drag across it does", () => {
    const { root, map } = mount("intro\n\n| a | b |\n|---|---|\n| two | yyy |\n");
    const box = (top: number): Box => ({ top, bottom: top + 8, left: 0, right: 1 });
    // "two" sits middle-aligned on the second of the three-line "yyy".
    const lines = new Map<string, Box[]>([
      ["intro", [box(0)]],
      ["a", [box(10)]],
      ["b", [box(10)]],
      ["two", [box(30)]],
      ["yyy", [box(20), box(30), box(40)]],
    ]);
    const read = readByText(lines);
    const intro = { line: 1, column: 0 };
    const row = stepVisualLine(root, map, intro, 2, read);
    expect(row.line).toBe(5);
    const own = visualLineRange(root, map, row, row, read) as Range;
    expect(own.collapsed).toBe(false);
    const span = visualLineRange(root, map, intro, row, read) as Range;
    expect(map.linesOf(span)).toEqual({ start: 1, end: 5 });
  });

  test("spans the same lines when the points come in either order", () => {
    const { root, map } = mount(`${LONG}\n\nmiddle\n\n${LONG}\n`);
    const read = grid(root, 20).read;
    const up = visualLineRange(
      root,
      map,
      { line: 5, column: 45 },
      { line: 1, column: 25 },
      read,
    ) as Range;
    expect(up.toString().startsWith(LONG.slice(20, 40))).toBe(true);
    expect(map.linesOf(up)).toEqual({ start: 1, end: 5 });
  });

  test("is null for a point the preview does not render", () => {
    const { root, map } = mount("");
    const p = { line: 1, column: 0 };
    expect(visualLineRange(root, map, p, p) === null).toBe(true);
  });
});

describe("rowAt", () => {
  test("is the start of the visual line under the height, wherever its block wraps", () => {
    const { root, map } = mount(`${LONG}\n`);
    const narrow = grid(root, 20);
    expect(rowAt(root, map, 15, narrow.read, narrow.rect)).toEqual({ line: 1, column: 20 });
    const wide = grid(root, 30);
    expect(rowAt(root, map, 15, wide.read, wide.rect)).toEqual({ line: 1, column: 30 });
  });

  test("above every block is the first line, and past the end the last", () => {
    const { root, map } = mount(`${LONG}\n\ntail\n`);
    const g = grid(root, 20);
    expect(rowAt(root, map, -5, g.read, g.rect)).toEqual({ line: 1, column: 0 });
    expect(rowAt(root, map, 35, g.read, g.rect)).toEqual({ line: 3, column: 0 });
    expect(rowAt(root, map, 500, g.read, g.rect)).toEqual({ line: 3, column: 0 });
  });

  test("over a block's padding below its text, such as a comment slot's, is its last line", () => {
    const { root, map } = mount(`${LONG}\n\ntail\n`);
    const g = grid(root, 20);
    // The first block's slot pads it to 300, which pushes the second block down after it.
    const padded: RectReader = (el) => ({
      ...g.rect(el),
      bottom: el === root.firstElementChild ? 300 : 310,
    });
    expect(rowAt(root, map, 100, g.read, padded)).toEqual({ line: 1, column: 40 });
  });

  test("reads only the blocks above a closed fold, and past them is their last line", () => {
    const { root, map } = mount("one\n\ntwo\n\nthree\n\nfour\n\nfive\n\nsix\n");
    const g = folded(root, grid(root, 20), 2);
    expect(rowAt(root, map, 5, g.read, g.rect)).toEqual({ line: 1, column: 0 });
    expect(rowAt(root, map, 500, g.read, g.rect)).toEqual({ line: 3, column: 0 });
  });

  test("over a block with no text, is the next block's first line, else the previous block's last", () => {
    const box = (top: number): Box => ({ top, bottom: top + 10, left: 0, right: 1 });
    const read = readByText(
      new Map([
        ["one", [box(0)]],
        ["two", [box(20)]],
      ]),
    );
    const stacked =
      (root: Element): RectReader =>
      (el) => ({ top: 0, bottom: ([...root.children].indexOf(el) + 1) * 10, left: 0, right: 0 });

    const between = mount("one\n\n---\n\ntwo\n");
    expect(rowAt(between.root, between.map, 15, read, stacked(between.root))).toEqual({
      line: 5,
      column: 0,
    });
    const last = mount("one\n\n---\n");
    expect(rowAt(last.root, last.map, 15, read, stacked(last.root))).toEqual({
      line: 1,
      column: 0,
    });
  });

  test("is null when nothing renders text", () => {
    const { root, map } = mount("");
    expect(rowAt(root, map, 5)).toBe(null);
  });
});

describe("previewPlanLines", () => {
  /** The blocks from `foldedFrom` on are folded away. */
  const mountLines = (
    text: string,
    width: number,
    scroller = document.createElement("div"),
    foldedFrom?: number,
  ) => {
    const { root, map } = mount(text);
    const all = grid(root, width);
    const g = foldedFrom === undefined ? all : folded(root, all, foldedFrom);
    const inWindow = (box: Box): Box => ({
      ...box,
      top: box.top - scroller.scrollTop,
      bottom: box.bottom - scroller.scrollTop,
    });
    // The grid gives each block its foot alone; here every block also starts where the last ends.
    const rect: RectReader = (el) => {
      const before = el.previousElementSibling;
      const box = g.rect(el);
      const top = before && root.contains(before) && box.bottom > 0 ? g.rect(before).bottom : 0;
      return inWindow({ ...box, top });
    };
    return previewPlanLines(
      { root, scroller, map, lineHeight: ROW },
      {
        rects: (range) => g.read(range).map(inWindow),
        rect: (el) => (el === scroller ? { top: 0, bottom: 0, left: 0, right: 0 } : rect(el)),
      },
    );
  };

  test("a height finds the line of wrapped text there, and the line its place in the source", () => {
    const lines = mountLines(`${LONG}\n\ntail\n`, 20);
    const second = lines.at(15);
    expect(second).toEqual({ top: 10, bottom: 20 });
    expect(lines.startOf(second!)).toEqual({ line: 1, column: 20 });
  });

  test("a line keeps its place in the source as the plan scrolls", () => {
    const scroller = document.createElement("div");
    const lines = mountLines(`${LONG}\n`, 20, scroller);
    const first = lines.at(5)!;
    for (const top of [20, 0]) {
      scroller.scrollTop = top;
      expect(lines.startOf(first)).toEqual({ line: 1, column: 0 });
    }
  });

  test("past the end is the last line", () => {
    const lines = mountLines(`${LONG}\n\ntail\n`, 20);
    expect(lines.startOf(lines.at(900)!)).toEqual({ line: 3, column: 0 });
  });

  test("counts the lines between two across blocks, in either order", () => {
    const lines = mountLines(`${LONG}\n\ntail\n`, 20);
    const first = lines.at(0)!;
    const last = lines.at(900)!;
    // LONG wraps to three rows of 20.
    expect(lines.count(first, last)).toBe(4);
    expect(lines.count(last, first)).toBe(4);
  });

  test("the lines end above a closed fold", () => {
    const plan = ["first", "second", "third", "fourth", "fifth"].join("\n\n");
    const lines = mountLines(plan, 20, undefined, 2);
    expect(lines.startOf(lines.at(5)!)).toEqual({ line: 1, column: 0 });
    expect(lines.startOf(lines.at(900)!)).toEqual({ line: 3, column: 0 });
    expect(lines.of({ line: 5, column: 0 })).toBe(null);
  });

  test("has no line when nothing renders text", () => {
    expect(mountLines("", 20).at(5)).toBe(null);
  });
});
