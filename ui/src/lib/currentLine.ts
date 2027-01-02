// The plan's current line on an iPhone Duo, as the plan scrolls under it and fingers move it:
// when it settles on a line, when it glides to one, and what a tap or a hold does. What it
// moves every frame it hands to `draw`, and the line cursor hears only of a line at rest.
// ReadingLine.svelte draws it, readingLine.ts has its arithmetic.

import {
  FOLLOW_ANIM_MS,
  prefersReducedMotion,
  SCROLL_ANIM_MS,
  SCROLL_TAKEOVER_SLOP,
  scrollTweenTop,
} from "$lib/diffview/scroll.ts";
import { midOf, type PlanLines, type Span } from "$lib/planLines.ts";
import type { TextPoint } from "$lib/planSourceMap.ts";
import { type PlanTouch, watchPlanTouch } from "$lib/planTouch.ts";
import {
  edgeSpeed,
  pageExtent,
  type ReadingPage,
  readingLineAt,
  scrollToRead,
} from "$lib/readingLine.ts";
import { type Schedule, schedule } from "$lib/schedule.ts";

/** How far into the gap beside the line a tap still counts as on it. */
const NEAR_PX = 22;
/** How far down the plan the reading position rests. */
const READING_AT = 0.4;
/** Longer than Safari waits between the last scroll and its `scrollend`. */
const SCROLL_END_LATE_MS = 500;
/** The plan looks still once it has not moved for this long. */
const STILL_MS = 100;
/** A coast that covers less than this in `STILL_MS` looks still too. */
const CREEP_PX = 4;

/** What the line stands on and tells. Read live, so a component can hand over its props. */
export interface CurrentLineHost {
  readonly scroller: HTMLElement;
  /** What the view draws the plan into. */
  readonly content: HTMLElement;
  /** The view's lines as now laid out. */
  readonly measureLines: () => PlanLines | null;
  /** The line cursor, and a selection's other end. */
  readonly point: TextPoint | null;
  readonly anchor: TextPoint | null;
  /** The line cursor is on a comment, which a scroll that no finger made leaves. */
  readonly commentFocused: boolean;
  /** That comment's card; null while it isn't laid out. */
  readonly focusedCard: () => Element | null;
  /** A comment is being written, so the line waits for it. */
  readonly composing: boolean;
  /** Whether a tap belongs to something over the plan. */
  readonly covered: () => boolean;
  readonly onLand: (p: TextPoint) => void;
  readonly onSelect: (p: TextPoint) => void;
  /** Comments on the line, or on the selection. */
  readonly onComment: () => void;
}

/** The line as it is to be drawn. */
export interface DrawnLine {
  /** Where its middle lies in the plan. */
  y: number;
  /** How far its middle stands from the reading position. */
  offset: number;
  height: number;
  /** Under a held finger it keeps up with the selection. */
  held: boolean;
  /** How many lines are selected, and how far they reach up or down from its middle, 0 on the
   * side it ends. */
  selection: { up: number; down: number; count: number } | null;
}

/** A new layout's reading positions, the plan's height on screen, and how tall its content has
 * to be for the last line to come up to its reading position. */
export interface ReadingLayout {
  page: ReadingPage;
  height: number;
  extent: number;
}

export interface CurrentLineView {
  draw(line: DrawnLine): void;
  lay(layout: ReadingLayout): void;
}

/** The time it runs on. `later` and `nextFrame` return their cancel. */
export interface Clock {
  now(): number;
  later: Schedule;
  nextFrame(run: (now: number) => void): () => void;
}

const browserClock: Clock = {
  now: () => performance.now(),
  later: schedule,
  nextFrame(run) {
    const frame = requestAnimationFrame(run);
    return () => cancelAnimationFrame(frame);
  },
};

