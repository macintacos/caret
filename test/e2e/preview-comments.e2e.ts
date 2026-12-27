// The plan preview's comments: saved threads and unsent-draft markers render in the
// reading flow after the block holding their anchor's end line, hovering or focusing a
// comment highlights exactly the rendered text its source lines produced, a card edits
// and deletes as it does in the source view, a navigator pick scrolls the preview, and
// a plain click or a drag opens a comment on every source line with text on the rows it
// covers, as `c` and `V` do on the keyboard cursor's visual lines.
//
// What needs a real browser here: the Custom Highlight API's ranges over live text
// nodes, real hover, real mouse drags and clicks building native selections, real
// wrapping under keyboard visual mode and comments, the slots' placement and the
// reveal's scroll geometry, the discard popover, the CodeMirror editor, and persistence
// through the daemon across surface flips, a resize and a reload. The pure half stays units:
// the save's load order in ui/src/state/autosave.test.ts, visual-line text ranges in
// ui/src/lib/previewLines.test.ts, visual mode and `c` in
// ui/src/state/previewCursor.test.ts, slot grouping, span ranges, slot boxes and the
// click and drag gates in ui/src/lib/previewComments.test.ts, the click and drag reporting
// in ui/src/components/PlanPreview.test.ts, the mount in
// ui/src/components/DiffPlanView.test.ts, and the surface table in
// ui/src/lib/planView.test.ts. The rows themselves — hover, drag bands, the "+" and wrap —
// are preview-rows.e2e.ts's.

import type { Locator, Page } from "@playwright/test";

import {
  commentNavigator,
  commentTally,
  discardConfirm,
  sourceToggle,
} from "@test/e2e/support/chrome.ts";
import { previewCursor } from "@test/e2e/support/cursor.ts";
import { openApproveGuard, openRequestChangesDialog } from "@test/e2e/support/decision.ts";
import { type Daemon, expect, test, waitPastSafeModeGrace } from "@test/e2e/support/fixtures.ts";
import { awaitAnnotationCount, submitForRevision } from "@test/e2e/support/review-state.ts";
import {
  BELOW_COLUMN,
  columnFits,
  linesOnRow,
  PLAN_PREVIEW,
  PLAN_SURFACE,
  PREVIEW_DRAG,
  PREVIEW_DRAG_BAR,
  planSurface,
  revealGutterPlus,
  rowLabel,
  selectGutterRange,
} from "@test/e2e/support/source-view.ts";
import { caretThemeVariant, selectThemeFile } from "@test/e2e/support/themes.ts";
import { NARROW_WIDTH_PX, SCROLL_OFFSET_TOP } from "@ui/src/lib/layout.ts";

const NEAR =
  "Nearby paragraph opens with alpha words that set the scene for the reviewer to read carefully, " +
  "then continues with bravo words describing the middle of the change in plain detail, " +
  "and closes with charlie words.";
const FAR =
  "Distant paragraph opens with delta words that set the scene for the reviewer to read carefully, " +
  "then continues with echo words describing the middle of the change in plain detail, " +
  "and closes with foxtrot words.";
const filler = (tag: string) =>
  Array.from({ length: 25 }, (_, i) => `${tag} filler paragraph ${i + 1}.`).join("\n\n");

const PLAN = [
  "# Preview comments",
  NEAR,
  ["- item one", "- item two", "- item three", "- item four", "- item five"].join("\n"),
  ["```ts", "const answer = 42;", "const other = 7;", "```"].join("\n"),
  filler("upper"),
  FAR,
  filler("lower"),
].join("\n\n");

interface Seeded {
  id: string;
  lines: string[];
  near: number; // first stored line of NEAR (1-based)
  itemFour: number;
  code: number; // the `const answer` line
  far: number;
}

/** The 1-based stored line whose text starts with `prefix`. */
const lineStarting = (lines: string[], prefix: string) =>
  lines.findIndex((l) => l.startsWith(prefix)) + 1;

type DraftAnnotations = NonNullable<Parameters<Daemon["putDraft"]>[1]["annotations"]>;

/** Seed the plan and its comments, plus any `extra` annotations built from the anchors,
 * and open the review — on the preview unless `preview` is false, with the code line's
 * unsent draft unless `scratch` is false. */
async function seedPreview(
  daemon: Daemon,
  page: Page,
  {
    extra = () => [],
    preview = true,
    scratch = true,
  }: {
    extra?: (s: Seeded) => DraftAnnotations;
    preview?: boolean;
    scratch?: boolean;
  } = {},
): Promise<Seeded> {
  const id = await daemon.seed({ plan: PLAN });
  // The daemon reflows the plan on ingest, so every anchor comes from the stored text.
  const lines = ((await daemon.getReview(id)).body?.currentPlan ?? "").split("\n");
  const near = lineStarting(lines, "Nearby paragraph");
  const far = lineStarting(lines, "Distant paragraph");
  expect(lines[near + 2]).toBe(""); // NEAR spans exactly three stored lines
  expect(lines[near + 1]).not.toBe("");
  expect(lines[far + 2]).toBe("");
  expect(lines[far + 1]).not.toBe("");
  const seeded = {
    id,
    lines,
    near,
    itemFour: lineStarting(lines, "- item four"),
    code: lineStarting(lines, "const answer"),
    far,
  };
  await daemon.putDraft(id, {
    annotations: [
      { id: "ann-1", startLine: near + 1, endLine: near + 2, comment: "tighten these two lines" },
      {
        id: "ann-2",
        startLine: seeded.itemFour,
        endLine: seeded.itemFour,
        comment: "drop item four",
      },
      { id: "ann-3", startLine: far, endLine: far, comment: "first far thought" },
      { id: "ann-4", startLine: far + 2, endLine: far + 2, comment: "second far thought" },
      ...extra(seeded),
    ],
    composerScratches: scratch
      ? [{ startLine: seeded.code, endLine: seeded.code, text: "an unsent code note" }]
      : [],
  });
  await page.goto("/");
  await planSurface(page);
  await waitPastSafeModeGrace(page);
  if (preview) await showPreview(page);
  return seeded;
}

async function showPreview(page: Page): Promise<void> {
  await sourceToggle(page).click();
  await expect(page.locator(PLAN_PREVIEW)).toBeVisible();
}

const card = (page: Page, id: string): Locator => page.locator(`[data-annotation-card="${id}"]`);

