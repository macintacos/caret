import "@ui/support/setup.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { handClock } from "@ui/support/hand-clock.ts";
import { until } from "@ui/support/helpers.ts";
import { watchTyping } from "$lib/duoTyping.ts";

const CLICK_WAIT_MS = 400;
const PRESS_MS = 2000;

const { schedule, wait } = handClock();

// It listens for as long as the page lives, so one call serves every test.
watchTyping(schedule);

const typing = () => document.documentElement.hasAttribute("data-typing");

const pointer = (type: string, init: PointerEventInit = {}) =>
  field.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, ...init }));
const mouse = (type: string) => field.dispatchEvent(new MouseEvent(type, { bubbles: true }));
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
  wait(PRESS_MS);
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

describe("a press that takes the focus", () => {
  test("keeps the mark until its click, which comes within the wait after the lift", () => {
    field.focus();
    pointer("pointerdown");
    pointer("pointerup");
    mouse("mousedown");
    field.blur();
    mouse("mouseup");
    wait(CLICK_WAIT_MS - 1);
    expect(typing()).toBe(true);

    mouse("click");
    expect(typing()).toBe(true);
    wait(0);
    expect(typing()).toBe(false);
  });

  test.each([
    ["finger", () => pointer("pointerdown"), () => pointer("pointerup")],
    ["mouse", () => mouse("mousedown"), () => mouse("mouseup")],
  ])("lets the mark go when no click follows the %s's lift", (_, down, up) => {
    field.focus();
    down();
    field.blur();
    up();
    wait(CLICK_WAIT_MS - 1);
    expect(typing()).toBe(true);
    wait(1);
    expect(typing()).toBe(false);
  });

  test("lets the mark go in the end when it never lifts", () => {
    field.focus();
    pointer("pointerdown");
    field.blur();
    wait(PRESS_MS - 1);
    expect(typing()).toBe(true);
    wait(1);
    expect(typing()).toBe(false);
  });

  test("counts for longer while the finger moves", () => {
    field.focus();
    pointer("pointerdown");
    field.blur();
    wait(PRESS_MS - 1);
    pointer("pointermove", { buttons: 1 });
    wait(PRESS_MS - 1);
    expect(typing()).toBe(true);
    wait(1);
    expect(typing()).toBe(false);
  });

  test("lets the mark go when the browser cancels it", () => {
    field.focus();
    pointer("pointerdown");
    field.blur();
    pointer("pointercancel");
    wait(0);
    expect(typing()).toBe(false);
  });

  test("leaves the mark to a field that still has the focus", () => {
    field.focus();
    pointer("pointerdown");
    pointer("pointerup");
    mouse("click");
    wait(0);
    expect(typing()).toBe(true);
  });
});

describe("what is no press", () => {
  test.each([
    ["a second finger", () => pointer("pointerdown", { isPrimary: false })],
    ["a mouse that moves with no button down", () => pointer("pointermove", { buttons: 0 })],
  ])("%s doesn't keep the mark", (_, act) => {
    field.focus();
    act();
    field.blur();
    expect(typing()).toBe(false);
  });

  test.each(["pointerup", "pointercancel"])("a second finger's %s ends no press", (type) => {
    field.focus();
    pointer("pointerdown");
    field.blur();
    pointer(type, { isPrimary: false });
    wait(CLICK_WAIT_MS);
    expect(typing()).toBe(true);
  });
});

describe("the window's focus", () => {
  test("takes the mark with it, though the field stays active, and brings it back", () => {
    field.focus();
    onWindow("blur");
    wait(0);
    expect(document.activeElement === field).toBe(true);
    expect(typing()).toBe(false);

    onWindow("focus");
    expect(typing()).toBe(true);
  });

  test("ends a press that never lifts", () => {
    field.focus();
    pointer("pointerdown");
    onWindow("blur");
    wait(0);
    expect(typing()).toBe(false);
  });

  test("brings the mark back only after the click, when a press brought the focus", () => {
    field.focus();
    onWindow("blur");
    wait(0);

    pointer("pointerdown");
    onWindow("focus");
    expect(typing()).toBe(false);
    mouse("click");
    wait(0);
    expect(typing()).toBe(true);
  });
});
