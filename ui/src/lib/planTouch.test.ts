import "@ui/support/setup.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { handClock } from "@ui/support/hand-clock.ts";
import { watchPlanTouch } from "$lib/planTouch.ts";

const HOLD_MS = 400;
const AT = { x: 50, y: 200 };

/** A plan of one block holding text, a link and a button, with a comment after it. */
function arrange({ moving = false, tapUsed = true } = {}) {
  const scroller = document.createElement("div");
  scroller.innerHTML = `<div class="plan-preview"><p>Text <em>here</em> <a href="#x">link</a>
    <button>+</button></p><div data-preview-slot><span>A comment</span></div></div>`;
  document.body.append(scroller);
  const find = (selector: string): HTMLElement => {
    const el = scroller.querySelector<HTMLElement>(selector);
    if (el === null) throw new Error(`no ${selector} in the plan`);
    return el;
  };

  const calls: string[] = [];
  const clock = handClock();
  const release = watchPlanTouch(
    scroller,
    {
      land: () => {
        calls.push("land");
        return moving;
      },
      tap: (y) => {
        calls.push(`tap ${y}`);
        return tapUsed;
      },
      hold: (y) => calls.push(`hold ${y}`),
      holdMove: (y) => calls.push(`move ${y}`),
      holdEnd: () => calls.push("end"),
    },
    clock.schedule,
  );

  /** Sends one touch event, and returns whether it kept the browser from acting on it. */
  const send = (type: string, target: Element, points: { x: number; y: number }[]): boolean => {
    const touches = points.map(({ x, y }) => ({ clientX: x, clientY: y }) as Touch);
    const event = new TouchEvent(type, {
      touches,
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    // A browser names the host as the target of an event in a shadow root. happy-dom doesn't.
    const root = target.getRootNode();
    if (root instanceof ShadowRoot) Object.defineProperty(event, "target", { value: root.host });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  const text = find("em");
  return {
    scroller,
    find,
    calls,
    wait: clock.wait,
    release,
    press: (target: Element = text) => send("touchstart", target, [AT]),
    secondFinger: () => send("touchstart", text, [AT, { x: 90, y: 300 }]),
    moveTo: (x: number, y: number) => send("touchmove", text, [{ x, y }]),
    lift: (target: Element = text) => send("touchend", target, []),
    cancel: () => send("touchcancel", text, []),
    hold: () => {
      clock.wait(HOLD_MS);
      clock.wait(0);
    },
  };
}

/** Keeps `el`'s inline style in a map, because happy-dom drops `-webkit-user-select`. Returns
 * whether its text can be selected now. */
function watchSelectable(el: HTMLElement): () => boolean {
  const style = new Map<string, string>();
  Object.defineProperty(el, "style", {
    value: {
      setProperty: (name: string, value: string) => style.set(name, value),
      removeProperty: (name: string) => style.delete(name),
    },
  });
  return () => style.get("-webkit-user-select") !== "none";
}

let plan: ReturnType<typeof arrange>;

beforeEach(() => {
  plan = arrange();
});

afterEach(() => {
  document.body.replaceChildren();
});

describe("a tap", () => {
  test("is told where the finger landed, and keeps the browser from clicking", () => {
    plan.press();
    plan.moveTo(AT.x + 6, AT.y + 8);
    expect(plan.lift()).toBe(true);
    plan.hold();
    expect(plan.calls).toEqual(["land", `tap ${AT.y}`]);
  });

  test("leaves the browser its click when nothing used it", () => {
    plan = arrange({ tapUsed: false });
    plan.press();
    expect(plan.lift()).toBe(false);
  });

  test("on a control is the control's own", () => {
    const link = plan.find("a");
    plan.press(link);
    expect(plan.lift(link)).toBe(false);
    expect(plan.calls).toEqual(["land"]);
  });

  test("on a button doesn't land on the plan at all", () => {
    const button = plan.find("button");
    plan.press(button);
    plan.hold();
    expect(plan.lift(button)).toBe(false);
    expect(plan.calls).toEqual([]);
  });

  test("on a moving plan does nothing, and keeps the browser from clicking", () => {
    plan = arrange({ moving: true });
    plan.press();
    plan.hold();
    expect(plan.lift()).toBe(true);
    expect(plan.calls).toEqual(["land"]);
  });
});

describe("a hold", () => {
  test("starts once the finger has rested for the hold's time", () => {
    plan.press();
    plan.wait(HOLD_MS - 1);
    plan.wait(0);
    expect(plan.calls).toEqual(["land"]);
    plan.wait(1);
    plan.wait(0);
    expect(plan.calls).toEqual(["land", `hold ${AT.y}`]);
  });

  test("drags without panning the plan, and its lift ends it without a tap", () => {
    plan.press();
    plan.hold();
    expect(plan.moveTo(AT.x, 320)).toBe(true);
    expect(plan.lift()).toBe(true);
    expect(plan.calls).toEqual(["land", `hold ${AT.y}`, "move 320", "end"]);
  });

  test("ends when the browser cancels the touch", () => {
    plan.press();
    plan.hold();
    plan.cancel();
    expect(plan.calls).toEqual(["land", `hold ${AT.y}`, "end"]);
  });

  test("starts on a link too", () => {
    plan.press(plan.find("a"));
    plan.hold();
    expect(plan.calls).toEqual(["land", `hold ${AT.y}`]);
  });

  test("never starts in a comment", () => {
    const comment = plan.find("span");
    plan.press(comment);
    plan.hold();
    expect(plan.lift(comment)).toBe(false);
    expect(plan.calls).toEqual(["land"]);
  });

  test("never starts once the listener is released", () => {
    plan.press();
    plan.release();
    plan.hold();
    expect(plan.calls).toEqual(["land"]);
  });
});

describe("a drift past the slop", () => {
  test("is a swipe, which the browser keeps", () => {
    plan.press();
    plan.wait(HOLD_MS - 1);
    expect(plan.moveTo(AT.x, AT.y + 11)).toBe(false);
    plan.hold();
    expect(plan.lift()).toBe(false);
    expect(plan.calls).toEqual(["land"]);
  });

  test("still wins when the page handles it just after the hold came due", () => {
    plan.press();
    plan.wait(HOLD_MS);
    plan.moveTo(AT.x, AT.y + 11);
    plan.wait(0);
    expect(plan.calls).toEqual(["land"]);
  });
});

describe("a second finger", () => {
  test("drops the press, so neither a hold nor a tap follows", () => {
    plan.press();
    plan.secondFinger();
    plan.hold();
    expect(plan.lift()).toBe(false);
    expect(plan.calls).toEqual(["land"]);
  });

  test("ends a hold", () => {
    plan.press();
    plan.hold();
    plan.secondFinger();
    expect(plan.calls).toEqual(["land", `hold ${AT.y}`, "end"]);
  });
});

describe("the text under the finger", () => {
  const endings: [string, () => void][] = [
    ["a tap", () => plan.lift()],
    [
      "a hold",
      () => {
        plan.hold();
        plan.lift();
      },
    ],
    ["a swipe", () => plan.moveTo(AT.x, AT.y + 11)],
    ["a second finger", () => plan.secondFinger()],
    ["a cancelled touch", () => plan.cancel()],
    ["the listener's release", () => plan.release()],
  ];

  test.each(endings)("can't be selected during the touch, and can again after %s", (_, end) => {
    const selectable = watchSelectable(plan.find("p"));
    plan.press();
    expect(selectable()).toBe(false);
    end();
    expect(selectable()).toBe(true);
  });

  test("can be selected again after a touch that caught a moving plan", () => {
    plan = arrange({ moving: true });
    const selectable = watchSelectable(plan.find("p"));
    plan.press();
    expect(selectable()).toBe(false);
    plan.lift();
    expect(selectable()).toBe(true);
  });

  test("is the row touched inside the source view's shadow root", () => {
    const host = document.createElement("div");
    plan.scroller.append(host);
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = "<div data-line='1'><span>code</span></div>";
    const row = root.querySelector<HTMLElement>("[data-line]");
    const code = root.querySelector("span");
    if (row === null || code === null) throw new Error("no row");

    const selectable = watchSelectable(row);
    plan.press(code);
    expect(selectable()).toBe(false);
    plan.lift(code);
    expect(selectable()).toBe(true);
  });
});