/** The slot holding card `id`, the last text bottom of the block holding `line`, and the
 * next block's first text top. */
function slotAroundBlock(page: Page, line: number, id: string) {
  return page.evaluate(
    ({ line, id, preview }) => {
      const blocks = [...document.querySelectorAll<HTMLElement>(`${preview} [data-source-start]`)];
      const i = blocks.findIndex(
        (b) => Number(b.dataset.sourceStart) <= line && line <= Number(b.dataset.sourceEnd),
      );
      // Text only: a comment's room in the block is no row of it.
      const textRect = (el: Element) => {
        const rects: DOMRect[] = [];
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          rects.push(...[...range.getClientRects()].filter((r) => r.height > 0));
        }
        if (rects.length === 0) throw new Error("block has no rendered text");
        return rects;
      };
      const [ownBlock, nextBlock] = [blocks[i], blocks[i + 1]];
      if (!ownBlock || !nextBlock) throw new Error(`no block pair around line ${line}`);
      const own = textRect(ownBlock);
      const next = textRect(nextBlock);
      const slot = document
        .querySelector(`[data-annotation-card="${id}"]`)
        ?.closest("[data-preview-slot]")
        ?.getBoundingClientRect();
      return {
        blockBottom: Math.max(...own.map((r) => r.bottom)),
        nextTop: Math.min(...next.map((r) => r.top)),
        slotTop: slot?.top ?? Number.NaN,
        slotBottom: slot?.bottom ?? Number.NaN,
      };
    },
    { line, id, preview: PLAN_PREVIEW },
  );
}

/** The viewport span of the first rendered `text` in the preview, across its rows. */
function textSpan(page: Page, text: string) {
  return page.evaluate(
    ({ text, preview }) => {
      const walker = document.createTreeWalker(
        document.querySelector(preview) as Node,
        NodeFilter.SHOW_TEXT,
      );
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const i = (node.textContent ?? "").indexOf(text);
        if (i === -1) continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + text.length);
        const r = range.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      }
      throw new Error(`${JSON.stringify(text)} is not rendered`);
    },
    { text, preview: PLAN_PREVIEW },
  );
}

/** Whether the slot holding `inside` sits under `above`'s rendered text and clear of
 * `below`'s, the row after it. */
async function slotBetween(page: Page, inside: string, above: string, below: string) {
  const slot = await page
    .locator(inside)
    .first()
    .evaluate((el) => el.closest("[data-preview-slot]")?.getBoundingClientRect().toJSON());
  const [a, b] = await Promise.all([textSpan(page, above), textSpan(page, below)]);
  return slot !== undefined && slot.top >= a.bottom - 1 && slot.bottom <= b.top + 1;
}

/** The comment highlight's ranges, joined and whitespace-collapsed. */
function highlighted(page: Page): Promise<string> {
  return page.evaluate(() =>
    [...(CSS.highlights.get("caret-comment-span") ?? [])]
      .map((r) => r.toString())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

const joinLines = (lines: string[], from: number, to: number) =>
  lines
    .slice(from - 1, to)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

/** The card's top, measured from the plan scroller's top. */
function offsetInScroller(page: Page, id: string): Promise<number> {
  return page.evaluate(
    ({ id, scroller }) => {
      const top = document.querySelector(scroller)?.getBoundingClientRect().top ?? 0;
      const el = document.querySelector(`[data-annotation-card="${id}"]`);
      return (el?.getBoundingClientRect().top ?? Number.NaN) - top;
    },
    { id, scroller: PLAN_SURFACE },
  );
}

/** Narrows the preview's column, the text's widest wrap in any window, to the first width at
 * which the heavy theme's heading face (bold italic) wraps the heading onto one more line
 * than the thin theme's (the default 600 weight); false when no width does. */
const narrowToRewrap = (page: Page) =>
  page.evaluate((preview) => {
    const root = document.querySelector<HTMLElement>(preview);
    const h1 = root?.querySelector<HTMLElement>("h1");
    if (!root || !h1) return false;
    const rows = (weight: string, style: string) => {
      h1.style.fontWeight = weight;
      h1.style.fontStyle = style;
      const range = document.createRange();
      range.selectNodeContents(h1);
      return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
    };
    let found = false;
    for (let width = 360; width <= 800 && !found; width += 5) {
      root.style.setProperty("--column", `${width}px`);
      found = rows("bold", "italic") > rows("600", "normal");
    }
    h1.style.removeProperty("font-weight");
    h1.style.removeProperty("font-style");
    return found;
  }, PLAN_PREVIEW);

/** How many visual lines the preview's heading renders on; -1 with none. */
const headingRows = (page: Page) =>
  page.evaluate((preview) => {
    const h1 = document.querySelector(`${preview} h1`);
    if (!h1) return -1;
    const range = document.createRange();
    range.selectNodeContents(h1);
    return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
  }, PLAN_PREVIEW);

type Row = { top: number; bottom: number; lines: number[] };

/** The preview's visual rows of text outside its comment slots, top to bottom, each with
 * the source lines whose text it holds. A code block's lines share one marker. */
const previewRows = (page: Page): Promise<Row[]> =>
  page.evaluate((preview) => {
    const root = document.querySelector(preview);
    const rows: Row[] = [];
    if (!root) return rows;
    let line = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node instanceof HTMLElement) {
        if (node.dataset.sourceLine) line = Number(node.dataset.sourceLine);
        continue;
      }
      if (!node.textContent?.trim() || node.parentElement?.closest("[data-preview-slot]")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (r.width === 0) continue;
        const mid = (r.top + r.bottom) / 2;
        const row = rows.find((w) => w.top <= mid && mid < w.bottom);
        if (!row) rows.push({ top: r.top, bottom: r.bottom, lines: [line] });
        else if (!row.lines.includes(line)) row.lines.push(line);
      }
    }
    return rows.sort((a, b) => a.top - b.top);
  }, PLAN_PREVIEW);

/** The rows that hold only source lines `start` through `end`, or every row they touch
 * when none does. */
function heldBy(rows: Row[], start: number, end: number): Row[] {
  const inSpan = (line: number) => start <= line && line <= end;
  const touching = rows.filter((r) => r.lines.some(inSpan));
  const held = touching.filter((r) => r.lines.every(inSpan));
  return held.length > 0 ? held : touching;
}