export interface CurrentLine {
  /** Follows the scroll and the fingers until the returned release. */
  listen(): () => void;
  /** Measures a new layout, and puts the line back at the reading position in it. */
  place(): void;
  /** Measures a new layout, for a move about to be made in it. */
  measure(): void;
  /** Places the line for a layout already made, then lets `scroll` move the plan, and the
   * line with it. */
  placeThen(scroll: () => void): void;
  /** Runs `scroll`, which moves the plan, once no coast can carry the plan past it. */
  scrollStill(scroll: () => void): void;
  /** Goes where a key, a search or the outline moved the line cursor, or back to the line
   * that a comment held until it closed. */
  followPoint(): void;
  /** `followPoint` for a key that steps, whose glide is the cursor follow's shorter one. */
  follow(): void;
  /** `followPoint` for a pick, which can be of the very line that a swipe has just left. */
  jump(): void;
  /** Goes to the line of the comment just picked, as far as keeps its card in view. The line
   * cursor stays on the comment. */
  goToComment(): void;
  /** Leaves the plan where it is through the layouts of a detail about to open, then settles
   * on the nearest line in view. */
  keepScroll(): void;
  /** Takes up a selection that started or ended. */
  followAnchor(): void;
  /** Comments on the line, or on the selection. */
  comment(): void;
  /** Where the line above a card at `cardTop` starts, both in the viewport. */
  lineTopAbove(cardTop: number): number;
}

/** What a glide ends on: the line, or the comment on it that the line cursor is on. */
type Goal = "line" | "comment";

