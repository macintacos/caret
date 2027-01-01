// The source view's lines by where they lie. The view draws every row, so each is measured
// once per layout.

import { contentOrigin, defaultReader, type RectReader } from "$lib/geometry.ts";
import { nearestSpan, type PlanLines, type Span } from "$lib/planLines.ts";

/** The lines of the view `host` draws into `scroller`; null while it has drawn none. */
export function sourcePlanLines(
  host: HTMLElement,
  scroller: HTMLElement,
  read: RectReader = defaultReader,
): PlanLines | null {
  const originNow = () => contentOrigin(scroller, read(scroller)).top;
  const origin = originNow();
  const rows = [...(host.shadowRoot?.querySelectorAll("[data-line]") ?? [])];
  const spans: Span[] = rows
    .map((row) => read(row))
    // The rows a closed fold hides, which are the plan's last, have no height.
    .filter(({ top, bottom }) => bottom > top)
    .map(({ top, bottom }) => ({ top: top - origin, bottom: bottom - origin }));
  if (spans.length === 0) return null;

  const at = (y: number) => spans[nearestSpan(spans, y)] ?? null;
  const indexOf = (line: Span) => nearestSpan(spans, line.top);
  const heights = spans.map((s) => s.bottom - s.top).sort((a, b) => a - b);
  return {
    // The middle one, because a picture's row is taller and Safari draws some shorter.
    lineHeight: heights[heights.length >> 1] ?? 0,
    at,
    pressed: (clientY) => at(clientY - originNow()),
    of: ({ line }) => spans[line - 1] ?? null,
    startOf: (line) => ({ line: indexOf(line) + 1, column: 0 }),
    count: (a, b) => Math.abs(indexOf(a) - indexOf(b)) + 1,
  };
}

/** Calls `changed` whenever the rows `host` draws may have moved; returns the release. */
export function watchSourceLines(host: HTMLElement, changed: () => void): () => void {
  let frame = 0;
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(changed);
  };
  const resize = new ResizeObserver(schedule);
  resize.observe(host);
  const rows = new MutationObserver(schedule);
  if (host.shadowRoot) rows.observe(host.shadowRoot, { childList: true, subtree: true });
  return () => {
    cancelAnimationFrame(frame);
    resize.disconnect();
    rows.disconnect();
  };
}