/** The source lines on each of NEAR's rows: what a rewrap changes. */
const nearRows = async (page: Page, s: Seeded) =>
  heldBy(await previewRows(page), s.near, s.near + 2).map((r) => r.lines);

/** Whether the slot holding `inside` opens under the last row source lines `start`
 * through `end` hold, clear of the row after it. */
async function slotUnderHeldRows(page: Page, inside: string, start: number, end: number) {
  const rows = await previewRows(page);
  const last = heldBy(rows, start, end).at(-1);
  const next = last && rows.find((r) => r.top >= last.bottom - 1);
  const slot = await page
    .locator(inside)
    .first()
    .evaluate((el) => el.closest("[data-preview-slot]")?.getBoundingClientRect().toJSON());
  return (
    last !== undefined &&
    next !== undefined &&
    slot !== undefined &&
    slot.top >= last.bottom - 1 &&
    slot.bottom <= next.top + 1
  );
}

test("each thread renders under the row its lines end on, clear of the row after", async ({
  daemon,
  page,
}) => {
  await seedPreview(daemon, page);
  await expect(card(page, "ann-1")).toBeVisible();
  await expect(card(page, "ann-2")).toBeVisible();

  await expect
    .poll(() => slotBetween(page, '[data-annotation-card="ann-1"]', "charlie words.", "item one"))
    .toBe(true);
  await expect
    .poll(() => slotBetween(page, '[data-annotation-card="ann-2"]', "item four", "item five"))
    .toBe(true);
});

test("a slot keeps to its block when a theme switch rewraps the heading above it", async ({
  daemon,
  page,
}) => {
  // Only the heading's weight and slant differ, and only the light theme's widen it.
  await selectThemeFile(
    page,
    daemon,
    caretThemeVariant("thin", "dark", {
      accent: "#ff0000",
      markdown: { heading1: { color: "#ff80bf" } },
    }),
  );
  await selectThemeFile(
    page,
    daemon,
    caretThemeVariant("heavy", "light", {
      accent: "#ff0000",
      markdown: { heading1: { color: "#ff80bf", fontStyle: ["bold", "italic"] } },
    }),
  );
  await page.emulateMedia({ colorScheme: "dark" });
  const id = await daemon.seed({
    plan: [`# ${FAR}`, NEAR, "Closing paragraph quokka."].join("\n\n"),
  });
  const lines = ((await daemon.getReview(id)).body?.currentPlan ?? "").split("\n");
  const near = lineStarting(lines, "Nearby paragraph");
  // The blank's 0-based index after NEAR is NEAR's last 1-based line.
  const endLine = lines.indexOf("", near);
  await daemon.putDraft(id, {
    annotations: [{ id: "ann-theme", startLine: endLine, endLine, comment: "follow the rewrap" }],
  });
  await page.goto("/");
  await planSurface(page);
  await waitPastSafeModeGrace(page);
  await showPreview(page);
  expect(await narrowToRewrap(page)).toBe(true);

  const slotStaysInPlace = async () => {
    const g = await slotAroundBlock(page, endLine, "ann-theme");
    return g.slotTop >= g.blockBottom - 1 && g.slotBottom <= g.nextTop + 1;
  };
  await expect.poll(slotStaysInPlace).toBe(true);
  const topBefore = (await slotAroundBlock(page, endLine, "ann-theme")).slotTop;
  const rowsBefore = await headingRows(page);

  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(() => headingRows(page)).not.toBe(rowsBefore);
  await expect
    .poll(async () => (await slotAroundBlock(page, endLine, "ann-theme")).slotTop)
    .not.toBe(topBefore);
  await expect.poll(slotStaysInPlace).toBe(true);
});

test("a slot that grows re-places itself under its row, clear of the row after", async ({
  daemon,
  page,
}) => {
  await seedPreview(daemon, page);
  const marker = page.getByRole("button", { name: "Resume unsent comment" });
  await expect(marker).toBeVisible();
  const slot = page.locator("[data-preview-slot]", { has: marker });
  const heightBefore = (await slot.boundingBox())?.height ?? 0;
  expect(heightBefore).toBeGreaterThan(0);

  await marker.click();
  const composer = page.getByRole("dialog", { name: "Add a comment" });
  await expect(composer).toBeVisible();
  const grown = page.locator("[data-preview-slot]", { has: composer });
  await expect
    .poll(async () => ((await grown.boundingBox())?.height ?? 0) > heightBefore)
    .toBe(true);
  await expect
    .poll(() => slotBetween(page, '[aria-label="Add a comment"]', "answer", "other"))
    .toBe(true);
});

test("hovering or expanding a card highlights exactly its lines' rendered text", async ({
  daemon,
  page,
}) => {
  const s = await seedPreview(daemon, page);
  const near = joinLines(s.lines, s.near + 1, s.near + 2);

  await card(page, "ann-1").hover();
  await expect.poll(() => highlighted(page)).toBe(near);
  expect(near).not.toContain("alpha"); // line 1 stays out

  await page.mouse.move(1, 1);
  await expect.poll(() => highlighted(page)).toBe("");

  await card(page, "ann-2").click();
  await expect(card(page, "ann-2")).toHaveClass(/focused/);
  await page.mouse.move(1, 1);
  await expect.poll(() => highlighted(page)).toBe("item four");
});

test("a draft's marker renders under its code line and resumes into the composer", async ({
  daemon,
  page,
}) => {
  await seedPreview(daemon, page);
  const marker = page.getByRole("button", { name: "Resume unsent comment" });
  await expect(marker).toBeVisible();
  await expect
    .poll(() => slotBetween(page, '[aria-label="Resume unsent comment"]', "answer", "other"))
    .toBe(true);

  await marker.click();
  const composer = page.getByRole("dialog", { name: "Add a comment" });
  await expect(composer).toBeInViewport();
  await expect(composer.getByRole("textbox", { name: "Comment" })).toHaveText(
    "an unsent code note",
  );
});

