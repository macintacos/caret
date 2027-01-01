// The plan's lines by where they lie, whichever view draws them: what ReadingLine.svelte
// asks of a view. The preview's are in previewLines.ts, the source view's in
// diffview/sourceLines.ts.

import type { TextPoint } from "$lib/planSourceMap.ts";

/** A line's extent down the scroller's content, in px. */
export interface Span {
  top: number;
  bottom: number;
}

export const midOf = (span: Span): number => (span.top + span.bottom) / 2;

/** The plan's lines as laid out when it was made; a new layout needs a new one. */
export interface PlanLines {
  /** The height of a line of plain text, above 0. */
  lineHeight: number;
  /** The line at content height `y`, else the nearest; null when none is drawn. */
  at(y: number): Span | null;
  /** The line a press at `clientY` in the viewport is on, null where something covers it. */
  pressed(clientY: number): Span | null;
  /** The line `point` is on. */
  of(point: TextPoint): Span | null;
  /** Where `line` starts in the source. */
  startOf(line: Span): TextPoint | null;
  /** How many lines `a` through `b` are, in either order. */
  count(a: Span, b: Span): number;
}

/** The index of the span holding `y`, else the nearest; -1 with none. Spans ascend. */
export function nearestSpan(spans: readonly Span[], y: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((spans[mid] as Span).bottom > y) hi = mid;
    else lo = mid + 1;
  }
  const below = spans[lo];
  const above = spans[lo - 1];
  if (below === undefined) return spans.length - 1;
  return above !== undefined && y - above.bottom < below.top - y ? lo - 1 : lo;
}
