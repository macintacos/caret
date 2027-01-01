// Where the plan's current line stands on an iPhone Duo's screen as the plan scrolls. A
// fixed height could never reach the first lines, so the reading position starts on the
// first line and comes down to its rest over the first stretch of scroll. Positions are in
// the scroller's content, lengths in px. Touches no DOM.

export interface ReadingPage {
  /** The first line's middle. */
  first: number;
  /** How far down the scroller the reading position rests; at least `first`. */
  rest: number;
}

/** The content height being read at `scroll`. */
export function readingLineAt(scroll: number, { first, rest }: ReadingPage): number {
  return scroll + Math.min(first + scroll, rest);
}

/** The scroll at which `y` is being read; `readingLineAt`'s inverse. */
export function scrollToRead(y: number, { first, rest }: ReadingPage): number {
  return Math.max(0, Math.min((y - first) / 2, rest - first), y - rest);
}

/** The content height that lets a scroller `height` tall read the line at `last`. */
export const pageExtent = (last: number, height: number, page: ReadingPage): number =>
  scrollToRead(last, page) + height;

const EDGE_PX = 64;
const EDGE_SPEED = 0.7;

/** How fast the plan scrolls, in px/ms, under a finger holding a selection's end at
 * `screenY` in a scroller `height` tall. */
export function edgeSpeed(screenY: number, height: number): number {
  const pace = (depth: number) => Math.max(0, Math.min(1, depth / EDGE_PX)) * EDGE_SPEED;
  return pace(screenY - (height - EDGE_PX)) - pace(EDGE_PX - screenY);
}