test("a card edits and deletes from the preview", async ({ daemon, page }) => {
  const s = await seedPreview(daemon, page);

  const one = card(page, "ann-1");
  await one.getByRole("button", { name: "Edit" }).click();
  const editor = one.getByRole("textbox", { name: "Edit comment" });
  await expect(editor).toHaveText("tighten these two lines");
  await editor.fill("tighten these two lines further");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(one.getByText("tighten these two lines further")).toBeVisible();
  await expect
    .poll(
      async () =>
        (await daemon.getReview(s.id)).body?.annotations?.find((a) => a.id === "ann-1")?.comment,
    )
    .toBe("tighten these two lines further");

  await card(page, "ann-2").getByRole("button", { name: "Discard" }).click();
  await discardConfirm(page).getByRole("button", { name: "Discard" }).click();
  await expect(card(page, "ann-2")).toHaveCount(0);
  await expect
    .poll(async () => (await daemon.getReview(s.id)).body?.annotations?.map((a) => a.id))
    .toEqual(["ann-1", "ann-3", "ann-4"]);
});

test("a navigator pick parks the comment's card at the reveal offset", async ({ daemon, page }) => {
  await seedPreview(daemon, page);
  await commentTally(page).click();
  const nav = commentNavigator(page);
  await expect(nav).toBeVisible();

  for (const [id, text] of [
    ["ann-4", "second far thought"],
    ["ann-3", "first far thought"],
  ] as const) {
    await nav.getByRole("listitem").filter({ hasText: text }).getByRole("button").click();
    await expect(card(page, id)).toHaveClass(/focused/);
    await expect
      .poll(async () => Math.abs((await offsetInScroller(page, id)) - SCROLL_OFFSET_TOP))
      .toBeLessThanOrEqual(4);
  }
});

test("flipping surfaces keeps every anchor and returns an open composer as a scratch", async ({
  daemon,
  page,
}) => {
  const s = await seedPreview(daemon, page);
  const saved = page.waitForResponse(
    (res) => res.request().method() === "PUT" && res.url().endsWith("/draft"),
  );

  await sourceToggle(page).click();
  await expect(page.locator(PLAN_PREVIEW)).toHaveCount(0);
  await showPreview(page);

  await page.getByRole("button", { name: "Resume unsent comment" }).click();
  await expect(page.getByRole("dialog", { name: "Add a comment" })).toBeVisible();
  await sourceToggle(page).click();
  await expect(page.locator(PLAN_PREVIEW)).toHaveCount(0);

  // The seeded state already matches, so only a read after a save proves anything. That save
  // may be Resume's, which stores no scratch: the scratch's return marks the flip's own save,
  // so the anchors are read last.
  await saved;
  await expect
    .poll(async () =>
      (await daemon.getReview(s.id)).body?.composerScratches?.map((c) => [
        c.startLine,
        c.endLine,
        c.text,
      ]),
    )
    .toEqual([[s.code, s.code, "an unsent code note"]]);
  await expect
    .poll(async () =>
      (await daemon.getReview(s.id)).body?.annotations?.map((a) =>
        "startLine" in a ? [a.id, a.startLine, a.endLine] : [a.id],
      ),
    )
    .toEqual([
      ["ann-1", s.near + 1, s.near + 2],
      ["ann-2", s.itemFour, s.itemFour],
      ["ann-3", s.far, s.far],
      ["ann-4", s.far + 2, s.far + 2],
    ]);
});

test("a reload keeps the comments saved beside an unsent draft", async ({ daemon, page }) => {
  await seedPreview(daemon, page, { preview: false });
  await expect(page.locator("[data-annotation-card]")).toHaveCount(4);

  await page.reload();
  await planSurface(page);
  await expect(page.locator("[data-annotation-card]")).toHaveCount(4);
});

test("a focused comment on a code line stays highlighted once the block is highlighted", async ({
  daemon,
  page,
}) => {
  await seedPreview(daemon, page, {
    extra: (s) => [{ id: "ann-code", startLine: s.code, endLine: s.code, comment: "name it" }],
    preview: false,
  });
  await commentTally(page).click();
  await commentNavigator(page)
    .getByRole("listitem")
    .filter({ hasText: "name it" })
    .getByRole("button")
    .click();
  await expect(card(page, "ann-code")).toHaveClass(/focused/);

  await showPreview(page);
  await expect(page.locator(`${PLAN_PREVIEW} pre code span`).first()).toBeAttached();
  await expect.poll(() => highlighted(page)).toBe("const answer = 42;");
});

test("pointer leaving a slot keeps the highlight on the card holding focus", async ({
  daemon,
  page,
}) => {
  const s = await seedPreview(daemon, page);
  await card(page, "ann-1").getByRole("button", { name: "Edit" }).focus();
  await expect.poll(() => highlighted(page)).toBe(joinLines(s.lines, s.near + 1, s.near + 2));

  await card(page, "ann-2").hover();
  await expect.poll(() => highlighted(page)).toBe("item four");
  await page.mouse.move(1, 1);
  await expect.poll(() => highlighted(page)).toBe(joinLines(s.lines, s.near + 1, s.near + 2));
});

test("after the window narrows below the column, each comment, scratch and draft marker bands its held rows and opens under the last", async ({
  daemon,
  page,
}) => {
  const s = await seedPreview(daemon, page);
  const marker = '[aria-label="Resume unsent comment"]';
  await expect(page.locator(marker)).toBeVisible();
  const before = await nearRows(page, s);

  await page.setViewportSize(BELOW_COLUMN);
  await expect.poll(() => nearRows(page, s)).not.toEqual(before);

  await expect
    .poll(() => slotUnderHeldRows(page, '[data-annotation-card="ann-1"]', s.near + 1, s.near + 2))
    .toBe(true);
  await expect
    .poll(() => slotUnderHeldRows(page, '[data-annotation-card="ann-2"]', s.itemFour, s.itemFour))
    .toBe(true);
  await expect
    .poll(() => slotUnderHeldRows(page, '[data-annotation-card="ann-4"]', s.far + 2, s.far + 2))
    .toBe(true);
  // A code block's lines share one marker, so the draft is placed by its rendered text.
  await expect.poll(() => slotBetween(page, marker, "answer", "other")).toBe(true);
});

