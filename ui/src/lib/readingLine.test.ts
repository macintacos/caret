import { describe, expect, test } from "bun:test";

import { edgeSpeed, pageExtent, readingLineAt, scrollToRead } from "$lib/readingLine.ts";

const PAGE = { first: 20, rest: 200 };

test("the reading position starts on the first line and comes down to its rest", () => {
  expect(readingLineAt(0, PAGE)).toBe(20);
  expect(readingLineAt(180, PAGE)).toBe(380);
  expect(readingLineAt(1000, PAGE)).toBe(1200);
});

test.each([
  [20, 0],
  [90, 35],
  [380, 180],
  [1200, 1000],
])("the line at %d is read at a scroll of %d", (y, scroll) => {
  expect(scrollToRead(y, PAGE)).toBe(scroll);
});

test("a plan shorter than the screen still scrolls to its last line", () => {
  // Line 60 is read at a scroll of 20, in a window of 500.
  expect(pageExtent(60, 500, PAGE)).toBe(520);
});

describe("edgeSpeed", () => {
  test("scrolls only near an edge, faster the nearer", () => {
    expect(edgeSpeed(250, 500)).toBe(0);
    expect(edgeSpeed(470, 500)).toBeGreaterThan(0);
    expect(edgeSpeed(499, 500)).toBeGreaterThan(edgeSpeed(470, 500));
    expect(edgeSpeed(5, 500)).toBeLessThan(0);
  });
});
