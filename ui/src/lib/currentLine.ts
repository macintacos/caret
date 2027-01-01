// The plan's current line on an iPhone Duo, as the plan scrolls under it: when it settles on
// a line. What it moves every frame it hands to `draw`, and the line cursor hears only of a
// line at rest.
// ReadingLine.svelte draws it, readingLine.ts has its arithmetic.

import { SCROLL_TAKEOVER_SLOP } from "$lib/diffview/scroll.ts";
import { midOf, type PlanLines, type Span } from "$lib/planLines.ts";
import type { TextPoint } from "$lib/planSourceMap.ts";
import { pageExtent, type ReadingPage, readingLineAt, scrollToRead } from "$lib/readingLine.ts";
import { type Schedule, schedule } from "$lib/schedule.ts";

/** How far down the plan the reading position rests. */
const READING_AT = 0.4;
/** Longer than Safari waits between the last scroll and its `scrollend`. */
const SCROLL_END_LATE_MS = 500;

/** What the line stands on and tells. Read live, so a component can hand over its props. */
export interface CurrentLineHost {
  readonly scroller: HTMLElement;
  /** What the view draws the plan into. */
  readonly content: HTMLElement;
  /** The view's lines as now laid out. */
  readonly measureLines: () => PlanLines | null;
  /** The line cursor. */
  readonly point: TextPoint | null;
  /** The line cursor is on a comment, which a scroll that no finger made leaves. */
  readonly commentFocused: boolean;
  /** A comment is being written, so the line waits for it. */
  readonly composing: boolean;
  readonly onLand: (p: TextPoint) => void;
}

/** The line as it is to be drawn. */
export interface DrawnLine {
  /** How far its middle stands from the reading position. */
  offset: number;
  height: number;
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
}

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

  /** The line's middle, which lies between two lines while the plan moves. */
  let y = 0;
  let touching = false;
  /** What made a scroll whose line has yet to be picked. */
  let unsettled: "finger" | "page" | null = null;
  let scrolling = false;
  /** Where this last scrolled the plan to. A scroll found there is its own, and
   * picks no line. */
  let written = Number.NaN;
  /** Stands in for a `scrollend` that came before the last scroll. */
  let cancelScrollEnd = () => {};

  function measure(): void {
    lines = host.measureLines();
    const top = lines?.at(Number.NEGATIVE_INFINITY);
    const foot = lines?.at(Number.POSITIVE_INFINITY);
    width = host.content.offsetWidth;
    height = host.scroller.clientHeight;
    const first = top ? midOf(top) : 0;
    page = { first, rest: Math.max(first + 1, Math.round(height * READING_AT)) };
    view.lay({ page, height, extent: pageExtent(foot ? midOf(foot) : 0, height, page) });
  }

  /** Draws the line where it is. At rest it takes its line's height, else a plain line's. */
  function draw(line: Span | null = null): void {
    if (lines === null) return;
    const tall = line ? line.bottom - line.top : lines.lineHeight;
    view.draw({
      offset: y - readingLineAt(host.scroller.scrollTop, page),
      height: tall,
    });
  }

  function scrollTo(top: number): void {
    host.scroller.scrollTop = top;
    written = host.scroller.scrollTop;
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
    const p = lines?.startOf(line);
    if (p) host.onLand(p);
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
    if (unsettled === null || scrolling || touching || host.composing) return;
    const line = nearestInView();
    if (!line) return;
    if (host.commentFocused && unsettled === "page") rest(line);
    else land(line);
  }

  function onScrollEnd(): void {
    cancelScrollEnd();
    scrolling = false;
    settle();
  }

  function onScroll(): void {
    const top = host.scroller.scrollTop;
    scrolling = true;
    cancelScrollEnd();
    cancelScrollEnd = clock.later(onScrollEnd, SCROLL_END_LATE_MS);
    if (host.composing) return;
    if (Math.abs(top - written) <= SCROLL_TAKEOVER_SLOP) return;
    written = Number.NaN;
    // A fold's own scroll, which the new layout puts right.
    if (host.content.offsetWidth !== width || host.scroller.clientHeight !== height) return;
    y = readingLineAt(top, page);
    if (touching || unsettled === null) unsettled = touching ? "finger" : "page";
    draw();
  }

  function listen(): () => void {
    const { scroller } = host;
    const onTouch = (event: TouchEvent) => {
      touching = event.touches.length > 0;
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
      cancelScrollEnd();
      delete scroller.dataset.reading;
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("scrollend", onScrollEnd);
      for (const type of touches) window.removeEventListener(type, onTouch, { capture: true });
    };
  }

  function place(): void {
    const resized = host.content.offsetWidth !== width || host.scroller.clientHeight !== height;
    measure();
    if (host.composing || lines === null) return;
    // A swipe under way picks its own line, unless the fold has moved the plan under it.
    if (unsettled !== null && !resized) {
      y = readingLineAt(host.scroller.scrollTop, page);
      const line = scrolling || touching ? null : nearestInView();
      if (line) rest(line);
      else draw();
      return;
    }
    const at = host.point;
    const line = at ? lines.of(at) : lines.at(readingLineAt(host.scroller.scrollTop, page));
    if (!line) return;
    unsettled = null;
    scrollTo(scrollToRead(midOf(line), page));
    if (at === null) land(line);
    else rest(line);
  }

  return {
    listen,
    place,
  };
}
