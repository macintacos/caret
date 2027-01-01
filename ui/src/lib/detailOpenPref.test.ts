import "@ui/support/setup.ts";
import { beforeEach, describe, expect, test } from "bun:test";

import { withBlockedStorage } from "@ui/support/storage.ts";
import { DETAIL_OPEN_KEY, isDetailOpen, rememberDetailOpen } from "$lib/detailOpenPref.ts";

beforeEach(() => localStorage.clear());

describe("the reviews whose detail the reader opened", () => {
  test("a review the reader never opened reads as folded", () => {
    expect(isDetailOpen("r1")).toBe(false);
  });

  test("each review keeps its own choice, and closing takes it back", () => {
    rememberDetailOpen("r1", true);
    rememberDetailOpen("r2", true);
    rememberDetailOpen("r1", false);
    expect([isDetailOpen("r1"), isDetailOpen("r2")]).toEqual([false, true]);
  });

  test("forgets the review opened longest ago once 50 newer ones are", () => {
    for (let n = 0; n <= 50; n++) rememberDetailOpen(`r${n}`, true);
    expect([isDetailOpen("r0"), isDetailOpen("r1"), isDetailOpen("r50")]).toEqual([
      false,
      true,
      true,
    ]);
  });

  test("a stored value of another shape reads as folded and is replaced", () => {
    for (const junk of ["{", '{"r1":true}', "[1,2]", "null"]) {
      localStorage.setItem(DETAIL_OPEN_KEY, junk);
      expect(isDetailOpen("r1")).toBe(false);
      rememberDetailOpen("r1", true);
      expect(isDetailOpen("r1")).toBe(true);
    }
  });

  test("a blocked store reads as folded and never throws", () => {
    withBlockedStorage(() => {
      rememberDetailOpen("r1", true);
      expect(isDetailOpen("r1")).toBe(false);
    });
  });
});
