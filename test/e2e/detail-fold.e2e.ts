// A plan's working detail, folded under its control. What needs a real browser: that the
// folded rows take no room in the source view's grid and the preview, that a jump measures
// its target after the fold opens, that the control stands under the italic line on both
// surfaces with a press area a finger can hit, and that the choice outlives a reload. Where
// a plan marks its detail and what the control counts are unit-tested in
// ui/src/lib/detailFold.test.ts, and the wiring in ui/src/components/DiffPlanView.test.ts.

import type { Locator, Page } from "@playwright/test";

import { commentNavigator, commentTally, rows, sourceToggle } from "@test/e2e/support/chrome.ts";
import { expectCursorLine, press, previewCursor } from "@test/e2e/support/cursor.ts";
import { assertResolved, openApproveGuard } from "@test/e2e/support/decision.ts";
import { type Daemon, expect, test, waitPastSafeModeGrace } from "@test/e2e/support/fixtures.ts";
import {
  awaitPlanReadyForKeys,
  PLAN_PREVIEW,
  PLAN_SURFACE,
  planSurface,
} from "@test/e2e/support/source-view.ts";

const FIRST_PART = ["# Widget cache rollout", "Turn the cache on for one region, then the rest."];
// Long enough that the daemon's reflow wraps it over two source lines.
const MARK = [
  "---",
  "*Everything below is the working detail for whoever builds this. Open a step only where you want to go deeper.*",
];
const filler = (name: string) =>
  Array.from({ length: 12 }, (_, i) => `${name} step ${i + 1} writes one batch and checks it.`);
const DETAIL = [
  "## Warm the cache",
  ...filler("Warming"),
  "```ts\nconst batchSize: number = 500;\n```",
  "## Move the readers",
  ...filler("Moving"),
  "The marmalade flag comes off last.",
];
const PLAN = `${[...FIRST_PART, ...MARK, ...DETAIL].join("\n\n")}\n`;

const control = (page: Page) => page.getByRole("button", { name: /^(Show|Hide) detail$/ });
const closed = (page: Page) => page.getByRole("button", { name: "Show detail" });
const opened = (page: Page) => page.getByRole("button", { name: "Hide detail" });
const mark = (page: Page) => page.getByText("Everything below is the working detail");
// By substring: the source view's row holds its "## " too.
const heading = (page: Page, name: string) => page.locator(PLAN_SURFACE).getByText(name).last();

type View = "preview" | "source";

async function openMarked(
  page: Page,
  daemon: Daemon,
  view: View,
  draft?: Parameters<Daemon["putDraft"]>[1],
): Promise<string> {
  const id = await daemon.seed({ plan: PLAN });
  if (draft) await daemon.putDraft(id, draft);
  await page.goto("/");
  await awaitPlanReadyForKeys(page);
  if (view === "preview") {
    await sourceToggle(page).click();
    await expect(page.locator(PLAN_PREVIEW)).toBeVisible();
  }
  await expect(control(page)).toBeVisible();
  return id;
}

/** The 1-based line of the stored plan, which the daemon reflows, that holds `text`. */
async function planLine(daemon: Daemon, id: string, text: string): Promise<number> {
  const plan = (await daemon.getReview(id)).body?.currentPlan ?? "";
  return plan.split("\n").findIndex((line) => line.includes(text)) + 1;
}

/** How far the control's box sits below the italic line's, in px; null while either has no
 * box. */
const gapUnderMark = (page: Page) =>
  Promise.all([mark(page).last().boundingBox(), control(page).boundingBox()]).then(
    ([markBox, controlBox]) =>
      markBox && controlBox ? controlBox.y - (markBox.y + markBox.height) : null,
  );

/** Scrolls `locator` to the pane's foot, and returns how far down the screen its middle
 * comes to rest, in px: three reads alike, so never a place it was passing. */
async function restAtFoot(locator: Locator): Promise<number> {
  await locator.evaluate((el) => el.scrollIntoView({ block: "end", behavior: "instant" }));

  const reads: (number | null)[] = [];
  await expect
    .poll(async () => {
      const box = await locator.boundingBox();
      reads.push(box && box.y + box.height / 2);
      const lastThree = reads.slice(-3);
      return (
        lastThree.length === 3 &&
        lastThree[0] !== null &&
        lastThree.every((y) => y === lastThree[0])
      );
    })
    .toBe(true);
  return reads.at(-1) ?? Number.NaN;
}

const planHeight = (page: Page) => page.locator(PLAN_SURFACE).evaluate((el) => el.scrollHeight);

/** Whether `name`'s heading rests inside the plan pane. */
async function expectInPane(page: Page, name: string): Promise<void> {
  await expect(heading(page, name)).toBeInViewport();
}

