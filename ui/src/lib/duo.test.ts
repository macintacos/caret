import "@ui/support/setup.ts";
import { afterEach, describe, expect, test } from "bun:test";

import { markDuo, onDuo } from "$lib/duo.ts";

describe("markDuo", () => {
  const realMatchMedia = globalThis.matchMedia;

  afterEach(() => {
    globalThis.matchMedia = realMatchMedia;
    delete document.documentElement.dataset.duo;
  });

  /** A browser that answers a query by whether the device meets every condition in it. */
  function onDevice(...facts: string[]): void {
    globalThis.matchMedia = ((query: string) => ({
      matches: query.split(" and ").every((condition) => facts.includes(condition)),
    })) as typeof matchMedia;
  }

  const TOUCH = ["(hover: none)", "(pointer: coarse)"];

  test("marks the page on a Duo", () => {
    onDevice(...TOUCH, "(device-width: 466px)", "(device-height: 678px)");
    markDuo();
    expect(onDuo()).toBe(true);
  });

  test.each([
    ["of another width", [...TOUCH, "(device-width: 402px)", "(device-height: 678px)"]],
    ["of another height", [...TOUCH, "(device-width: 466px)", "(device-height: 874px)"]],
    [
      "with a mouse",
      ["(hover: hover)", "(pointer: fine)", "(device-width: 466px)", "(device-height: 678px)"],
    ],
  ])("leaves the page of a screen %s unmarked", (_, facts) => {
    onDevice(...facts);
    markDuo();
    expect(onDuo()).toBe(false);
  });
});
