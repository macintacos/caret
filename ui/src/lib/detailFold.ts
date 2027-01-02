// The plan's working detail: where a plan marks it as starting, and what the folded lines
// hold. The mark is a top-level rule directly followed by a paragraph that is all italic;
// marked finds both, so a `---` in a fence, a list or a quote never marks one, and neither
// does front matter's (thematicBreaks.ts). Nor does a rule inside a code block as the source
// view draws it: a closed fold would hide that whole card, the mark included. Pure and
// DOM-free.

import { Lexer, type Token } from "marked";

import { codeBlockRanges } from "$lib/diffview/codeBlocks.ts";
import { lineCountOf } from "$lib/diffview/lineCursor.ts";
import { thematicBreakLines } from "$lib/diffview/thematicBreaks.ts";
import type { CommentIndexEntry } from "$lib/feedback.ts";
import type { SectionChange, TocSection } from "$lib/tocSections.ts";

/** A plan's detail, in 1-based source lines. */
export interface DetailFold {
  /** The italic paragraph's last line, which the fold's control stands under. */
  markLine: number;
  /** The first and last lines that fold. */
  from: number;
  to: number;
}

/** What a fold holds, for its control to say. */
export interface FoldContents {
  /** Headings inside it. */
  sections: number;
  lines: number;
  comments: number;
  /** Unsent drafts, counted apart from `comments`. */
  drafts: number;
  /** Null when its text is unchanged, or when there is no previous version. */
  change: SectionChange | null;
}

/** The plan as the control describes it: its text, its sections as the outline knows them,
 * its comments, and the version before it. */
export interface FoldedPlan {
  plan: string;
  sections: ReadonlyMap<number, TocSection>;
  comments: readonly CommentIndexEntry[];
  /** Null for a first version. `fold` is `markedDetail` of its `plan`. */
  previous: { plan: string; fold: DetailFold | null } | null;
}

/** Where `plan`'s detail starts and ends, by its first mark; null without a mark, or with
 * only blank lines after it. */
export function markedDetail(plan: string): DetailFold | null {
  const breaks = thematicBreakLines(plan, codeBlockRanges(plan));
  if (breaks.size === 0) return null;

  let line = 1;
  let afterBreak = false;
  for (const token of Lexer.lex(plan)) {
    if (afterBreak && isItalicParagraph(token)) {
      const markLine = line + newlines(token.raw.trimEnd());
      return foldAfter(markLine, plan.split("\n"));
    }
    if (token.type !== "space") afterBreak = token.type === "hr" && breaks.has(line);
    line += newlines(token.raw);
  }
  return null;
}

/** What `fold` holds, where `fold` is `markedDetail` of `folded.plan`. */
export function foldContents(fold: DetailFold, folded: FoldedPlan): FoldContents {
  const inside = (line: number | undefined) => line !== undefined && line >= fold.from;

  const comments = folded.comments.filter((c) => inside(c.line));
  const drafts = comments.filter((c) => c.draft).length;

  const sections = [...folded.sections].filter(([line]) => inside(line)).map(([, s]) => s);

  return {
    sections: sections.length,
    lines: fold.to - fold.from + 1,
    comments: comments.length - drafts,
    drafts,
    change: changeOf(
      foldedText(folded.plan, fold),
      sections.map((s) => s.change),
      folded.previous,
    ),
  };
}

function foldAfter(markLine: number, lines: readonly string[]): DetailFold | null {
  const to = lineCountOf(lines);

  const restIsBlank = lines.slice(markLine).every((text) => text.trim() === "");
  return restIsBlank ? null : { markLine, from: markLine + 1, to };
}

function isItalicParagraph(token: Token): boolean {
  if (token.type !== "paragraph") return false;
  const runs = (token.tokens ?? []).filter((t) => t.raw.trim() !== "");
  return runs.length > 0 && runs.every((t) => t.type === "em");
}

/** The sections alone would miss a folded section the new version dropped, and text above
 * the first folded heading. */
function changeOf(
  text: string,
  sectionChanges: readonly (SectionChange | null)[],
  previous: FoldedPlan["previous"],
): SectionChange | null {
  if (previous === null) return null;

  const same =
    previous.fold === null
      ? previous.plan.trimEnd().endsWith(text)
      : foldedText(previous.plan, previous.fold) === text;
  if (same) return null;

  const allNew =
    sectionChanges.length === 0 ? previous.fold === null : sectionChanges.every((c) => c === "new");
  return allNew ? "new" : "edited";
}

function foldedText(plan: string, fold: DetailFold): string {
  return plan.split("\n").slice(fold.markLine).join("\n").trim();
}

function newlines(text: string): number {
  return text.split("\n").length - 1;
}
