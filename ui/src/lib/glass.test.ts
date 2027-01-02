import "@ui/support/setup.ts";
import { describe, expect, test } from "bun:test";

import { clipAround, glassEdges, glideTo, type Mark, panesOver } from "$lib/glass.ts";
import type { TextPoint } from "$lib/planSourceMap.ts";

// Which panes show over which lines, when they glide there, and how wide they are. Where the
// lines lie, and what the panes look like, is test/e2e/glass.e2e.ts.

const ROW = 20;

/** Lines `first` through `last`, one row each from the plan's top. */
const lines = (first: number, last = first): Mark => ({
  start: { line: first, column: 0 },
  end: { line: last, column: 0 },
  top: first * ROW,
  height: (last - first + 1) * ROW,
  wide: false,
});
const MOUSE = { keysLead: false, composing: false };
const KEYS = { keysLead: true, composing: false };
const COMPOSING = { keysLead: false, composing: true };

describe("panesOver", () => {
  test.each([
    ["the mouse's line while the mouse leads", lines(3), lines(8), MOUSE, lines(3)],
    ["the keyboard's line while the keys lead", lines(3), lines(8), KEYS, lines(8)],
    ["the keyboard's line once the mouse has left", null, lines(8), MOUSE, lines(8)],
    ["nothing while the keys are on a comment", lines(3), null, KEYS, null],
  ])("one clear pane points at %s", (_, hover, cursor, by, over) => {
    expect(panesOver({ held: null, hover, cursor }, by)).toEqual({
      main: over && { ...over, held: false },
      second: null,
    });
  });

  test("held lines take the pane, and no clear one shows beside it during a selection", () => {
    expect(panesOver({ held: lines(4, 6), hover: lines(9), cursor: lines(6) }, MOUSE)).toEqual({
      main: { ...lines(4, 6), held: true },
      second: null,
    });
  });

  test("a clear pane points at another line while a comment is open", () => {
    const marks = { held: lines(4, 6), hover: lines(9), cursor: lines(6) };
    expect(panesOver(marks, COMPOSING).second).toEqual(lines(9));
  });

  test.each([4, 5, 6])("no second pane lies inside the held one, over line %i", (line) => {
    const marks = { held: lines(4, 6), hover: lines(line), cursor: null };
    expect(panesOver(marks, COMPOSING).second).toBeNull();
  });
});

describe("glideTo", () => {
  /** A pane on line 3 that took it at 1000ms. */
  const was = { ...lines(3), glide: true, at: 1000 };
  const near = (a: TextPoint, b: TextPoint) => Math.abs(a.line - b.line) <= 2;
  const step = (now: number, moves = true) => ({ now, moves, near, duration: 160 });

  test.each([
    ["glides to a near line once it rests", was, lines(4), step(1160), { glide: true, at: 1160 }],
    ["lands while its last move runs", was, lines(4), step(1159), { glide: false, at: 1159 }],
    ["lands on a far line", was, lines(9), step(2000), { glide: false, at: 2000 }],
    ["lands where nothing moved it", was, lines(4), step(2000, false), { glide: false, at: 2000 }],
    ["lands where there was none", null, lines(4), step(2000), { glide: false, at: 2000 }],
    ["glides on while its line stays", was, lines(3), step(1050), { glide: true, at: 1000 }],
    ["stays put in a new layout", was, lines(3), step(1050, false), { glide: false, at: 1000 }],
    ["takes one more held line", was, lines(3, 4), step(1160), { glide: true, at: 1160 }],
  ])("a pane %s", (_, from, to, by, move) => {
    expect(glideTo(from, to, by)).toEqual(move);
  });
});

describe("clipAround", () => {
  const card = (top: number, bottom: number, radius = 0) => ({
    ...{ top, bottom, left: 24, right: 124 },
    radius,
  });
  /** What a pane keeps before its holes. */
  const WHOLE = "M0 0H1000000V1000000H0Z";

  test("leaves every cutout over the pane's lines out of it, placed from the pane's corner", () => {
    const over = { top: 100, height: 200 };
    // The pane starts 4px in from the plan and 2px above its lines.
    expect(clipAround([card(118, 148), card(198, 218)], over)).toBe(
      `path(evenodd, "${WHOLE}` +
        "M20 20H120a0 0 0 0 1 0 0V50a0 0 0 0 1 0 0H20a0 0 0 0 1 0 0V20a0 0 0 0 1 0 0Z" +
        'M20 100H120a0 0 0 0 1 0 0V120a0 0 0 0 1 0 0H20a0 0 0 0 1 0 0V100a0 0 0 0 1 0 0Z")',
    );
  });

  test("rounds a cutout's corners, at most into a half circle", () => {
    expect(clipAround([card(118, 148, 50)], { top: 100, height: 200 })).toBe(
      `path(evenodd, "${WHOLE}M35 20H105a15 15 0 0 1 15 15V35a15 15 0 0 1 -15 15H35a15 15 0 0 1 -15 -15V35a15 15 0 0 1 15 -15Z")`,
    );
  });

  test.each([
    ["above", card(60, 100)],
    ["below", card(300, 330)],
  ])("cuts nothing for a comment just %s the lines", (_, comment) => {
    expect(clipAround([comment], { top: 100, height: 200 })).toBe("none");
  });
});

describe("glassEdges", () => {
  test("ends 8px past the reading column", () => {
    expect(glassEdges({ plan: 1000, column: 700 })).toEqual({ left: 4, width: 704, wide: 992 });
  });

  test("ends 4px inside the plan where the column reaches further", () => {
    expect(glassEdges({ plan: 382, column: 370 })).toEqual({ left: 4, width: 374, wide: 374 });
    expect(glassEdges({ plan: 382, column: 800 })).toEqual({ left: 4, width: 374, wide: 374 });
  });
});