for (const view of ["preview", "source"] as const) {
  test(`the ${view} opens on the first part, and f or a click opens the rest`, async ({
    daemon,
    page,
  }) => {
    await openMarked(page, daemon, view);
    await expect(closed(page)).toBeVisible();
    await expect(heading(page, "Warm the cache")).toBeHidden();
    // Under the italic line, before the next row would start.
    await expect.poll(() => gapUnderMark(page)).toBeGreaterThanOrEqual(-1);
    await expect.poll(() => gapUnderMark(page)).toBeLessThan(40);
    const folded = await planHeight(page);

    await press(page, "f");
    await expect(opened(page)).toBeVisible();
    await expect(heading(page, "Warm the cache")).toBeVisible();
    await expect.poll(() => planHeight(page)).toBeGreaterThan(folded + 400);

    await opened(page).click();
    await expect(closed(page)).toBeVisible();
    await expect(heading(page, "Warm the cache")).toBeHidden();
    await expect.poll(() => planHeight(page)).toBe(folded);
  });

  test(`a jump into the closed fold lands on its line in the ${view}`, async ({ daemon, page }) => {
    await openMarked(page, daemon, view);
    await page.getByRole("option", { name: "Move the readers" }).click();
    await expect(opened(page)).toHaveCount(1);
    await expectInPane(page, "Move the readers");

    await press(page, "f");
    await expect(closed(page)).toBeInViewport();
    await press(page, "/");
    await page.getByRole("textbox", { name: "Search plan" }).pressSequentially("marmalade");
    await expect(closed(page)).toBeVisible();
    await press(page, "Enter");
    await expect(opened(page)).toHaveCount(1);
    await expect(page.getByText("The marmalade flag comes off last.").last()).toBeInViewport();
  });

  test(`the cursor stops at the closed fold in the ${view}, and ]] goes past it`, async ({
    daemon,
    page,
  }) => {
    const id = await openMarked(page, daemon, view);
    await press(page, "G", "j", "j");
    await expect(closed(page)).toBeVisible();
    const cursor = view === "preview" ? previewCursor(page) : null;
    if (cursor) await expect(cursor).toBeInViewport();
    else await expectCursorLine(page, await planLine(daemon, id, "deeper.*"));

    await press(page, "]", "]");
    await expect(opened(page)).toBeVisible();
    await expectInPane(page, "Warm the cache");
  });
}

test("the control counts what is inside, and the navigator opens it", async ({ daemon, page }) => {
  const id = await daemon.seed({ plan: PLAN });
  const line = await planLine(daemon, id, "marmalade");
  await daemon.putDraft(id, {
    annotations: [{ id: "a1", startLine: line, endLine: line, comment: "Why last?" }],
    composerScratches: [{ startLine: line - 2, endLine: line - 2, text: "half a thought" }],
  });
  await page.goto("/");
  await awaitPlanReadyForKeys(page);
  await expect(closed(page)).toHaveAccessibleDescription(
    /^2 sections, \d+ lines, 1 comment, 1 unsent$/,
  );

  await commentTally(page).click();
  await rows(commentNavigator(page)).filter({ hasText: "Why last?" }).click();
  await expect(opened(page)).toHaveCount(1);
  await expect(page.locator("[data-annotation-card='a1']")).toBeInViewport();
});

test("the choice holds across a reload and a new version, which says what changed", async ({
  daemon,
  page,
}) => {
  const id = await daemon.seed({ plan: `${FIRST_PART.join("\n\n")}\n` });
  await page.goto("/");
  await awaitPlanReadyForKeys(page);
  await expect(control(page)).toHaveCount(0);

  await daemon.addVersion(id, PLAN);
  await expect(closed(page)).toHaveAccessibleDescription(/, new since v1$/);

  await press(page, "f");
  await page.reload();
  await expect(opened(page)).toBeVisible();

  await daemon.addVersion(id, PLAN.replace("one batch", "two batches"));
  await expect(opened(page)).toHaveAccessibleDescription(/, edited since v2$/);
});

test("a link to a heading inside opens the fold on it", async ({ daemon, page }) => {
  await daemon.seed({ plan: PLAN });
  await page.goto("/?heading=move-the-readers");
  await planSurface(page);
  await expect(opened(page)).toHaveCount(1);
  await expectInPane(page, "Move the readers");
});

test("a plan approves while its detail is folded", async ({ daemon, page }) => {
  const id = await openMarked(page, daemon, "preview");
  await expect(closed(page)).toBeVisible();
  const guard = await openApproveGuard(page);
  await guard.getByRole("button", { name: "Approve", exact: true }).click();
  await assertResolved(daemon, page, id);
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 382, height: 580 } });

  for (const view of ["preview", "source"] as const) {
    test(`a tap on the control opens the ${view}'s detail`, async ({ daemon, page }) => {
      await openMarked(page, daemon, view);
      await waitPastSafeModeGrace(page);
      await expect
        .poll(async () => {
          const box = await closed(page).boundingBox();
          return (
            box && {
              tallEnough: box.height >= 24,
              insideLeft: box.x >= 0,
              insideRight: box.x + box.width <= 382,
            }
          );
        })
        .toEqual({ tallEnough: true, insideLeft: true, insideRight: true });

      await closed(page).tap();
      await expect(opened(page)).toBeVisible();
      await expect(heading(page, "Warm the cache")).toBeVisible();
    });
  }

  test("a tap opens and closes the source view's detail where the drag hint sits", async ({
    daemon,
    page,
  }) => {
    const firstPart = [...FIRST_PART, ...filler("Planning")];
    await daemon.seed({ plan: `${[...firstPart, ...MARK, ...DETAIL].join("\n\n")}\n` });
    await page.goto("/");
    await awaitPlanReadyForKeys(page);
    await waitPastSafeModeGrace(page);
    const tappedY = await restAtFoot(closed(page));

    await closed(page).tap();
    await expect(opened(page)).toBeVisible();

    // The open fold lets the hint show, which proves the tap landed on its place.
    const hint = page.getByText("Drag across lines to comment on a range");
    await expect
      .poll(async () => {
        const box = await hint.boundingBox();
        return box && box.y <= tappedY && tappedY <= box.y + box.height;
      })
      .toBe(true);

    // A raw touch: `tap()` would first scroll the control clear of the hint over it.
    await page.touchscreen.tap(382 / 2, await restAtFoot(opened(page)));
    await expect(closed(page)).toBeVisible();
  });
});
