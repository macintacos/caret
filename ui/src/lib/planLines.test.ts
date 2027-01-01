import { describe, expect, test } from "bun:test";

import { nearestSpan } from "$lib/planLines.ts";

describe("nearestSpan", () => {
  const spans = [
    { top: 0, bottom: 20 },
    { top: 20, bottom: 40 },
    { top: 80, bottom: 120 },
  ];
  test.each([
    [-50, 0],
    [25, 1],
    [55, 1],
    [70, 2],
    [500, 2],
  ])("the span nearest %d is %d", (y, index) => {
    expect(nearestSpan(spans, y)).toBe(index);
  });
  test("is -1 with no spans", () => expect(nearestSpan([], 5)).toBe(-1));
});
