import "@ui/support/setup.ts";
import { afterEach, describe, expect, test } from "bun:test";

import { sourceMarks } from "$lib/diffview/sourceMarks.ts";
import type { Box } from "$lib/geometry.ts";

// Reading the source view's marked rows, with faked rects: 20px rows, a plan 1000px wide whose
// reading column ends at 752 (its 12px card inset and 720px cap, in from the content's 20px
// seam). That the rows really lie there is test/e2e/glass.e2e.ts.

const ROW = 20;
const COLUMN_END = 752;

type Row = { marks?: string; textEnd?: number; folded?: boolean };

function view(rows: Row[], mouse: { lastLine: number | null } | null = null) {
  const scroller = document.createElement("div");
  const host = scroller.appendChild(document.createElement("div"));
  document.body.append(scroller);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>[data-content] {
      padding-inline-start: 20px; --caret-card-inset: 0.75rem; --caret-read-max: 720px;
    }</style>
    <div data-code><div data-content>${rows
      .map(({ marks = "" }, i) => `<div data-line="${i + 1}" ${marks}><span>text</span></div>`)
      .join("")}</div></div>`;
  const read = (el: Element): Box => {
    const row = el.closest("[data-line]");
    if (row === null) return { top: 0, bottom: 0, left: 0, right: 1000 };
    const index = Number(row.getAttribute("data-line")) - 1;
    const { textEnd = 300, folded = false } = rows[index] ?? {};
    const top = folded ? 0 : index * ROW;
    const bottom = folded ? 0 : top + ROW;
    return { top, bottom, left: 20, right: el === row ? 1000 : textEnd };
  };
  return sourceMarks(host, scroller, mouse, read);
}

afterEach(() => document.body.replaceChildren());

describe("sourceMarks", () => {
  test("reads the held rows as one mark, from the first through the last", () => {
    const held = { marks: "data-selected-line" };
    expect(view([{}, held, held, held, {}])?.held).toEqual({
      start: { line: 2, column: 0 },
      end: { line: 4, column: 0 },
      top: ROW,
      height: 3 * ROW,
      wide: false,
    });
  });

  test("the reading column ends where a code block does at its widest", () => {
    expect(view([{}])?.column).toBe(COLUMN_END);
  });

  test.each([
    ["ends inside the pane over the column", "", COLUMN_END + 8, false],
    ["runs past it", "", COLUMN_END + 9, true],
    ["scrolls inside its code block", "data-code-line", 2000, false],
  ])("whether a row is wide when its text %s", (_, marks, textEnd, wide) => {
    expect(view([{ marks: `data-caret-cursor ${marks}`, textEnd }])?.cursor?.wide).toBe(wide);
  });

  const hovered = { marks: "data-hovered" };
  test.each([
    ["the hovered row", [{}, {}, hovered], { lastLine: 1 }, 3],
    ["its last line where no row is hovered", [{}, {}, {}], { lastLine: 2 }, 2],
    ["no line before it has pointed at one", [{}, {}, {}], { lastLine: null }, undefined],
    ["no line once the plan has lost its last", [{}], { lastLine: 2 }, undefined],
    ["nothing while no mouse is on the plan", [{}, {}, hovered], null, undefined],
  ])("the mouse points at %s", (_, rows, mouse, line) => {
    const hover = view(rows, mouse)?.hover;
    expect(hover?.start.line).toBe(line);
    expect(hover?.top).toBe(line && (line - 1) * ROW);
  });

  test("a mark on rows that a closed fold hides is none", () => {
    expect(view([{}, { marks: "data-caret-cursor", folded: true }])?.cursor).toBeNull();
  });
});
