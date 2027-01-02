import { describe, expect, test } from "bun:test";

import { revealBy } from "./composerReveal.ts";

const view = { top: 50, bottom: 250 };

describe("revealBy", () => {
  test("moves nothing for a region already in view", () => {
    expect(revealBy([{ top: 60, bottom: 240 }], view)).toBe(0);
  });

  test("moves just far enough to clear either edge", () => {
    expect(revealBy([{ top: 120, bottom: 300 }], view)).toBe(50);
    expect(revealBy([{ top: 30, bottom: 200 }], view)).toBe(-20);
  });

  test("shows the first region that fits, and the last one's foot when none does", () => {
    const whole = { top: 100, bottom: 400 };
    const field = { top: 200, bottom: 300 };
    expect(revealBy([whole, field], view)).toBe(50);
    expect(revealBy([whole, { top: 90, bottom: 400 }], view)).toBe(150);
  });

  test("shows the last region's top in a view with no height", () => {
    expect(revealBy([{ top: 90, bottom: 400 }], { top: 50, bottom: 50 })).toBe(40);
  });
});
