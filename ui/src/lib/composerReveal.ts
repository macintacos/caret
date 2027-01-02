// Keeps a comment being written clear of a phone's keyboard. Safari pans the window to the
// field once, as the keyboard comes up: it leaves out the line above, and does nothing when
// the phone then turns or the field grows.
import { TIGHT_WIDTH_PX } from "./layout.ts";
import type { Span } from "./planLines.ts";

/** On a closed Duo, Safari's address pill floats over the page while its keyboard is up, and
 * takes every tap across the screen from this far above the end of the visual viewport. */
const PILL_REACH_PX = 20;
/** Safari's own pan after the phone turns is over by now. */
const PANNED_MS = 500;

/** Reads how much height the keyboard and its bar leave, or null while Safari gives none: an
 * unfold with the keyboard up has it report one below zero. An open Duo can first report the
 * height above the bar and then the height above the keys, so there the least one holds,
 * counted once a turn is over: Safari reports passing heights during it. */
function roomReader(): () => number | null {
  let least = Number.POSITIVE_INFINITY;
  let width = innerWidth;
  let turnedAt = Number.NEGATIVE_INFINITY;
  return () => {
    const height = visualViewport?.height ?? innerHeight;
    const now = performance.now();
    if (innerWidth !== width) turnedAt = now;
    width = innerWidth;
    if (height <= 0) return null;
    if (width < TIGHT_WIDTH_PX) return height - PILL_REACH_PX;

    const passing = now - turnedAt < PANNED_MS || height >= innerHeight;
    least = passing ? height : Math.min(least, height);
    return least;
  };
}

/** How far to scroll so that the first of `regions` that fits `view` is inside it, or the
 * foot of the last one when none does, or its top when `view` has no height. */
export function revealBy(regions: readonly Span[], view: Span): number {
  const room = view.bottom - view.top;
  const fits = regions.find((region) => region.bottom - region.top <= room);
  const region = fits ?? regions.at(-1);
  if (region === undefined) return 0;
  if (!fits && room > 0) return region.bottom - view.bottom;
  if (!fits || region.top < view.top) return region.top - view.top;
  return Math.max(0, region.bottom - view.bottom);
}

/** Holds `card` and the line it comments on in view until the returned release, or at least
 * the card's field and keys where the screen is too short. `lineTop` is where that line
 * starts on screen. */
export function keepComposerInView(
  scroller: HTMLElement,
  card: HTMLElement,
  lineTop: () => number,
): () => void {
  const room = roomReader();
  let frame = 0;
  let pannedTimer: ReturnType<typeof setTimeout> | undefined;
  const reveal = () => {
    if (!card.isConnected) return;
    const field = (card.querySelector(".cm-editor") ?? card).getBoundingClientRect();
    const box = card.getBoundingClientRect();
    const keys = [...card.querySelectorAll("button")].map((el) => el.getBoundingClientRect());
    const bottomKey = Math.max(field.bottom, ...keys.map((key) => key.bottom));
    const whole = { top: Math.min(box.top, lineTop()), bottom: box.bottom };
    const regions = [
      whole,
      { top: box.top, bottom: bottomKey },
      { top: field.top, bottom: bottomKey },
    ];

    // The plan's own toolbar can leave the screen, which gives the card its room.
    const pane = scroller.getBoundingClientRect();
    const offset = (visualViewport?.pageTop ?? scrollY) - scrollY;
    const top = Math.max(0, pane.top);
    const height = room();
    // With no height to go by, the field goes to the top.
    const bottom = height === null ? top : Math.min(offset + height, innerHeight, pane.bottom);
    const needed = whole.bottom - whole.top - (bottom - top);
    if (needed > 0 && pane.top > 0) {
      const from = scrollY;
      scrollBy(0, Math.min(needed, pane.top));
      if (scrollY !== from) {
        frame = requestAnimationFrame(reveal);
        return;
      }
    }

    const by = revealBy(regions, { top, bottom });
    if (by === 0) return;
    const from = scroller.scrollTop;
    scroller.scrollTop += by;
    // At the plan's top, Safari may have panned the window further than it had to.
    const shortfall = by - (scroller.scrollTop - from);
    if (Math.abs(shortfall) >= 1) scrollBy(0, shortfall);
  };
  const revealSoon = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(reveal);
  };
  const onResize = () => {
    room();
    revealSoon();
    clearTimeout(pannedTimer);
    pannedTimer = setTimeout(revealSoon, PANNED_MS);
  };

  const sizes = new ResizeObserver(revealSoon);
  sizes.observe(card);
  visualViewport?.addEventListener("resize", onResize);
  return () => {
    cancelAnimationFrame(frame);
    clearTimeout(pannedTimer);
    sizes.disconnect();
    visualViewport?.removeEventListener("resize", onResize);
  };
}
