import "@ui/support/setup.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { markDuo, onDuo } from "$lib/duo.ts";

// Which device is an iPhone Duo, and that styles/duo.css reaches no other: any rule in it
// that doesn't start at the page's mark would reach every device. What the rules do on a
// Duo's screens is test/e2e/iphone-duo.e2e.ts.
const css = readFileSync(new URL("../styles/duo.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

/** Each comma-separated selector in `prelude`, with what its parentheses hold dropped. */
function selectors(prelude: string): string[] {
  let flat = prelude;
  while (/\([^()]*\)/.test(flat)) flat = flat.replace(/\([^()]*\)/g, "");
  return flat.split(",").map((selector) => selector.trim());
}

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

describe("duo.css", () => {
  test("every rule hangs on the Duo's mark", () => {
    const preludes = [...css.matchAll(/([^{};]+)\{/g)]
      .map((match) => match[1]!.trim())
      .filter((prelude) => !prelude.startsWith("@media"));

    expect(preludes).not.toBeEmpty();
    expect(
      preludes.flatMap(selectors).filter((selector) => !selector.startsWith(":root[data-duo]")),
    ).toEqual([]);
  });
});
