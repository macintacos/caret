import "@ui/support/setup.ts";
import { afterEach, describe, expect, test } from "bun:test";

import {
  type Clock,
  type CurrentLineHost,
  createCurrentLine,
  type DrawnLine,
} from "$lib/currentLine.ts";
import { midOf, nearestSpan, type PlanLines, type Span } from "$lib/planLines.ts";
import { readingLineAt, scrollToRead } from "$lib/readingLine.ts";

const ROW = 22;
const VIEW = 500;
const COUNT = 200;
const PAGE = { first: ROW / 2, rest: VIEW * 0.4 };
const FRAME_MS = 16;

const spans: Span[] = Array.from({ length: COUNT }, (_, i) => ({
  top: i * ROW,
  bottom: (i + 1) * ROW,
}));
const lineAt = (y: number) => nearestSpan(spans, y) + 1;
const scrollFor = (line: number) => scrollToRead(midOf(spans[line - 1]!), PAGE);

/** The lines that lie at `boxes`, as a view hands them over. */
function planLines(boxes: Span[], scroller: HTMLElement): PlanLines {
  const numberOf = (line: Span) => nearestSpan(boxes, midOf(line)) + 1;
  const lines: PlanLines = {
    lineHeight: ROW,
    at: (y) => boxes[nearestSpan(boxes, y)] ?? null,
    pressed: (clientY) => lines.at(clientY + scroller.scrollTop),
    of: ({ line }) => boxes[line - 1] ?? null,
    startOf: (line) => ({ line: numberOf(line), column: 0 }),
    count: (a, b) => Math.abs(numberOf(a) - numberOf(b)) + 1,
  };
  return lines;
}

/** A clock the test moves, with a frame every `frameMs`. */
function handClock(frameMs: number) {
  let now = 1000;
  let due: { at: number; run: (now: number) => void }[] = [];
  const at = (when: number, run: (now: number) => void) => {
    const entry = { at: when, run };
    due.push(entry);
    return () => {
      due = due.filter((other) => other !== entry);
    };
  };
  const clock: Clock = {
    now: () => now,
    later: (run, ms) => at(now + ms, run),
    nextFrame: (run) => at((Math.floor(now / frameMs) + 1) * frameMs, run),
  };
  const pass = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = due.filter((entry) => entry.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      due = due.filter((entry) => entry !== next);
      now = next.at;
      next.run(now);
    }
    now = end;
  };
  return { clock, pass };
}

let unmount = () => {};
afterEach(() => unmount());

/** A plan of {@link COUNT} lines, each {@link ROW} tall, with the line mounted over it. */
function mountLine(frameMs = FRAME_MS) {
  const scroller = document.createElement("div");
  const content = document.createElement("div");
  scroller.append(content);
  document.body.append(scroller);
  Object.defineProperties(scroller, {
    clientHeight: { value: VIEW },
    scrollHeight: { value: COUNT * ROW + VIEW },
  });

  const lines = planLines(spans, scroller);
  const landed: number[] = [];
  const host: { -readonly [K in keyof CurrentLineHost]: CurrentLineHost[K] } = {
    scroller,
    content,
    measureLines: () => lines,
    point: null,
    commentFocused: false,
    composing: false,
    onLand(p) {
      host.point = p;
      landed.push(p.line);
    },
  };

  const { clock, pass } = handClock(frameMs);
  let drawn: DrawnLine | null = null;
  const draw = (next: DrawnLine) => {
    drawn = next;
  };
  const line = createCurrentLine(host, { draw, lay() {} }, clock);
  const release = line.listen();
  line.place();
  unmount = () => {
    release();
    scroller.remove();
  };

  const send = (type: string, clientY: number, down: boolean) => {
    const touch = { clientX: 50, clientY };
    const event = new Event(type, { bubbles: true, composed: true, cancelable: true });
    content.dispatchEvent(Object.assign(event, { touches: down ? [touch] : [] }));
  };
  const scroll = (top: number) => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll"));
  };
  return {
    host,
    line,
    landed,
    pass,
    scroll,
    scrollEnd: () => scroller.dispatchEvent(new Event("scrollend")),
    press: (clientY = 300) => send("touchstart", clientY, true),
    /** Far enough that the press is no longer a tap. */
    drag: () => send("touchmove", 200, true),
    lift: (clientY = 300) => send("touchend", clientY, false),
    /** Where `line`'s middle stands on screen. */
    screenY: (line: number) => midOf(spans[line - 1]!) - scroller.scrollTop,
    current: () => lineAt(readingLineAt(scroller.scrollTop, PAGE)),
    /** Where the band's middle stands in the plan. */
    bandY: () => readingLineAt(scroller.scrollTop, PAGE) + (drawn?.offset ?? Number.NaN),
  };
}

describe("a scroll", () => {
  test("lands the line once it ends, on the one at the reading position", () => {
    const { scroll, scrollEnd, landed } = mountLine();
    landed.length = 0;
    scroll(300);
    scroll(scrollFor(40));
    expect(landed).toEqual([]);
    scrollEnd();
    expect(landed).toEqual([40]);
  });

  test("lands the line half a second after the last one when its end came first", () => {
    const { scroll, scrollEnd, landed, pass } = mountLine();
    scrollEnd();
    landed.length = 0;
    scroll(scrollFor(40));
    pass(499);
    expect(landed).toEqual([]);
    pass(1);
    expect(landed).toEqual([40]);
  });

  test("waits for the finger to lift", () => {
    const { press, lift, scroll, scrollEnd, landed } = mountLine();
    landed.length = 0;
    press();
    scroll(scrollFor(40));
    scrollEnd();
    expect(landed).toEqual([]);
    lift();
    expect(landed).toEqual([40]);
  });
});

describe("a scroll while the line cursor is on a comment", () => {
  test("lands the line when a finger made it", () => {
    const { host, press, drag, lift, scroll, scrollEnd, landed } = mountLine();
    host.commentFocused = true;
    landed.length = 0;
    press();
    drag();
    scroll(300);
    lift();
    scroll(scrollFor(40));
    scrollEnd();
    expect(landed).toEqual([40]);
  });
});

test("a line with under a pixel left above a tall stack of comments gives way to the next", () => {
  const { host, line, scroll, scrollEnd, landed } = mountLine();
  const boxes = [
    { top: 0, bottom: 22 },
    { top: 422, bottom: 444 },
  ];
  host.measureLines = () => planLines(boxes, host.scroller);
  line.place();
  scroll(21.4);
  scrollEnd();
  expect(landed.at(-1)).toBe(2);
});
