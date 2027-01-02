import "@ui/support/setup.ts";
import { afterEach, describe, expect, test } from "bun:test";

import {
  type Clock,
  type CurrentLineHost,
  createCurrentLine,
  type DrawnLine,
} from "$lib/currentLine.ts";
import { FOLLOW_ANIM_MS, SCROLL_ANIM_MS, scrollTweenTop } from "$lib/diffview/scroll.ts";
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
  const selected: number[] = [];
  const commented: number[] = [];
  const host: { -readonly [K in keyof CurrentLineHost]: CurrentLineHost[K] } = {
    scroller,
    content,
    measureLines: () => lines,
    point: null,
    anchor: null,
    commentFocused: false,
    focusedCard: () => null,
    composing: false,
    covered: () => false,
    onLand(p) {
      host.point = p;
      landed.push(p.line);
    },
    onSelect: (p) => selected.push(p.line),
    onComment: () => commented.push(host.point?.line ?? 0),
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
    selected,
    commented,
    pass,
    scroll,
    scrollEnd: () => scroller.dispatchEvent(new Event("scrollend")),
    press: (clientY = 300) => send("touchstart", clientY, true),
    moveTo: (clientY: number) => send("touchmove", clientY, true),
    /** Far enough that the press is no longer a tap. */
    drag: () => send("touchmove", 200, true),
    lift: (clientY = 300) => send("touchend", clientY, false),
    /** Where `line`'s middle stands on screen. */
    screenY: (line: number) => midOf(spans[line - 1]!) - scroller.scrollTop,
    current: () => lineAt(readingLineAt(scroller.scrollTop, PAGE)),
    /** Where the band's middle stands in the plan. */
    bandY: () => readingLineAt(scroller.scrollTop, PAGE) + (drawn?.offset ?? Number.NaN),
    drawn: () => drawn,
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

describe("a selection", () => {
  const select = (from: number, to: number) => {
    const plan = mountLine();
    plan.host.anchor = { line: from, column: 0 };
    plan.scroll(scrollFor(to));
    plan.scrollEnd();
    plan.line.followAnchor();
    return plan;
  };

  test.each([
    ["above", 30, 40, { up: 10.5 * ROW, down: 0, count: 11 }],
    ["below", 40, 30, { up: 0, down: 10.5 * ROW, count: 11 }],
    ["on", 40, 40, { up: 0, down: 0, count: 1 }],
  ])("reaches from the line's middle to the far end of one %s it", (_, from, to, selection) => {
    expect(select(from, to).drawn()?.selection).toEqual(selection);
  });

  test("keeps its far end still while the plan moves under the line", () => {
    const { scroll, drawn } = select(30, 40);
    scroll(scrollFor(40) + 7);
    expect(drawn()?.selection?.up).toBe(10.5 * ROW + 7);
  });
});

describe("a scroll while the line cursor is on a comment", () => {
  test("lands no line when the page made it, whatever a finger did before", () => {
    const { host, line, press, drag, lift, pass, scroll, scrollEnd, landed } = mountLine();
    press();
    drag();
    scroll(300);
    lift();
    host.point = { line: 30, column: 0 };
    line.followPoint();
    pass(1000);
    press();
    lift();
    pass(1000);
    host.commentFocused = true;
    landed.length = 0;
    scroll(900);
    scrollEnd();
    expect(landed).toEqual([]);
  });

  test("rests the band on the line its key comments on, in a new layout too", () => {
    const { host, line, scroll, scrollEnd, landed, commented, bandY } = mountLine();
    host.commentFocused = true;
    landed.length = 0;
    scroll(scrollFor(40) + 9);
    scrollEnd();
    expect(bandY()).toBe(midOf(spans[39]!));
    line.place();
    expect(bandY()).toBe(midOf(spans[39]!));
    expect(landed).toEqual([]);
    line.comment();
    expect(commented).toEqual([40]);
  });

  test("lands no line when the comment was picked during a swipe's coast", () => {
    const { host, line, press, drag, lift, scroll, scrollEnd, landed, bandY } = mountLine();
    press();
    drag();
    scroll(300);
    lift();
    scroll(400);
    host.commentFocused = true;
    line.followPoint();
    landed.length = 0;
    scroll(scrollFor(40) + 9);
    scrollEnd();
    expect(landed).toEqual([]);
    expect(bandY()).toBe(midOf(spans[39]!));
  });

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

describe("a finger that stops a glide", () => {
  /** A glide from line 1 to line 40 that a finger stopped on its way. */
  const stopGlide = () => {
    const plan = mountLine();
    plan.pass(200);
    plan.host.point = { line: 40, column: 0 };
    plan.line.followPoint();
    plan.pass(60);
    plan.landed.length = 0;
    plan.press();
    return plan;
  };

  test("lands the line at the reading position when it lifts", () => {
    const { lift, landed, current, commented } = stopGlide();
    lift();
    expect(landed).toEqual([current()]);
    expect(current()).toBeLessThan(40);
    expect(commented).toEqual([]);
  });

  test("lands it there when the glide's last scroll is told late and has no end", () => {
    const { host, lift, pass, scroll, landed, current } = stopGlide();
    scroll(host.scroller.scrollTop);
    lift();
    pass(500);
    expect(landed).toEqual([current()]);
  });
});

describe("a coast", () => {
  /** Lifts a finger, then moves the plan `px` every 20 ms. */
  const coastBy = (px: number) => {
    const plan = mountLine();
    plan.scroll(400);
    plan.press();
    plan.lift();
    for (let step = 1; step <= 5; step++) {
      plan.pass(20);
      plan.scroll(400 + step * px);
    }
    return plan;
  };

  test("too slow to see is stopped for two frames", () => {
    const { host, pass } = coastBy(0.5);
    expect(host.scroller.style.overflow).toBe("hidden");
    pass(2 * FRAME_MS);
    expect(host.scroller.style.overflow).toBe("");
  });

  test("that can be seen goes on", () => {
    expect(coastBy(5).host.scroller.style.overflow).toBe("");
  });

  /** A flick whose coast, as Safari's does, writes over every scroll until the plan can't
   * scroll. */
  const flick = () => {
    const plan = mountLine();
    const { scroller } = plan.host;
    let top = 400;
    let coasting = true;
    /** Lets the coast, or what took over from it, run for `ms`. */
    const coast = (ms: number) => {
      for (let t = 0; t < ms; t += FRAME_MS) {
        plan.pass(FRAME_MS);
        if (scroller.style.overflow === "hidden") coasting = false;
        if (coasting) top += 20;
        else if (scroller.scrollTop === top) continue;
        else top = scroller.scrollTop;
        plan.scroll(top);
      }
    };
    plan.press();
    plan.drag();
    plan.scroll(top);
    plan.lift();
    coast(100);
    plan.landed.length = 0;
    return { ...plan, coast };
  };

  test("gives way to a jump, which goes to its line", () => {
    const { host, line, coast, current, landed } = flick();
    host.point = { line: 20, column: 0 };
    line.followPoint();
    coast(1000);
    expect(current()).toBe(20);
    expect(landed).toEqual([20]);
    expect(host.scroller.style.overflow).toBe("");
  });

  test("gives way to a jump after a scrollend that came too early", () => {
    const { host, line, coast, scrollEnd, current } = flick();
    scrollEnd();
    host.point = { line: 20, column: 0 };
    line.followPoint();
    coast(1000);
    expect(current()).toBe(20);
  });

  test("gives way to a jump back to the line it set out from", () => {
    const { host, line, coast, current, landed } = flick();
    line.jump();
    coast(1000);
    expect(current()).toBe(host.point!.line);
    expect(landed).toEqual([1]);
  });

  test("gives way to the page's own scroll to a comment", () => {
    const { host, line, coast, landed, bandY } = flick();
    host.commentFocused = true;
    line.followPoint();
    line.scrollStill(() => {
      host.scroller.scrollTop = scrollFor(20) + 9;
    });
    coast(1000);
    expect(host.scroller.scrollTop).toBe(scrollFor(20) + 9);
    expect(bandY()).toBe(midOf(spans[19]!));
    expect(landed).toEqual([]);
  });

  test("gives way to a comment picked, whose line comes to the reading position", () => {
    const { host, line, coast, landed, current, bandY } = flick();
    host.point = { line: 20, column: 0 };
    host.commentFocused = true;
    line.goToComment();
    coast(FRAME_MS);
    line.place();
    coast(1000);
    expect(current()).toBe(20);
    expect(bandY()).toBe(midOf(spans[19]!));
    expect(landed).toEqual([]);
  });

  for (const [second, move] of [
    [
      "jump",
      ({ host, line }: ReturnType<typeof flick>) => {
        host.point = { line: 20, column: 0 };
        line.jump();
      },
    ],
    ["new layout", ({ line }: ReturnType<typeof flick>) => line.place()],
  ] as const) {
    test(`still gives way to a glide when a ${second} comes before it has stopped`, () => {
      const plan = flick();
      const { host, line, coast, current, landed } = plan;
      host.point = { line: 30, column: 0 };
      line.jump();
      coast(FRAME_MS);
      move(plan);

      const goal = host.point.line;
      const from = host.scroller.scrollTop;
      coast(4 * FRAME_MS);
      expect(host.scroller.scrollTop).toBeLessThan(from);
      expect(host.scroller.scrollTop).toBeGreaterThan(scrollFor(goal));
      coast(1000);
      expect(current()).toBe(goal);
      expect(landed).toEqual([goal]);
    });
  }

  test("gives way to the newest of two scrolls to a comment", () => {
    const { host, line, coast } = flick();
    const scrollTo = (top: number) => () => {
      host.scroller.scrollTop = top;
    };
    line.scrollStill(scrollTo(100));
    coast(FRAME_MS);
    line.scrollStill(scrollTo(700));
    coast(1000);
    expect(host.scroller.scrollTop).toBe(700);
  });

  test("gives way to a scroll asked for after a jump, whatever is laid out meanwhile", () => {
    const { host, line, coast } = flick();
    host.point = { line: 20, column: 0 };
    line.jump();
    line.scrollStill(() => {
      host.scroller.scrollTop = 700;
    });
    coast(FRAME_MS);
    line.place();
    coast(1000);
    expect(host.scroller.scrollTop).toBe(700);
  });

  test("rests the band when the comment picked needs no scroll", () => {
    const { host, line, coast, scrollEnd, landed, current, bandY } = flick();
    host.commentFocused = true;
    line.followPoint();
    line.scrollStill(() => {});
    coast(FRAME_MS);
    scrollEnd();
    coast(1000);
    expect(bandY()).toBe(midOf(spans[current() - 1]!));
    expect(landed).toEqual([]);
  });

  test("keeps a jump from a finger that lands before it starts", () => {
    const { host, line, press, lift, coast, landed, current } = flick();
    host.point = { line: 20, column: 0 };
    line.followPoint();
    press();
    lift();
    coast(1000);
    expect(landed).toEqual([current()]);
    expect(current()).toBeGreaterThan(20);
    expect(host.scroller.style.overflow).toBe("");

    host.point = { line: 30, column: 0 };
    line.jump();
    coast(1000);
    expect(current()).toBe(30);
  });
});

describe("a picked comment whose card stands far below its line", () => {
  // Line 40 stands at 858px to 880px down the plan.
  for (const [where, card, scrollTop] of [
    [
      "stays whole in view, its line as near the reading position as that lets it",
      [1100, 1200],
      700,
    ],
    ["shows from its top when it is taller than the plan's height", [1100, 1900], 1100],
  ] as const) {
    test(where, () => {
      const { host, line, pass, landed, bandY } = mountLine();
      const [top, bottom] = card;
      const el = document.createElement("div");
      el.getBoundingClientRect = () =>
        new DOMRect(0, top - host.scroller.scrollTop, 100, bottom - top);
      host.focusedCard = () => el;
      host.point = { line: 40, column: 0 };
      host.commentFocused = true;
      landed.length = 0;
      line.goToComment();
      pass(1000);
      expect(host.scroller.scrollTop).toBe(scrollTop);
      line.place();
      expect(host.scroller.scrollTop).toBe(scrollTop);
      expect(bandY()).toBe(midOf(spans[39]!));
      expect(landed).toEqual([]);
    });
  }
});

test("a detail that opens in view leaves the plan where it is, and the line lands on the nearest line", () => {
  const { host, line, pass, scroll, scrollEnd, landed } = mountLine();
  // The detail starts after line 40, under comments 300px high.
  const shown = spans.slice(0, 40);
  const detail = spans.slice(40).map((s) => ({ top: s.top + 300, bottom: s.bottom + 300 }));
  host.measureLines = () => planLines(shown, host.scroller);
  line.measure();
  scroll(900);
  scrollEnd();
  expect(landed.at(-1)).toBe(40);

  line.keepScroll();
  host.measureLines = () => planLines([...shown, ...detail], host.scroller);
  line.place();
  line.followPoint();
  pass(1000);
  expect(host.scroller.scrollTop).toBe(900);
  expect(landed.at(-1)).toBe(41);
});

test("a line with under a pixel left above a tall stack of comments gives way to the next", () => {
  const { host, line, scroll, scrollEnd, landed } = mountLine();
  const boxes = [
    { top: 0, bottom: 22 },
    { top: 422, bottom: 444 },
  ];
  host.measureLines = () => planLines(boxes, host.scroller);
  line.measure();
  scroll(21.4);
  scrollEnd();
  expect(landed.at(-1)).toBe(2);
});

test("a scroll to a comment starts at once on a plan at rest", () => {
  const { line, host } = mountLine();
  line.scrollStill(() => {
    host.scroller.scrollTop = 300;
  });
  expect(host.scroller.scrollTop).toBe(300);
});

test("a scroll to a comment after a swipe is not taken for a slow coast", () => {
  const { line, host, press, drag, lift, pass, scroll } = mountLine();
  press();
  drag();
  lift();
  pass(1000);
  line.scrollStill(() => scroll(host.scroller.scrollTop + 3));
  expect(host.scroller.style.overflow).toBe("");
});

describe("a glide", () => {
  /** Every stop is 40 ms after the last, from a frame on. */
  const stopsTo = (line: number, duration: number) =>
    [40, 80, 120, 160, 200, 240].map((elapsed) =>
      scrollTweenTop({ from: 0, to: scrollFor(line), elapsed, duration }),
    );

  for (const [move, duration] of [
    ["jump", SCROLL_ANIM_MS],
    ["key's step", FOLLOW_ANIM_MS],
  ] as const) {
    test(`after a ${move} takes the plan's own curve and ${duration} ms`, () => {
      const { host, line, pass } = mountLine(40);
      host.point = { line: 40, column: 0 };
      if (move === "jump") line.followPoint();
      else line.follow();
      const tops = stopsTo(40, duration).map(() => {
        pass(40);
        return host.scroller.scrollTop;
      });
      for (const [i, top] of stopsTo(40, duration).entries()) expect(tops[i]).toBeCloseTo(top, 0);
    });
  }
});

test("a jump to a line that a fold hid until now goes there once it is measured", () => {
  const { host, line, pass, current, landed } = mountLine();
  const all = host.measureLines()!;
  host.measureLines = () => ({ ...all, of: (p) => (p.line > 40 ? null : all.of(p)) });
  line.place();
  landed.length = 0;
  host.point = { line: 60, column: 0 };
  line.followPoint();
  host.measureLines = () => all;
  line.measure();
  line.jump();
  pass(1000);
  expect(current()).toBe(60);
  expect(landed).toEqual([60]);
});

test("a held key moves the plan at an even pace", () => {
  const { host, line, pass } = mountLine();
  const tops: number[] = [];
  for (let ms = 0; ms < 1000; ms++) {
    if (ms % 33 === 0) {
      host.point = { line: 20 + ms / 33, column: 0 };
      line.follow();
    }
    pass(1);
    if (host.scroller.scrollTop !== tops.at(-1)) tops.push(host.scroller.scrollTop);
  }
  // The first moves only bring the plan up to speed.
  const moves = tops.map((top, i) => top - (tops[i - 1] ?? 0)).slice(20);
  expect(Math.max(...moves) / Math.min(...moves)).toBeLessThan(1.6);
});

describe("a tap", () => {
  test("within 100 ms of a move only stops the plan", () => {
    const { scroll, scrollEnd, press, lift, pass, commented, screenY } = mountLine();
    scroll(scrollFor(40));
    scrollEnd();
    for (const [wait, comments] of [
      [99, 0],
      [1, 1],
    ] as const) {
      pass(wait);
      press(screenY(40));
      lift(screenY(40));
      expect(commented).toHaveLength(comments);
    }
  });

  for (const [where, other] of [
    ["above", 39],
    ["below", 41],
  ] as const) {
    test(`on the line ${where} brings that line to the reading position`, () => {
      const { scroll, scrollEnd, press, lift, pass, commented, current, screenY } = mountLine();
      scroll(scrollFor(40));
      scrollEnd();
      pass(200);
      press(screenY(other));
      lift(screenY(other));
      pass(1000);
      expect(current()).toBe(other);
      expect(commented).toEqual([]);
    });
  }

  test("in the gap beside the current line comments on it", () => {
    const { press, lift, pass, commented, screenY } = mountLine();
    pass(200);
    press(screenY(1) - ROW);
    lift(screenY(1) - ROW);
    expect(commented).toEqual([1]);
  });

  // Lines with room between them: table rows, whose text is shorter than the row, and a comment's
  // card, which parts two lines.
  const TABLE = [0, 36, 72].map((top) => ({ top: top + 7, bottom: top + 29 }));
  const CARD = [0, 200].map((top) => ({ top, bottom: top + ROW }));
  for (const [where, boxes, from, clientY, landedOn, comments] of [
    ["just inside the table row below goes there", TABLE, 1, 39, 2, 0],
    ["just inside the table row above goes there", TABLE, 3, 69, 2, 0],
    ["at the foot of its own table row comments", TABLE, 2, 69, 2, 1],
    ["at the head of its own table row comments", TABLE, 2, 39, 2, 1],
    ["in the space above a card comments", CARD, 1, 40, 1, 1],
    ["far into the space above a card doesn't comment", CARD, 1, 60, 1, 0],
    ["in the space below a card comments", CARD, 2, 185, 2, 1],
    ["in the space below the last line comments", TABLE, 3, 120, 3, 1],
  ] as const) {
    test(where, () => {
      const { host, line, press, lift, pass, commented, landed } = mountLine();
      host.measureLines = () => planLines([...boxes], host.scroller);
      host.point = { line: from, column: 0 };
      line.place();
      pass(200);
      const y = clientY - host.scroller.scrollTop;
      press(y);
      lift(y);
      pass(1000);
      expect(landed.at(-1)).toBe(landedOn);
      expect(commented).toHaveLength(comments);
    });
  }

  test("on a line inside the selection moves its end there, and on its end comments", () => {
    const { host, line, press, lift, pass, commented, landed, screenY } = mountLine();
    host.anchor = { line: 1, column: 0 };
    line.followAnchor();
    for (const [target, comments] of [
      [12, 0],
      [6, 0],
      [6, 1],
    ] as const) {
      pass(200);
      press(screenY(target));
      lift(screenY(target));
      pass(1000);
      expect(landed.at(-1)).toBe(target);
      expect(commented).toHaveLength(comments);
    }
  });

  test("on a line further off brings that line to the reading position", () => {
    const { press, lift, pass, landed, commented, current, screenY } = mountLine();
    pass(200);
    press(screenY(12));
    lift(screenY(12));
    pass(1000);
    expect(landed.at(-1)).toBe(12);
    expect(current()).toBe(12);
    expect(commented).toEqual([]);
  });
});

describe("a hold", () => {
  /** A hold on line 5, just after it has started. */
  const holdLine5 = () => {
    const plan = mountLine();
    plan.pass(200);
    plan.press(plan.screenY(5));
    plan.pass(400);
    return plan;
  };

  test("selects from the line under the finger", () => {
    const { selected, landed } = holdLine5();
    expect(selected).toEqual([5]);
    expect(landed.at(-1)).toBe(5);
  });

  test("moves the selection's end with the finger, and brings it to the reading position", () => {
    const { moveTo, lift, pass, selected, landed, commented, current, screenY } = holdLine5();
    moveTo(screenY(8));
    expect(landed.at(-1)).toBe(8);
    lift();
    pass(1000);
    expect(current()).toBe(8);
    expect(selected).toEqual([5]);
    expect(commented).toEqual([]);
  });

  test("scrolls the plan on while the finger is near its foot, the end staying under it", () => {
    const { host, moveTo, pass, landed } = holdLine5();
    moveTo(VIEW - 10);
    pass(500);
    const { scrollTop } = host.scroller;
    expect(scrollTop).toBeGreaterThan(200);
    expect(landed.at(-1)).toBe(lineAt(scrollTop + VIEW - 10));
    moveTo(VIEW / 2);
    pass(500);
    expect(host.scroller.scrollTop).toBe(scrollTop);
  });
});
