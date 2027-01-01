import "@ui/support/setup.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { until } from "@ui/support/helpers.ts";
import { watchTyping } from "$lib/duoTyping.ts";

// It listens for as long as the page lives, so one call serves every test.
watchTyping();

const typing = () => document.documentElement.hasAttribute("data-typing");
/** happy-dom's window is another object than the global `window`, so the target is set here. */
const onWindow = (type: "blur" | "focus") =>
  window.dispatchEvent(Object.defineProperty(new FocusEvent(type), "target", { value: window }));

let field: HTMLTextAreaElement;

beforeEach(() => {
  document.body.innerHTML = `<div class="plan-body"><textarea></textarea></div><input />`;
  const textarea = document.querySelector("textarea");
  if (textarea === null) throw new Error("no field");
  field = textarea;
});

afterEach(() => {
  field.blur();
  onWindow("focus");
  document.body.replaceChildren();
});

describe("the typing mark", () => {
  test("comes at once with a field in the plan's pane", () => {
    expect(typing()).toBe(false);
    field.focus();
    expect(typing()).toBe(true);
  });

  test("stays away for a field outside it", () => {
    document.querySelector("input")?.focus();
    expect(typing()).toBe(false);
  });

  test("goes at once when the field loses the focus with no press", () => {
    field.focus();
    field.blur();
    expect(typing()).toBe(false);
  });

  test("goes when the focused field leaves the page", async () => {
    field.focus();
    field.remove();
    expect(await until(() => !typing())).toBe(true);
  });

  test("stays while another part of the page changes", async () => {
    field.focus();
    document.querySelector("input")?.remove();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(typing()).toBe(true);
  });
});

describe("the window's focus", () => {
  test("takes the mark with it, though the field stays active, and brings it back", () => {
    field.focus();
    onWindow("blur");
    expect(document.activeElement === field).toBe(true);
    expect(typing()).toBe(false);

    onWindow("focus");
    expect(typing()).toBe(true);
  });
});