test.describe("a resize changes no stored comment and no payload", () => {
  type Flow = (page: Page, daemon: Daemon, id: string) => Promise<string>;

  const requestChanges: Flow = (page, daemon, id) =>
    openRequestChangesDialog(page).then((dialog) => submitForRevision(page, dialog, daemon, id));

  const approve: Flow = async (page, daemon, id) => {
    const guard = await openApproveGuard(page);
    await guard.getByRole("button", { name: "Approve with comments" }).click();
    const decision = async () => {
      const res = await fetch(`${daemon.url}/api/reviews/${encodeURIComponent(id)}/decision`);
      return (await res.json()) as { behavior: string; feedback?: string };
    };
    await expect.poll(async () => (await decision()).behavior).toBe("allow");
    return (await decision()).feedback ?? "";
  };

  const stored = async (daemon: Daemon, id: string) =>
    ((await daemon.getReview(id)).body?.annotations ?? []).map((a) => ({
      lines: "startLine" in a ? [a.startLine, a.endLine] : [],
      comment: a.comment,
    }));

  /** Wide enough that the TopBar keeps its send buttons inline, while the outline beside
   * the plan leaves it narrower than the column. */
  const NARROW_WITH_SEND = { width: NARROW_WIDTH_PX + 40, height: 900 };

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("caret.planView", "preview"));
  });

  /** Seeds a review on the preview and sends it through `flow`, from a plan narrowed
   * below the column when `narrowed`, returning the feedback it carried. */
  async function send(daemon: Daemon, page: Page, flow: Flow, { narrowed = false } = {}) {
    const s = await seedPreview(daemon, page, { scratch: false, preview: false });
    await expect(page.locator(PLAN_PREVIEW)).toBeVisible();
    await expect(card(page, "ann-1")).toBeVisible();
    await awaitAnnotationCount(daemon, s.id, 4);
    if (narrowed) {
      const comments = await stored(daemon, s.id);
      expect(await columnFits(page)).toBe(true);
      await page.setViewportSize(NARROW_WITH_SEND);
      await expect.poll(() => columnFits(page)).toBe(false);
      await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Request changes" })).toBeVisible();
      expect(await stored(daemon, s.id)).toEqual(comments);
    }
    return flow(page, daemon, s.id);
  }

  for (const [name, flow] of [
    ["request-changes", requestChanges],
    ["approve", approve],
  ] as const) {
    test(`the ${name} payload is the same with or without a resize`, async ({ daemon, page }) => {
      const unresized = await send(daemon, page, flow);
      const resized = await send(daemon, page, flow, { narrowed: true });
      expect(resized).toContain("tighten these two lines");
      expect(resized).toBe(unresized);
    });
  }
});

