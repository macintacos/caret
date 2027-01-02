// The source view's marked rows by where they lie. The library and lineCursor.ts mark a row by
// its attributes; PlanGlass.svelte lays the glass over what this reads from them.

import { contentOrigin, defaultReader, type RectReader } from "$lib/geometry.ts";
import { type Cutout, type Mark, type Marks, PAST_COLUMN_PX } from "$lib/glass.ts";

// The comments in the rows: a card, a thread or an unsent draft, and an edited card's box.
const COMMENTS =
  ":scope > [data-annotation-slot] > :not(.editing), :scope > [data-annotation-slot] > .editing > *";

export interface SourceMarks extends Marks {
  /** The library's "+" where it shows, and the comments: its layers hold them under the
   * glass, and can't be raised without the line numbers. */
  cutouts: Cutout[];
  /** Where the reading column ends, from the scroller's left edge. */
  column: number;
}

/** A row's text ends at its last token, or in a table at its last cell; the row itself is as
 * wide as the plan's widest. A code row scrolls inside its block. */
function endOfText(row: Element, read: RectReader): number {
  const last = row.lastElementChild;
  return last === null || row.hasAttribute("data-code-line")
    ? Number.NEGATIVE_INFINITY
    : read(last).right;
}

/** The marked rows of the view `host` draws into `scroller`; null while it has drawn none.
 * `mouse` is null while no mouse is on the plan, and its `lastLine` is the line it pointed at
 * last. */
export function sourceMarks(
  host: HTMLElement,
  scroller: HTMLElement,
  mouse: { lastLine: number | null } | null,
  read: RectReader = defaultReader,
): SourceMarks | null {
  const content = host.shadowRoot?.querySelector("[data-content]");
  const code = content?.closest("[data-code]");
  if (content == null || code == null) return null;

  const origin = contentOrigin(scroller, read(scroller));
  const style = getComputedStyle(content);
  const numberOf = (property: string) => Number.parseFloat(style.getPropertyValue(property)) || 0;
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  // The code blocks' right edge at their widest, wherever the view is scrolled to sideways.
  const column =
    read(content).left +
    code.scrollLeft +
    numberOf("padding-inline-start") +
    numberOf("--caret-card-inset") * rem +
    numberOf("--caret-read-max") -
    origin.left;

  const paneEnd = column + PAST_COLUMN_PX;

  const over = (attributeSelector: string): Mark | null => {
    const rows = [...content.querySelectorAll(`[data-line]${attributeSelector}`)];
    const [first, last] = [rows[0], rows.at(-1)];
    if (first === undefined || last === undefined) return null;
    const { top } = read(first);
    const { bottom } = read(last);
    // A closed fold hides its rows.
    if (bottom <= top) return null;
    const at = (row: Element) => ({ line: Number(row.getAttribute("data-line")), column: 0 });
    return {
      start: at(first),
      end: at(last),
      top: top - origin.top,
      height: bottom - top,
      wide: rows.some((row) => endOfText(row, read) + code.scrollLeft - origin.left > paneEnd),
    };
  };

  const button = host.shadowRoot?.querySelector("[data-utility-button]");
  const plus = button && getComputedStyle(button).visibility !== "hidden" ? [button] : [];
  const cutout = (el: Element): Cutout => {
    const { top, bottom, left, right } = read(el);
    return {
      top: top - origin.top,
      bottom: bottom - origin.top,
      left: left - origin.left,
      right: right - origin.left,
      radius: Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0,
    };
  };
  return {
    held: over("[data-selected-line]"),
    // The library marks the row under a finger too, and leaves it marked. It marks none in
    // the margins round a code block or a table.
    hover: mouse && (over("[data-hovered]") ?? over(`[data-line="${mouse.lastLine}"]`)),
    cursor: over("[data-caret-cursor]"),
    cutouts: [...plus, ...host.querySelectorAll(COMMENTS)].map(cutout),
    column,
  };
}

/** Calls `changed` whenever a row is marked or unmarked, and when the rows may have moved;
 * returns the release. */
export function watchSourceMarks(
  host: HTMLElement,
  changed: (what: "marks" | "layout") => void,
): () => void {
  // In the observers' own callbacks, so that a pane moves in the frame its row does.
  const resize = new ResizeObserver(() => changed("layout"));
  resize.observe(host);
  const rows = new MutationObserver((records) =>
    changed(records.some((r) => r.type === "childList" && movesRows(r)) ? "layout" : "marks"),
  );
  if (host.shadowRoot)
    rows.observe(host.shadowRoot, {
      childList: true,
      subtree: true,
      attributeFilter: ["data-hovered", "data-caret-cursor", "data-selected-line"],
    });
  return () => {
    resize.disconnect();
    rows.disconnect();
  };
}

/** Whether `record` is of more than the "+" going from one row's number to another's. */
function movesRows({ addedNodes, removedNodes }: MutationRecord): boolean {
  return [...addedNodes, ...removedNodes].some(
    (node) => !(node instanceof Element && node.hasAttribute("data-gutter-utility-slot")),
  );
}
