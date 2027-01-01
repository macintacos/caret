import "@ui/support/setup.ts";
import { describe, expect, test } from "bun:test";

import { foldContents, markedDetail } from "$lib/detailFold.ts";
import type { CommentIndexEntry } from "$lib/feedback.ts";
import { extractHeadings } from "$lib/toc.ts";
import { tocSections } from "$lib/tocSections.ts";

const plan = (...lines: string[]) => lines.join("\n");

describe("markedDetail", () => {
  test("folds from the line after the italic paragraph to the plan's end", () => {
    const text = plan(
      "# Move the queue", //               1
      "", //                               2
      "- **Risk:** replay order.", //      3
      "", //                               4
      "---", //                            5
      "", //                               6
      "*Working detail from here on.*", // 7
      "", //                               8
      "## Phases", //                      9
      "", //                              10
      "Drain it first.", //               11
    );
    expect(markedDetail(text)).toEqual({ markLine: 7, from: 8, to: 11 });
  });

  test("marks the last line of an italic paragraph that wraps", () => {
    const text = plan("# T", "", "---", "", "*One sentence that", "wraps twice", "here.*", "", "x");
    expect(markedDetail(text)).toEqual({ markLine: 7, from: 8, to: 9 });
  });

  test("leaves the empty line after a trailing newline out of the fold", () => {
    expect(markedDetail(plan("---", "", "*Detail.*", "", "x", ""))?.to).toBe(5);
  });

  test("takes underscores, several italic runs, and emphasis nested in the italics", () => {
    for (const mark of ["_Detail._", "*One.* *Two.*", "*Detail, **all of it**, in `order`.*"]) {
      expect(markedDetail(plan("---", "", mark, "", "x"))?.markLine).toBe(3);
    }
  });

  test("passes over a rule whose next paragraph is not all italic", () => {
    for (const other of ["Plain.", "*Nearly* all.", "*Detail*.", "**Detail.**", "`Detail.`"]) {
      expect(markedDetail(plan("---", "", other, "", "x")) === null).toBe(true);
    }
  });

  test("passes over a rule with another block between it and the italics", () => {
    expect(markedDetail(plan("---", "", "## H", "", "*Detail.*", "", "x")) === null).toBe(true);
  });

  test("takes the first rule that qualifies, not the first rule", () => {
    const text = plan("---", "", "Plain.", "", "***", "", "*Detail.*", "", "---", "", "*No.*", "x");
    expect(markedDetail(text)?.markLine).toBe(7);
  });

  test("an italic paragraph without a rule marks nothing", () => {
    expect(markedDetail(plan("# T", "", "*Detail.*", "", "x")) === null).toBe(true);
  });

  test("a mark with nothing after it folds nothing", () => {
    expect(markedDetail(plan("# T", "", "---", "", "*Detail.*", "", "")) === null).toBe(true);
  });

  test("ignores a mark quoted in a fence, a list item or a blockquote", () => {
    const mark = ["---", "", "*Detail.*", "", "x"];
    const fenced = plan("```markdown", ...mark, "```", "", "after");
    const listed = plan("- item", "", ...mark.map((l) => (l === "" ? "" : `  ${l}`)));
    const quoted = plan(...mark.map((l) => `> ${l}`));
    for (const text of [fenced, listed, quoted]) expect(markedDetail(text) === null).toBe(true);
  });

  test("a mark the source view draws as code folds nothing", () => {
    const text = plan("````markdown", "```", "````", "", "---", "", "*Detail.*", "", "x");
    expect(markedDetail(text)).toBeNull();
  });

  test("the delimiter closing YAML front matter is not a rule", () => {
    const text = plan("---", "title: x", "...", "", "*Lede.*", "", "x");
    expect(markedDetail(text) === null).toBe(true);
    const ruled = plan(
      "---",
      "title: x",
      "---",
      "",
      "*Lede.*",
      "",
      "---",
      "",
      "*Detail.*",
      "",
      "x",
    );
    expect(markedDetail(ruled)?.markLine).toBe(9);
  });
});

const TOP = ["# Plan", "", "Decide this.", "", "---", "", "*Detail.*", ""];
const V1 = plan(...TOP, "Read in order.", "", "## Drain", "", "Stop.", "", "## Swap", "", "Go.");

function contents(text: string, previous: string | null, comments: CommentIndexEntry[] = []) {
  const fold = markedDetail(text);
  if (fold === null) throw new Error("the fixture has no mark");
  const sections = tocSections(extractHeadings(text), text, comments, previous);
  const before = previous === null ? null : { plan: previous, fold: markedDetail(previous) };
  return foldContents(fold, { plan: text, sections, comments, previous: before });
}

function comment(line: number, draft = false): CommentIndexEntry {
  return { id: `${line}`, line, label: `Line ${line}`, text: "t", draft, linkable: true };
}

describe("foldContents", () => {
  test("counts the folded lines and the sections that start in them", () => {
    expect(contents(V1, null)).toMatchObject({ sections: 2, lines: 10 });
  });

  test("counts only what anchors inside the fold, unsent apart from sent", () => {
    const comments = [comment(3), comment(7, true), comment(9), comment(13), comment(17, true)];
    expect(contents(V1, null, comments)).toMatchObject({ comments: 2, drafts: 1 });
  });
});

describe("foldContents change", () => {
  const change = (text: string, previous: string | null) => contents(text, previous).change;

  test("is null with no previous version, and when nothing folded changed", () => {
    expect(change(V1, null)).toBeNull();
    expect(change(V1, V1)).toBeNull();
    expect(change(V1.replace("Decide this.", "Decide that."), V1)).toBeNull();
  });

  test("is edited when a folded section gained, lost or changed text", () => {
    expect(change(V1.replace("Stop.", "Stop, then wait."), V1)).toBe("edited");
    expect(change(`${V1}\n\n## Check\n\nLook.`, V1)).toBe("edited");
    expect(change(V1.replace("\n\n## Swap\n\nGo.", ""), V1)).toBe("edited");
  });

  test("is edited when only the text above the first folded heading changed", () => {
    expect(change(V1.replace("Read in order.", "Read last first."), V1)).toBe("edited");
  });

  test("is new when the previous version held none of it", () => {
    expect(change(V1, plan("# Plan", "", "Decide this."))).toBe("new");
    expect(change(plan(...TOP, "No headings."), plan("# Plan", "", "Decide this."))).toBe("new");
  });

  test("is null when the previous version held the same text without the mark", () => {
    const unmarked = V1.replace("---\n\n*Detail.*\n\n", "");
    expect(change(V1, unmarked)).toBeNull();
  });
});