test.describe("commenting from the preview", () => {
  /** A word in the preview: its `nth` (0-based) whole-word occurrence inside the deepest
   * rendered block holding source `line`. */
  interface Word {
    text: string;
    line: number;
    nth?: number;
  }

  /** The viewport rect of `word`'s rendered characters. */
  async function wordRect(page: Page, word: Word) {
    const rect = await page.evaluate(
      ({ word, preview }) => {
        const block = [...document.querySelectorAll<HTMLElement>(`${preview} [data-source-start]`)]
          .filter(
            (b) =>
              Number(b.dataset.sourceStart) <= word.line &&
              word.line <= Number(b.dataset.sourceEnd),
          )
          .at(-1);
        if (!block) return null;
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        const pattern = new RegExp(
          `(?<![\\w])${word.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`,
          "g",
        );
        let seen = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (const m of (node.textContent ?? "").matchAll(pattern)) {
            if (seen++ !== (word.nth ?? 0)) continue;
            const range = document.createRange();
            range.setStart(node, m.index);
            range.setEnd(node, m.index + word.text.length);
            const r = range.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          }
        }
        return null;
      },
      { word, preview: PLAN_PREVIEW },
    );
    if (!rect) throw new Error(`"${word.text}" not rendered near line ${word.line}`);
    return rect;
  }

  /** A real mouse drag from `from`'s first character to `to`'s last (or to a point),
   * returning the source lines with text on the press's row and the release's, read
   * before the drag. */
  async function dragAcross(
    page: Page,
    from: Word,
    to: Word | { x: number; y: number },
  ): Promise<number[]> {
    const fromRect = await wordRect(page, from);
    const releasePoint =
      "text" in to
        ? await wordRect(page, to).then((b) => ({ x: b.right - 1, y: (b.top + b.bottom) / 2 }))
        : to;
    const pressY = (fromRect.top + fromRect.bottom) / 2;
    const ends = [...(await linesOnRow(page, pressY)), ...(await linesOnRow(page, releasePoint.y))];
    await page.mouse.move(fromRect.left + 1, pressY);
    await page.mouse.down();
    await page.mouse.move(releasePoint.x, releasePoint.y, { steps: 12 });
    await page.mouse.up();
    return ends;
  }

  /** Clicks `word`, returning the source lines with text on its row. */
  async function clickWord(page: Page, word: Word): Promise<number[]> {
    const r = await wordRect(page, word);
    const y = (r.top + r.bottom) / 2;
    const lines = await linesOnRow(page, y);
    await page.mouse.click((r.left + r.right) / 2, y);
    return lines;
  }

  const composerLabel = (page: Page) =>
    page.getByRole("dialog", { name: "Add a comment" }).locator(".label");

  const expectComposerFocused = (page: Page) =>
    expect(
      page.getByRole("dialog", { name: "Add a comment" }).getByRole("textbox", { name: "Comment" }),
    ).toBeFocused();

  const words = (line: string) => line.match(/[\w.]+/g) ?? [];
  const occurrences = (line: string, word: string) =>
    words(line).filter((w) => w.replace(/\.$/, "") === word).length;

  // submitComposer's card wait is strict, and these plans already carry cards.
  async function sendComment(page: Page, text: string) {
    const dialog = page.getByRole("dialog", { name: "Add a comment" });
    await dialog.getByRole("textbox", { name: "Comment" }).fill(text);
    await dialog.getByRole("button", { name: "Comment" }).click();
    await expect(dialog).toHaveCount(0);
  }

  async function closeComposer(page: Page) {
    const dialog = page.getByRole("dialog", { name: "Add a comment" });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }

  /** A drag from the end of stored line `near` to the start of `near + 1`, returning the
   * first and last source lines with text on the rows it crosses. */
  async function selectAcrossBreak(page: Page, s: Seeded): Promise<[number, number]> {
    const nearLine = s.lines[s.near - 1] ?? "";
    const last = (words(nearLine).at(-1) ?? "").replace(/[.,]$/, "");
    const next = (words(s.lines[s.near] ?? "")[0] ?? "").replace(/[.,]$/, "");
    const ends = await dragAcross(
      page,
      { text: last, line: s.near, nth: occurrences(nearLine, last) - 1 },
      { text: next, line: s.near, nth: occurrences(nearLine, next) },
    );
    return [Math.min(...ends), Math.max(...ends)];
  }

  test("a drag across a rumdl line break comments on every line on the rows it crosses", async ({
    daemon,
    page,
  }) => {
    const s = await seedPreview(daemon, page);
    const [start, end] = await selectAcrossBreak(page, s);
    expect(start).toBeLessThanOrEqual(s.near);
    expect(end).toBeGreaterThanOrEqual(s.near + 1);

    await expect(composerLabel(page)).toHaveText(rowLabel([start, end]));

    await sendComment(page, "across the break");
    await expect
      .poll(async () =>
        (await daemon.getReview(s.id)).body?.annotations
          ?.filter((a) => a.comment === "across the break")
          .map((a) => ("startLine" in a ? [a.startLine, a.endLine] : [])),
      )
      .toEqual([[start, end]]);
    expect((await daemon.getReview(s.id)).body?.annotations).toHaveLength(5);
  });

  test("a drag that ends over a comment slot comments through the last row of the block above it", async ({
    daemon,
    page,
  }) => {
    const s = await seedPreview(daemon, page);
    const box = await card(page, "ann-1").boundingBox();
    if (!box) throw new Error("ann-1's card is not rendered");
    const word = words(s.lines[s.near] ?? "")[0] ?? "";
    const pressed = await dragAcross(
      page,
      { text: word, line: s.near, nth: occurrences(s.lines[s.near - 1] ?? "", word) },
      { x: box.x + box.width / 2, y: box.y + 6 },
    );
    await expect(composerLabel(page)).toHaveText(rowLabel([...pressed, s.near + 2]));
  });

  test("a click on rendered text comments on every source line on its row", async ({
    daemon,
    page,
  }) => {
    const s = await seedPreview(daemon, page);
    expect(words(s.lines[s.near] ?? "")).toContain("bravo");
    const row = await clickWord(page, { text: "bravo", line: s.near });
    expect(row).toContain(s.near + 1);
    await expect(composerLabel(page)).toHaveText(rowLabel(row));
    await expectComposerFocused(page);
  });

  test("an open composer keeps its text and its rows through a resize", async ({
    daemon,
    page,
  }) => {
    const s = await seedPreview(daemon, page);
    const cited = await clickWord(page, { text: "bravo", line: s.near });
    const dialog = page.getByRole("dialog", { name: "Add a comment" });
    const textbox = dialog.getByRole("textbox", { name: "Comment" });
    await expect(textbox).toBeFocused();
    await page.keyboard.type("keep this through the resize");
    const band = page.locator(PREVIEW_DRAG);
    const heightBefore = (await band.boundingBox())?.height ?? 0;
    expect(heightBefore).toBeGreaterThan(0);

    await page.setViewportSize(BELOW_COLUMN);
    await expect.poll(async () => (await band.boundingBox())?.height ?? 0).not.toBe(heightBefore);

    await expect(dialog).toBeVisible();
    await expect(textbox).toHaveText("keep this through the resize");
    await expect(composerLabel(page)).toHaveText(rowLabel(cited));
    const bandsHeldRows = async () => {
      const box = await band.boundingBox();
      const slot = await dialog.evaluate((el) =>
        el.closest("[data-preview-slot]")?.getBoundingClientRect().toJSON(),
      );
      if (!box || !slot) return false;
      const rows = await previewRows(page);
      const held = heldBy(rows, Math.min(...cited), Math.max(...cited));
      const inBand = (r: Row) => {
        const mid = (r.top + r.bottom) / 2;
        return box.y <= mid && mid < box.y + box.height;
      };
      const next = rows.find((r) => r.top >= box.y + box.height - 1);
      return (
        held.length > 0 &&
        rows.every((r) => inBand(r) === held.includes(r)) &&
        slot.top >= box.y + box.height - 1 &&
        next !== undefined &&
        slot.bottom <= next.top + 1
      );
    };
    await expect.poll(bandsHeldRows).toBe(true);
  });

  test("a Shift drag after a closed composer selects exactly the dragged text", async ({
    daemon,
    page,
  }) => {
    const s = await seedPreview(daemon, page);
    const row = await clickWord(page, { text: "bravo", line: s.near });
    await expect(composerLabel(page)).toHaveText(rowLabel(row));
    await closeComposer(page);

    expect(s.lines[s.near]).toContain("bravo words");
    await page.keyboard.down("Shift");
    await dragAcross(
      page,
      { text: "bravo", line: s.near },
      { text: "words", line: s.near, nth: occurrences(s.lines[s.near - 1] ?? "", "words") },
    );
    await page.keyboard.up("Shift");

    await expect
      .poll(() => page.evaluate(() => String(document.getSelection())))
      .toBe("bravo words");
    await expect(page.getByRole("dialog", { name: "Add a comment" })).toHaveCount(0);
  });

  test("on a plan with a task list and a table: a click on a task and a drag across table rows comment on their lines", async ({
    daemon,
    page,
  }) => {
    const plan = [
      "# Tasks and tables",
      "- [ ] tick me first\n- [x] already done",
      "| name | value |\n| --- | --- |\n| cellone | first |\n| celltwo | second |\n| cellthree | third |",
      "A closing paragraph.",
    ].join("\n\n");
    const id = await daemon.seed({ plan });
    const lines = ((await daemon.getReview(id)).body?.currentPlan ?? "").split("\n");
    const tick = lineStarting(lines, "- [ ] tick me first");
    const row1 = lineStarting(lines, "| cellone");
    const row2 = lineStarting(lines, "| celltwo");
    await page.goto("/");
    await planSurface(page);
    await waitPastSafeModeGrace(page);
    await showPreview(page);

    await clickWord(page, { text: "tick", line: tick });
    await expect(composerLabel(page)).toHaveText(`Line ${tick}`);
    await expectComposerFocused(page);
    await closeComposer(page);

    await dragAcross(page, { text: "cellone", line: row1 }, { text: "celltwo", line: row2 });
    await expect(composerLabel(page)).toHaveText(`Lines ${row1}–${row2}`);
  });

  test("a comment beside a fenced block keeps its code panel, and one on a wrapping table row opens between the rows", async ({
    daemon,
    page,
  }) => {
    const wraps = "a long description that wraps over several rows of its cell ".repeat(4).trim();
    const plan = [
      "# Code and tables",
      "1. Edit foo:\n\n   ```ts\n   const x = 1;\n   ```",
      `| file | note |\n| --- | --- |\n| first.ts | ${wraps} |\n| second.ts | ${wraps} |`,
      "A closing paragraph.",
    ].join("\n\n");
    const id = await daemon.seed({ plan });
    const lines = ((await daemon.getReview(id)).body?.currentPlan ?? "").split("\n");
    await page.goto("/");
    await planSurface(page);
    await waitPastSafeModeGrace(page);
    await showPreview(page);
    const composer = page.getByRole("dialog", { name: "Add a comment" });

    await clickWord(page, { text: "Edit", line: lineStarting(lines, "1. Edit foo:") });
    await expect(composer).toBeVisible();
    await expect(page.locator(`${PLAN_PREVIEW} [data-source-code] + pre`)).toHaveCount(1);
    await closeComposer(page);

    await clickWord(page, { text: "first", line: lineStarting(lines, "| first.ts") });
    await expect(composer).toBeVisible();
    const box = async (selector: string) =>
      (await page.locator(selector).first().boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
    const between = async () => {
      const [first, second, at] = await Promise.all([
        box(`${PLAN_PREVIEW} tbody tr:has-text("first.ts")`),
        box(`${PLAN_PREVIEW} tbody tr:has-text("second.ts")`),
        composer.boundingBox(),
      ]);
      return at !== null && at.y >= first.y + first.height - 1 && second.y >= at.y + at.height - 1;
    };
    await expect.poll(between).toBe(true);
    const [head, cell] = await Promise.all([
      box(`${PLAN_PREVIEW} thead th:nth-child(2)`),
      box(`${PLAN_PREVIEW} tbody tr:has-text("second.ts") td:nth-child(2)`),
    ]);
    expect(Math.abs(head.x - cell.x)).toBeLessThan(1);
  });

  test("selections across blocks and across code rows comment on the lines they span", async ({
    daemon,
    page,
  }) => {
    const s = await seedPreview(daemon, page);
    const itemOne = lineStarting(s.lines, "- item one");

    const ends = await dragAcross(
      page,
      { text: "words.", line: s.near + 2 },
      { text: "one", line: itemOne },
    );
    expect(Math.max(...ends)).toBe(itemOne);
    await expect(composerLabel(page)).toHaveText(rowLabel(ends));
    await expectComposerFocused(page);
    await closeComposer(page);

    await expect(page.locator(`${PLAN_PREVIEW} pre code span`).first()).toBeAttached();
    await dragAcross(page, { text: "42", line: s.code }, { text: "other", line: s.code + 1 });
    await expect(composerLabel(page)).toHaveText(`Lines ${s.code}–${s.code + 1}`);
  });

  test("a comment made in either view shows on the same lines in the other, with identical feedback", async ({
    daemon,
    page,
  }) => {
    const s = await seedPreview(daemon, page);
    const notes = async () =>
      (await daemon.getReview(s.id)).body?.annotations
        ?.filter((a) => a.comment === "same note")
        .map((a) => ({ id: a.id, lines: "startLine" in a ? [a.startLine, a.endLine] : [] }));

    const [start, end] = await selectAcrossBreak(page, s);
    await sendComment(page, "same note");
    await expect.poll(notes).toHaveLength(1);
    const [fromPreview] = (await notes()) ?? [];
    expect(fromPreview?.lines).toEqual([start, end]);

    await sourceToggle(page).click();
    await expect(page.locator(PLAN_PREVIEW)).toHaveCount(0);
    await expect(card(page, fromPreview?.id ?? "")).toBeVisible();
    expect((await notes())?.[0]).toEqual(fromPreview);

    await selectGutterRange(page, start, end);
    await (await revealGutterPlus(page, end)).click();
    await expect(composerLabel(page)).toHaveText(rowLabel([start, end]));
    await sendComment(page, "same note");
    await expect.poll(notes).toHaveLength(2);
    const fromSource = (await notes())?.find((n) => n.id !== fromPreview?.id);
    expect(fromSource?.lines).toEqual([start, end]);

    await showPreview(page);
    const slotOf = (id: string) =>
      page.evaluate(
        (id) =>
          document
            .querySelector(`[data-annotation-card="${id}"]`)
            ?.closest<HTMLElement>("[data-preview-slot]")?.dataset.previewSlot ?? null,
        id,
      );
    await expect.poll(() => slotOf(fromPreview?.id ?? "")).toBe(String(end));
    await expect.poll(() => slotOf(fromSource?.id ?? "")).toBe(String(end));
    await card(page, fromSource?.id ?? "").hover();
    await expect.poll(() => highlighted(page)).toBe(joinLines(s.lines, start, end));

    const feedback = await submitForRevision(
      page,
      await openRequestChangesDialog(page),
      daemon,
      s.id,
    );
    const entries = [
      ...feedback.matchAll(
        new RegExp(`\\d+\\. (Lines ${start}-${end}:\\n[\\s\\S]*?same note)`, "g"),
      ),
    ].map((m) => m[1]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toContain(">");
    expect(entries[1]).toBe(entries[0]);
  });

  test.describe("from the keyboard", () => {
    // A drag aims at where the cursor band comes to rest, so it lands rather than glides.
    test.use({ reducedMotion: "reduce" });

    type Span = { top: number; bottom: number };

    /** The viewport span of the first box `selector` matches, or null when none renders. */
    const spanOf = (page: Page, selector: string): Promise<Span | null> =>
      page.evaluate((selector) => {
        const r = document.querySelector(selector)?.getBoundingClientRect();
        return r ? { top: r.top, bottom: r.bottom } : null;
      }, selector);

    /** The rows' band: the visual selection's in visual mode, a composer's while it drafts. */
    const selectedBand = (page: Page) => spanOf(page, PREVIEW_DRAG);

    const plusButton = (page: Page) =>
      page.locator(PLAN_SURFACE).getByRole("button", { name: "Add a comment" });

    /** Whether `outer` runs from `inner`'s top, or `top`, to its bottom, to the pixel. */
    const spans = (outer: Span | null, inner: Span, top = inner.top) =>
      outer !== null && Math.abs(outer.top - top) < 1 && Math.abs(outer.bottom - inner.bottom) < 1;

    /** Whether the selection's band covers exactly the cursor band's rows, from `top`. */
    async function bandsTheCursor(page: Page, top?: number): Promise<boolean> {
      const cursor = await bandBox(page);
      return spans(
        await selectedBand(page),
        { top: cursor.y, bottom: cursor.y + cursor.height },
        top,
      );
    }

    /** `g g j`: the cursor band on NEAR's first visual line. */
    async function cursorToNear(page: Page, s: Seeded) {
      await page.keyboard.press("g");
      await page.keyboard.press("g");
      await expect(previewCursor(page)).toHaveAttribute("data-line", "1");
      await page.keyboard.press("j");
      await expect(previewCursor(page)).toHaveAttribute("data-line", String(s.near));
    }

    /** Seeds the preview, then `g g j V`: visual mode anchored on NEAR's first visual
     * line. */
    async function visualAtNear(daemon: Daemon, page: Page): Promise<Seeded> {
      const s = await seedPreview(daemon, page);
      await cursorToNear(page, s);
      await page.keyboard.press("V");
      await expect.poll(() => bandsTheCursor(page)).toBe(true);
      return s;
    }

    async function bandBox(page: Page) {
      const box = await previewCursor(page).boundingBox();
      if (!box) throw new Error("the cursor band is not rendered");
      return box;
    }

    /** Drag from "Nearby" to 2px inside `box`'s right edge at its middle. */
    const dragToBandEnd = (
      page: Page,
      s: Seeded,
      box: { x: number; y: number; width: number; height: number },
    ) =>
      dragAcross(
        page,
        { text: "Nearby", line: s.near },
        { x: box.x + box.width - 2, y: box.y + box.height / 2 },
      );

    const hint = (page: Page) => page.locator(".visual-hint");

    test("c comments on the lines the cursor's visual line covers, as a drag across that line does", async ({
      daemon,
      page,
    }) => {
      const s = await seedPreview(daemon, page);
      await cursorToNear(page, s);
      await page.keyboard.press("c");
      await expect(composerLabel(page)).toHaveText(/^Lines? /);
      const label = await composerLabel(page).textContent();
      await closeComposer(page);

      await dragToBandEnd(page, s, await bandBox(page));
      await expect(composerLabel(page)).toHaveText(label ?? "");
    });

    test("a mouse comment opened in visual mode bands its composer's rows instead of the selection", async ({
      daemon,
      page,
    }) => {
      const s = await visualAtNear(daemon, page);
      const selected = await selectedBand(page);
      if (!selected) throw new Error("the selection's band did not render");

      await clickWord(page, { text: "four", line: s.itemFour });
      await expect(composerLabel(page)).toHaveText(rowLabel([s.itemFour]));
      await page.mouse.move(1, 1);

      await expect(page.locator(PREVIEW_DRAG)).toHaveCount(1);
      const four = await wordRect(page, { text: "four", line: s.itemFour });
      const band = await selectedBand(page);
      expect(band !== null && band.top <= four.top && four.bottom <= band.bottom).toBe(true);
      expect(band?.top).toBeGreaterThan(selected.bottom);
    });

    test("V and j band the rows from the anchor's to the cursor's, with the bar beside them and the + on the cursor's row, and c comments on what a drag over them does", async ({
      daemon,
      page,
    }) => {
      const s = await visualAtNear(daemon, page);
      await expect(hint(page)).toBeVisible();
      const first = (await bandBox(page)).y;

      await page.keyboard.press("j");
      await expect.poll(async () => (await bandBox(page)).y).toBeGreaterThan(first);
      await expect.poll(() => bandsTheCursor(page, first)).toBe(true);
      const band = await selectedBand(page);
      const bar = await spanOf(page, PREVIEW_DRAG_BAR);
      if (!band || !bar) throw new Error("the selection's band or bar did not render");
      expect(bar.top >= band.top && bar.bottom <= band.bottom).toBe(true);
      expect(bar.bottom - bar.top).toBeGreaterThan((band.bottom - band.top) / 2);
      const cursor = await bandBox(page);
      const plus = await plusButton(page).boundingBox();
      const plusMid = (plus?.y ?? 0) + (plus?.height ?? 0) / 2;
      expect(cursor.y <= plusMid && plusMid < cursor.y + cursor.height).toBe(true);

      const box = await bandBox(page);
      await page.keyboard.press("c");
      await expect(composerLabel(page)).toHaveText(/^Lines? /);
      const label = (await composerLabel(page).textContent()) ?? "";
      await expect(hint(page)).toHaveCount(0);

      await closeComposer(page);
      await dragToBandEnd(page, s, box);
      await expect(composerLabel(page)).toHaveText(label);

      await sendComment(page, "from the keys");
      const [start, end = start] = (label.match(/\d+/g) ?? []).map(Number);
      await expect
        .poll(async () =>
          (await daemon.getReview(s.id)).body?.annotations
            ?.filter((a) => a.comment === "from the keys")
            .map((a) => ("startLine" in a ? [a.startLine, a.endLine] : [])),
        )
        .toEqual([[start, end]]);
    });

    test("Esc and a second V exit visual mode on the preview", async ({ daemon, page }) => {
      const s = await visualAtNear(daemon, page);

      await page.keyboard.press("Escape");
      await expect(page.locator(PREVIEW_DRAG)).toHaveCount(0);
      await expect(hint(page)).toHaveCount(0);
      await expect(previewCursor(page)).toHaveAttribute("data-line", String(s.near));

      await page.keyboard.press("V");
      await expect.poll(() => bandsTheCursor(page)).toBe(true);
      await page.keyboard.press("V");
      await expect(page.locator(PREVIEW_DRAG)).toHaveCount(0);
    });

    test("in visual mode the + comments on the selection, as c does", async ({ daemon, page }) => {
      const s = await visualAtNear(daemon, page);
      await page.keyboard.press("j");
      await page.keyboard.press("c");
      await expect(composerLabel(page)).toHaveText(/^Lines? /);
      const label = (await composerLabel(page).textContent()) ?? "";
      await closeComposer(page);

      await cursorToNear(page, s);
      await page.keyboard.press("V");
      await page.keyboard.press("j");
      await page.mouse.move(1, 1);
      await plusButton(page).click();

      await expect(composerLabel(page)).toHaveText(label);
      await expect(page.locator(".visual-hint")).toHaveCount(0);
    });
  });
});