export function createCurrentLine(
  host: CurrentLineHost,
  view: CurrentLineView,
  clock: Clock = browserClock,
): CurrentLine {
  // The layout, as last measured.
  let lines: PlanLines | null = null;
  let width = 0;
  let height = 0;
  let page: ReadingPage = { first: 0, rest: 1 };
  let anchorLine: Span | null = null;

  /** The line's middle, which lies between two lines while the plan moves. */
  let y = 0;
  /** The point the line last came to rest on, here or by the line cursor's own move. */
  let landed: TextPoint | null = null;
  /** Where a glide is bringing the line. */
  let aim: { point: TextPoint; goal: Goal } | null = null;
  /** Ends the animation under way; null with none. */
  let endMotion: (() => void) | null = null;
  /** When the animation under way last drew. */
  let drawnAt = 0;
  let touching = false;
  let holding = false;
  /** What made a scroll whose line has yet to be picked. */
  let unsettled: "finger" | "page" | null = null;
  let scrolling = false;
  /** Where this last scrolled the plan to. A scroll found there is its own, and
   * picks no line. */
  let written = Number.NaN;
  /** Stands in for a `scrollend` that came before the last scroll. */
  let cancelScrollEnd = () => {};
  /** Where the plan last moved to, and when. */
  let moved = { at: 0, top: 0 };
  /** Where a coast was when its speed was last taken, from the finger's lift on. */
  let coast: { at: number; top: number } | null = null;
  /** What runs once the coast being stopped has ended; null while none is. */
  let afterCoast: (() => void) | null = null;
  /** A comment held the line when `followPoint` last ran. */
  let waited = false;

  const samePoint = (a: TextPoint | null, b: TextPoint | null) =>
    a?.line === b?.line && a?.column === b?.column;
  const contentY = (clientY: number) =>
    clientY - host.scroller.getBoundingClientRect().top + host.scroller.scrollTop;

  function measure(): void {
    lines = host.measureLines();
    if (lines === null) return;
    const top = lines.at(Number.NEGATIVE_INFINITY);
    const foot = lines.at(Number.POSITIVE_INFINITY);
    width = host.content.offsetWidth;
    height = host.scroller.clientHeight;
    const first = top ? midOf(top) : 0;
    page = { first, rest: Math.max(first + 1, Math.round(height * READING_AT)) };
    view.lay({ page, height, extent: pageExtent(foot ? midOf(foot) : 0, height, page) });
    anchorLine = host.anchor && lines.of(host.anchor);
  }

  /** Draws the line where it is. At rest it takes its line's height, else a plain line's. */
  function draw(line: Span | null = null): void {
    if (lines === null) return;
    const tall = line ? line.bottom - line.top : lines.lineHeight;
    view.draw({
      y,
      offset: y - readingLineAt(host.scroller.scrollTop, page),
      height: tall,
      held: holding,
      selection: selectionTo(tall),
    });
  }

  /** The selection that ends on the line, `tall` px high. */
  function selectionTo(tall: number): DrawnLine["selection"] {
    const end = anchorLine && lines?.at(y);
    if (!lines || !anchorLine || !end) return null;
    return {
      up: anchorLine.top < y - tall / 2 ? y - anchorLine.top : 0,
      down: anchorLine.bottom > y + tall / 2 ? anchorLine.bottom - y : 0,
      count: lines.count(anchorLine, end),
    };
  }

  function scrollTo(top: number): void {
    host.scroller.scrollTop = top;
    written = host.scroller.scrollTop;
  }

  function stopMotion(): void {
    endMotion?.();
    endMotion = null;
    afterCoast = null;
    aim = null;
  }

  /** Calls `step` every frame, with the ms since `start` and since the last frame, until it
   * returns false or something else scrolls the plan. */
  function animate(step: (elapsed: number, dt: number) => boolean, start = clock.now()): void {
    drawnAt = start;
    written = host.scroller.scrollTop;
    const frame = (now: number) => {
      if (Math.abs(host.scroller.scrollTop - written) > SCROLL_TAKEOVER_SLOP) {
        stopMotion();
        onScroll();
        return;
      }
      endMotion = clock.nextFrame(frame);
      const more = step(Math.max(0, now - start), Math.max(0, now - drawnAt));
      drawnAt = now;
      if (!more) stopMotion();
    };
    endMotion = clock.nextFrame(frame);
  }

  /** Draws the line at rest on `line`. */
  function rest(line: Span): void {
    y = midOf(line);
    draw(line);
  }

  /** The line comes to rest on `line`, and the line cursor with it. */
  function land(line: Span): void {
    unsettled = null;
    rest(line);
    const p = lines?.startOf(line) ?? null;
    if (!p) return;
    landed = p;
    host.onLand(p);
  }

  /** The scroll that reads `line`, or the nearest one with the focused comment's card in
   * view. A card taller than the view shows from its top. */
  function scrollFor(line: Span, goal: Goal): number {
    const read = scrollToRead(midOf(line), page);
    const card = goal === "comment" ? host.focusedCard()?.getBoundingClientRect() : undefined;
    if (!card) return read;
    return Math.min(contentY(card.top), Math.max(read, contentY(card.bottom) - height));
  }

  function aimAt(line: Span, goal: Goal): void {
    const point = lines?.startOf(line);
    aim = point ? { point, goal } : null;
  }

  /** Brings `line` to the reading position, the plan moving under the band. */
  function goTo(line: Span, duration = SCROLL_ANIM_MS, goal: Goal = "line"): void {
    if (coasting()) {
      unsettled = null;
      stopCoast(() => goTo(line, duration, goal));
      aimAt(line, goal);
      return;
    }

    // A held key redirects a glide between two frames. Time counted from then would leave out
    // what had passed of the frame, and the plan would move in pulses.
    const start = endMotion === null ? clock.now() : drawnAt;
    stopMotion();
    unsettled = null;
    const to = scrollFor(line, goal);
    const from = host.scroller.scrollTop;
    const finish = () => {
      scrollTo(to);
      if (goal === "comment") rest(line);
      else land(line);
    };
    if (Math.abs(to - from) < 1 || prefersReducedMotion()) {
      finish();
      return;
    }

    aimAt(line, goal);
    animate((elapsed) => {
      if (elapsed >= duration) {
        finish();
        return false;
      }
      scrollTo(scrollTweenTop({ from, to, elapsed, duration }));
      y = readingLineAt(host.scroller.scrollTop, page);
      draw();
      return true;
    }, start);
  }

  /** The line nearest the reading position, or the first one in view below it when a tall
   * stack of comments puts that one off the top, or leaves under half a line of it. */
  function nearestInView(): Span | null {
    const top = host.scroller.scrollTop;
    for (let at = y; lines && at < top + height; at += lines.lineHeight) {
      const line = lines.at(at);
      if (line && line.bottom - top >= lines.lineHeight / 2 && line.top < top + height) return line;
    }
    return lines?.at(y) ?? null;
  }

  /** Rests on the line nearest the reading position. The line cursor stays on a comment that
   * the page scrolled to. */
  function settle(): void {
    if (
      unsettled === null ||
      scrolling ||
      touching ||
      holding ||
      host.composing ||
      endMotion !== null
    )
      return;
    const line = nearestInView();
    if (!line) return;
    if (host.commentFocused && unsettled === "page") rest(line);
    else land(line);
  }

  const justMoved = () => clock.now() - moved.at < STILL_MS;
  // `scrolling` alone isn't enough, as Safari's `scrollend` can come too early.
  const coasting = () =>
    afterCoast !== null || (coast !== null && endMotion === null && (scrolling || justMoved()));

  /** Keeps the plan from scrolling for two frames, which ends a coast. Writing scrollTop
   * doesn't stop Safari's. The second frame is the first to follow a paint. */
  function holdStill(): void {
    coast = null;
    const { style } = host.scroller;
    style.overflow = "hidden";
    clock.nextFrame(() =>
      clock.nextFrame(() => {
        style.overflow = "";
      }),
    );
  }

  /** Ends a coast, then runs `then`, unless a finger lands or a newer move asks first. */
  function stopCoast(then: () => void): void {
    if (afterCoast === null) {
      stopMotion();
      holdStill();
      endMotion = clock.nextFrame(() => {
        endMotion = clock.nextFrame(() => {
          const run = afterCoast;
          stopMotion();
          run?.();
        });
      });
    }
    afterCoast = then;
    aim = null;
  }

  function scrollStill(scroll: () => void): void {
    if (!coasting()) {
      coast = null;
      scroll();
      return;
    }
    stopCoast(() => {
      scroll();
      onScroll();
    });
  }

  /** Ends a coast that has become too slow to see. Safari's creeps on for most of a second,
   * and every tap until its end only stops it. */
  function endCreep(): void {
    if (coast === null || moved.at - coast.at < STILL_MS) return;
    const { scroller } = host;
    const { top } = moved;
    const creeping = Math.abs(top - coast.top) < CREEP_PX;
    coast = { ...moved };
    const bouncing = top < 0 || top > scroller.scrollHeight - scroller.clientHeight;
    if (!creeping || bouncing) return;

    holdStill();
    onScrollEnd();
  }

  function onScrollEnd(): void {
    cancelScrollEnd();
    scrolling = false;
    settle();
  }

  function awaitScrollEnd(): void {
    cancelScrollEnd();
    cancelScrollEnd = clock.later(onScrollEnd, SCROLL_END_LATE_MS);
  }

  function onScroll(): void {
    const top = host.scroller.scrollTop;
    if (top !== moved.top) moved = { at: clock.now(), top };
    scrolling = true;
    awaitScrollEnd();
    if (endMotion !== null || holding || host.composing) return;
    if (Math.abs(top - written) <= SCROLL_TAKEOVER_SLOP) return;
    written = Number.NaN;
    // A fold's own scroll, which the new layout puts right.
    if (host.content.offsetWidth !== width || host.scroller.clientHeight !== height) return;
    y = readingLineAt(top, page);
    if (touching || unsettled === null) unsettled = touching ? "finger" : "page";
    draw();
    endCreep();
  }

  /** The selection's end goes to the line under the finger, and the plan scrolls on while
   * the finger is near an edge. */
  function holdAt(clientY: number): void {
    const follow = () => {
      const line = lines?.at(contentY(clientY));
      if (line && midOf(line) !== y) land(line);
    };
    stopMotion();
    follow();
    const pace = edgeSpeed(clientY - host.scroller.getBoundingClientRect().top, height);
    if (pace === 0) return;
    let scroll = host.scroller.scrollTop;
    const end = host.scroller.scrollHeight - height;
    animate((_, dt) => {
      scroll = Math.max(0, Math.min(end, scroll + pace * dt));
      scrollTo(scroll);
      follow();
      draw(lines?.at(y));
      return scroll > 0 && scroll < end;
    });
  }

  /** Whether a press at content height `at`, nearest `pressedLine`, is on the current line or
   * in the gap beside it. */
  function onCurrent(at: number, pressedLine: Span): boolean {
    const current = lines?.at(y);
    if (!current || midOf(pressedLine) !== midOf(current)) return false;
    return at >= current.top - NEAR_PX && at <= current.bottom + NEAR_PX;
  }

  function comment(): void {
    const line = (aim && lines?.of(aim.point)) ?? lines?.at(y);
    stopMotion();
    if (line) land(line);
    host.onComment();
  }

  function listen(): () => void {
    const { scroller } = host;
    const gestures: PlanTouch = {
      land() {
        const moving = endMotion !== null || justMoved();
        // The glide's own line is not the one it stops on.
        if (endMotion !== null) unsettled = "finger";
        stopMotion();
        const line = !moving && unsettled !== null ? nearestInView() : null;
        if (line) land(line);
        return moving;
      },
      tap(clientY) {
        if (host.covered() || host.composing) return false;
        const line = lines?.pressed(clientY);
        if (!line) return false;
        if (onCurrent(contentY(clientY), line)) {
          comment();
          return true;
        }
        goTo(line);
        return false;
      },
      hold(clientY) {
        const line = host.covered() || host.composing ? null : lines?.pressed(clientY);
        const p = line && lines?.startOf(line);
        if (!line || !p) return;
        holding = true;
        land(line);
        host.onSelect(p);
      },
      holdMove(clientY) {
        if (holding) holdAt(clientY);
      },
      holdEnd() {
        if (!holding) return;
        holding = false;
        const line = lines?.at(y);
        if (line) goTo(line);
      },
    };
    const release = watchPlanTouch(scroller, gestures, clock.later);

    const onTouch = (event: TouchEvent) => {
      touching = event.touches.length > 0;
      coast = touching ? null : { at: clock.now(), top: scroller.scrollTop };
      settle();
    };
    // An attribute, because asking :has() in duo.css would restyle the plan on every change.
    scroller.dataset.reading = "";
    const passive = { passive: true } as const;
    const touches = ["touchstart", "touchend", "touchcancel"] as const;
    scroller.addEventListener("scroll", onScroll, passive);
    scroller.addEventListener("scrollend", onScrollEnd, passive);
    for (const type of touches)
      window.addEventListener(type, onTouch, { ...passive, capture: true });
    return () => {
      release();
      stopMotion();
      cancelScrollEnd();
      delete scroller.dataset.reading;
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("scrollend", onScrollEnd);
      for (const type of touches) window.removeEventListener(type, onTouch, { capture: true });
    };
  }

  function place(): void {
    const gliding = aim;
    const resized = host.content.offsetWidth !== width || host.scroller.clientHeight !== height;
    measure();
    if (holding || host.composing || lines === null) return;
    // A swipe under way picks its own line, unless the fold has moved the plan under it.
    if (unsettled !== null && !resized) {
      y = readingLineAt(host.scroller.scrollTop, page);
      const line = scrolling || touching ? null : nearestInView();
      if (line) rest(line);
      else draw();
      return;
    }
    const at = gliding?.point ?? host.point;
    const line = at ? lines.of(at) : lines.at(readingLineAt(host.scroller.scrollTop, page));
    if (!line) return;
    if (gliding) {
      goTo(line, SCROLL_ANIM_MS, gliding.goal);
      return;
    }
    unsettled = null;
    scrollTo(scrollFor(line, host.commentFocused ? "comment" : "line"));
    if (at === null) {
      land(line);
      return;
    }
    landed = at;
    rest(line);
  }

  function placeThen(scroll: () => void): void {
    place();
    const from = host.scroller.scrollTop;
    scroll();
    if (host.scroller.scrollTop === from) return;
    y = readingLineAt(host.scroller.scrollTop, page);
    const line = lines?.at(y);
    if (line) land(line);
  }

  function followPoint(duration = SCROLL_ANIM_MS): void {
    const { point, composing } = host;
    const closed = waited && !composing;
    waited = composing;
    // What a swipe left to settle would take the cursor off a comment picked since.
    if (host.commentFocused && unsettled !== null) unsettled = "page";
    if (composing || host.commentFocused || holding || lines === null) return;
    if (point === null) place();
    else if (closed || !samePoint(point, landed)) {
      const line = lines.of(point);
      if (!line) return;
      landed = point;
      goTo(line, duration);
    }
  }

  const follow = () => followPoint(FOLLOW_ANIM_MS);

  function jump(): void {
    if (unsettled !== null) landed = null;
    followPoint();
  }

  function goToComment(): void {
    // So that a layout still to come places the line, should this one not have it.
    unsettled = null;
    const line = host.point && lines?.of(host.point);
    if (line) goTo(line, SCROLL_ANIM_MS, "comment");
  }

  function keepScroll(): void {
    stopMotion();
    unsettled = "page";
    landed = host.point;
    waited = host.composing;
    awaitScrollEnd();
  }

  function followAnchor(): void {
    anchorLine = host.anchor && (lines?.of(host.anchor) ?? null);
    draw(lines?.at(y));
  }

  function lineTopAbove(cardTop: number): number {
    const line = lines?.at(contentY(cardTop) - 1);
    return line ? line.top - contentY(0) : cardTop;
  }

  return {
    listen,
    place,
    measure,
    placeThen,
    scrollStill,
    followPoint,
    follow,
    jump,
    goToComment,
    keepScroll,
    followAnchor,
    comment,
    lineTopAbove,
  };
}
