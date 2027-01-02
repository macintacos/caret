// Finds the reader's place on a plan surface and holds it: block by block across a
// source/preview flip, and line by line through a change in the preview's width. Block
// places are found by binary search over the preview's block spans, so a long plan is
// never measured block by block.
import { indexAtReadingZone, parkAt, SCROLL_TAKEOVER_SLOP } from "$lib/diffview/scroll.ts";
import { shownCount } from "$lib/foldStart.ts";
import type { SourceSpan } from "$lib/planMarkdown.ts";
import type { TextPoint } from "$lib/planSourceMap.ts";

/** The index of the block holding 1-based `line`: a line in a gap takes the next
 * block, a line past the end the last, and no blocks gives null. */
export function blockIndexForLine(blocks: readonly SourceSpan[], line: number): number | null {
  if (blocks.length === 0) return null;
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((blocks[mid] as SourceSpan).end >= line) hi = mid;
    else lo = mid + 1;
  }
  return Math.min(lo, blocks.length - 1);
}

/** The first source line of the preview block at the reading zone, the last shown
 * block's when every block sits above it, or null with no blocks. `preview`'s
 * children are the blocks, `blocks[i]` the i-th child's span. */
export function previewTopLine(
  scrollerTop: number,
  preview: Element,
  blocks: readonly SourceSpan[],
): number | null {
  if (blocks.length === 0) return null;
  const shown = shownCount(preview);
  const i = indexAtReadingZone(
    shown,
    (k) => (preview.children[k] as Element).getBoundingClientRect().bottom,
    scrollerTop,
  );
  return (blocks[i ?? shown - 1] as SourceSpan).start;
}

export interface PlaceHold {
  /** The plan's scroll container. */
  scroller: HTMLElement;
  /** What the new surface renders into; each of its resizes re-parks. */
  content: Element;
  /** The element to keep at the reading zone, re-resolved on every park (source rows repaint). */
  target: () => Element | null;
}

/** Watches `el`'s size, calling `onResize` on each change; returns the disconnect. */
export type ObserveResize = (el: Element, onResize: () => void) => () => void;

const observeResize: ObserveResize = (el, onResize) => {
  const observer = new ResizeObserver(onResize);
  observer.observe(el);
  return () => observer.disconnect();
};

// `scroll` is deliberately absent: native scroll anchoring moves scrollTop too.
const READER_INPUTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
const LISTEN = { capture: true, passive: true } as const;

/** Park `target` now and again on every `content` resize, until the reader takes
 * over or the surface goes away. While held it listens for reader input on the
 * scroller's document, in the capture phase. Returns the release; calling it
 * twice is harmless. */
export function holdPlace(hold: PlaceHold, observe: ObserveResize = observeResize): () => void {
  const doc = hold.scroller.ownerDocument;
  let released = false;
  let disconnect = (): void => {};
  const release = (): void => {
    if (released) return;
    released = true;
    disconnect();
    for (const type of READER_INPUTS) doc.removeEventListener(type, release, LISTEN);
  };
  const park = (): void => {
    if (released) return;
    const target = hold.content.isConnected ? hold.target() : null;
    if (target == null) release();
    else parkAt(hold.scroller, target);
  };
  const stopObserving = observe(hold.content, park);
  if (released) {
    stopObserving();
    return release;
  }
  disconnect = stopObserving;
  for (const type of READER_INPUTS) doc.addEventListener(type, release, LISTEN);
  park();
  return release;
}

/** The reader's place in the preview: a source point and how far its visual line's top
 * sits below the scroller's top. */
export interface ReadingPlace {
  point: TextPoint;
  offset: number;
}

export interface RewrapHold {
  /** The plan's scroll container. */
  scroller: HTMLElement;
  /** The preview root: a change in its width rewraps the text. */
  content: Element;
  /** The reader's place at the current layout, or null with no text. */
  take: () => ReadingPlace | null;
  /** The client-space top of `point`'s visual line at the current layout, or null. */
  lineTop: (point: TextPoint) => number | null;
}

/** setTimeout-shaped: runs `fn` after `ms` and returns its cancel. */
type Schedule = (fn: () => void, ms: number) => () => void;

const schedule: Schedule = (fn, ms) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

/** How long (ms) scrolling must stop before the rewrap hold re-takes the place. */
const SCROLL_SETTLE_MS = 100;

/** Holds the reader's place through each change in `content`'s width: such a resize
 * re-parks the place taken before it, and later resizes re-park too, until any scroll
 * other than the park's own drops the place. It is re-taken once scrolling settles; a
 * resize before then parks nothing. It never releases itself; returns the disconnect. */
export function holdThroughRewrap(
  hold: RewrapHold,
  observe: ObserveResize = observeResize,
  later: Schedule = schedule,
): () => void {
  const { scroller, content } = hold;
  let place = hold.take();
  let width = content.getBoundingClientRect().width;
  let parkedTop: number | null = null;
  // Runs in the ResizeObserver callback, after layout and before paint, so the rewrap
  // and its re-park paint in the same frame.
  const park = (): void => {
    const newWidth = content.getBoundingClientRect().width;
    if (newWidth === width && parkedTop === null) return;
    width = newWidth;
    const top = place && hold.lineTop(place.point);
    if (place == null || top == null) return;
    scroller.scrollTop += top - (scroller.getBoundingClientRect().top + place.offset);
    parkedTop = scroller.scrollTop;
  };
  const onScroll = (): void => {
    if (parkedTop !== null && Math.abs(scroller.scrollTop - parkedTop) <= SCROLL_TAKEOVER_SLOP)
      return;
    parkedTop = null;
    // Taking the place measures the reading block's text, too costly for every scroll
    // frame; mid-scroll, native scroll anchoring holds a rewrap instead.
    place = null;
    cancelSettle();
    cancelSettle = later(() => {
      place = hold.take();
    }, SCROLL_SETTLE_MS);
  };
  let cancelSettle = (): void => {};
  const stopObserving = observe(content, park);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  return () => {
    cancelSettle();
    stopObserving();
    scroller.removeEventListener("scroll", onScroll);
  };
}
