import "@ui/support/setup.ts";
import { expect, test } from "bun:test";

import { sourcePlanLines } from "$lib/diffview/sourceLines.ts";
import type { RectReader } from "$lib/geometry.ts";

/** A source view whose rows lie at `spans`, 100px down a scroller scrolled by 30. */
function mount(spans: [number, number][]) {
  const scroller = document.createElement("div");
  scroller.scrollTop = 30;
  const host = document.createElement("div");
  scroller.append(host);
  const root = host.attachShadow({ mode: "open" });
  // A wide block's rows stand in a card of their own.
  root.innerHTML = spans
    .map((_, i) => (i === 1 ? `<div><p data-line="2"></p></div>` : `<p data-line="${i + 1}"></p>`))
    .join("");
  const read: RectReader = (el) => {
    const [top, bottom] = spans[Number(el.getAttribute("data-line")) - 1] ?? [0, 0];
    return { top: top + 70, bottom: bottom + 70, left: 0, right: 0 };
  };
  const view: RectReader = (el) =>
    el === scroller ? { top: 100, bottom: 600, left: 0, right: 0 } : read(el);
  return { lines: sourcePlanLines(host, scroller, view), scroller };
}

/** `mount` for rows of which some are drawn. */
function mountDrawn(spans: [number, number][]) {
  const { lines, scroller } = mount(spans);
  if (lines === null) throw new Error("the view has drawn no lines");
  return { lines, scroller };
}

const ROWS: [number, number][] = [
  [0, 20],
  [20, 50],
  [120, 140],
];

test("a height finds the source line there, past a comment between two, the nearest", () => {
  const { lines } = mountDrawn(ROWS);
  expect(lines.at(25)).toEqual({ top: 20, bottom: 50 });
  expect(lines.at(60)).toEqual({ top: 20, bottom: 50 });
  expect(lines.at(9000)).toEqual({ top: 120, bottom: 140 });
});

test("a line and its source point lead to each other", () => {
  const { lines } = mountDrawn(ROWS);
  expect(lines.startOf({ top: 120, bottom: 140 })).toEqual({ line: 3, column: 0 });
  expect(lines.of({ line: 2, column: 0 })).toEqual({ top: 20, bottom: 50 });
  expect(lines.of({ line: 9, column: 0 })).toBe(null);
});

test("counts the lines between two, in either order", () => {
  const { lines } = mountDrawn(ROWS);
  const [first, , last] = ROWS.map(([top, bottom]) => ({ top, bottom }));
  expect(lines.count(first!, last!)).toBe(3);
  expect(lines.count(last!, first!)).toBe(3);
  expect(lines.count(last!, last!)).toBe(1);
});

test("a press finds the line under it however far the view has scrolled since", () => {
  const { lines, scroller } = mountDrawn(ROWS);
  expect(lines.pressed(95)).toEqual({ top: 20, bottom: 50 });
  scroller.scrollTop = 130;
  expect(lines.pressed(95)).toEqual({ top: 120, bottom: 140 });
});

test("a line's height is the usual one, past rows shorter or taller than it", () => {
  const { lines } = mountDrawn([
    [0, 4],
    [4, 24],
    [24, 44],
    [44, 64],
    [64, 200],
  ]);
  expect(lines.lineHeight).toBe(20);
});

test("the lines end above a closed fold, whose rows take no room", () => {
  const { lines } = mountDrawn([
    [0, 20],
    [20, 40],
    [0, 0],
    [0, 0],
  ]);
  expect(lines.at(9000)).toEqual({ top: 20, bottom: 40 });
  expect(lines.of({ line: 3, column: 0 })).toBe(null);
  expect(lines.lineHeight).toBe(20);
});

test("has no lines before the rows are drawn", () => {
  expect(mount([]).lines).toBeNull();
});
