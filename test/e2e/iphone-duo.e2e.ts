// The iPhone Duo, a folding phone: the review page on its outer and inner screens, and
// through a fold. It needs a real browser for touch, layout at the Duo's own sizes, focus,
// and a plan that rewraps as the window changes under it. ui/src/lib/duo.test.ts holds the
// pure half: which device counts as a Duo, and that the Duo's styles reach no other.
// narrow-regression.e2e.ts holds the layout any other phone takes at the same size.

import type { Locator, Page, ViewportSize } from "@playwright/test";

import { commentTally } from "@test/e2e/support/chrome.ts";
import { makeProject } from "@test/e2e/support/file-refs.ts";
import {
  type Daemon,
  expect,
  test,
  untilStill,
  waitPastSafeModeGrace,
} from "@test/e2e/support/fixtures.ts";
import {
  columnRight,
  edges,
  expectJoined,
  expectOver,
  HELD_GLASS,
  lineBox,
  planBox,
} from "@test/e2e/support/glass.ts";
import { BIG_PNG } from "@test/e2e/support/images.ts";
import {
  PLAN_PREVIEW,
  PLAN_SURFACE,
  pastScrollSettle,
  planSurface,
} from "@test/e2e/support/source-view.ts";
import { finger } from "@test/e2e/support/touch.ts";
import { DUO_SCREEN, DUO_WIDE_PX } from "@ui/src/lib/layout.ts";
import { APPROVE_VARIANTS } from "@/adapters/opencode/approve.ts";

// What Safari leaves the page in each pose, with two tabs open.
const CLOSED = { width: 382, height: 580 };
const CLOSED_SIDEWAYS = { width: 594, height: 368 };
const OPEN = { width: 669, height: 819 };
const OPEN_SIDEWAYS = { width: DUO_WIDE_PX, height: 537 };
const POSES = { CLOSED, CLOSED_SIDEWAYS, OPEN, OPEN_SIDEWAYS };
// Half the open screen, beside another app.
const SPLIT_VIEW = { width: 385, height: 819 };

// The home bar Safari draws over the page's foot while the phone is open.
const HOME_BAR = { inset: 34, clear: 14, width: 250 };

test.use({ hasTouch: true, isMobile: true, viewport: CLOSED, screen: DUO_SCREEN });

// Every section's text wraps at the open screen's width and over many more rows at the closed
// one's, so a fold moves all that follows it.
const PROSE = "The cache keeps each plan it has rendered until the plan or its theme changes. ";
const PLAN = [
  "# Plan",
  ...Array.from({ length: 9 }, (_, i) => `## Section ${i + 1}\n\n${PROSE.repeat(8).trim()}`),
  "",
].join("\n\n");

const LATE_PICTURE = "https://assets.test/late.png";

async function openPlan(daemon: Daemon, page: Page, plan = PLAN, cwd?: string): Promise<void> {
  await daemon.seed({ plan, ...(cwd === undefined ? {} : { cwd }) });
  await page.goto("/");
  await planSurface(page);
  await waitPastSafeModeGrace(page);
}

// Long enough that the bottom bar cuts its middle.
const LONG_CWD = "/tmp/caret-e2e/worktrees/a-project-with-a-long-name/a-branch-with-a-long-name";

/** Open {@link PLAN}, under a longer title, with `count` saved comments, one a line from the
 * top. */
async function openCommentedPlan(daemon: Daemon, page: Page, count: number): Promise<void> {
  const plan = PLAN.replace("# Plan", "# A plan with a long name");
  const id = await daemon.seed({ plan, cwd: LONG_CWD });
  await daemon.putDraft(id, {
    annotations: Array.from({ length: count }, (_, i) => ({
      id: `ann-${i}`,
      startLine: i + 1,
      endLine: i + 1,
      comment: "Why?",
    })),
  });
  await page.goto("/");
  await planSurface(page);
  await expect(commentTally(page)).toHaveAccessibleName(new RegExp(`^${count} `));
  await waitPastSafeModeGrace(page);
}

const showPreview = async (page: Page) => {
  await page.getByRole("button", { name: "Source" }).tap();
  await expect(page.locator(PLAN_PREVIEW)).toBeVisible();
};

const approve = (page: Page) => page.getByRole("button", { name: "Approve", exact: true });
const requestChanges = (page: Page) => page.getByRole("button", { name: /^Request changes/ });
const moreActions = (page: Page) => page.getByRole("button", { name: /^More actions/ });
const outlineKey = (page: Page) =>
  page.locator(".plan-header").getByRole("button", { name: "Outline" });
const composer = (page: Page) => page.getByRole("dialog", { name: "Add a comment" });

const VIEWS = ["preview", "source"] as const;
type View = (typeof VIEWS)[number];

const readingLine = (page: Page) => page.locator("[data-reading-line]");
const selection = (page: Page) => page.getByRole("group", { name: "Selected lines" });

async function openIn(view: View, daemon: Daemon, page: Page, plan = PLAN): Promise<void> {
  await openPlan(daemon, page, plan);
  if (view === "preview") await showPreview(page);
  await expect(readingLine(page)).toBeVisible();
}

const middle = (box: { y: number; height: number }) => box.y + box.height / 2;

/** How far the line's middle stands from `text`'s, once both are still. */
async function lineOffBy(page: Page, text: Locator): Promise<number> {
  const gap = async () =>
    middle((await readingLine(page).boundingBox())!) - middle((await text.boundingBox())!);
  return Math.abs(await untilStill(gap));
}

/** Where a finger can press `text` itself. */
async function pressPoint(text: Locator): Promise<{ x: number; y: number }> {
  const box = (await text.boundingBox())!;
  return { x: box.x + Math.min(box.width, 120) / 2, y: middle(box) };
}

/** Safari moves the plan's text when something above it changes height; Chromium scrolls to
 * hide it unless told not to. */
const anchorNothing = (page: Page) =>
  page.addStyleTag({ content: "* { overflow-anchor: none !important; }" });

const inPlan = (page: Page, text: string | RegExp) =>
  page.locator(PLAN_SURFACE).getByText(text).first();
/** A section's heading, which the source view draws with its marker. */
const sectionHeading = (page: Page, n: number) => inPlan(page, new RegExp(`^(## )?Section ${n}$`));

/** Pick a section in the outline's float, and wait for the line to reach its heading. */
async function goToSection(page: Page, n: number): Promise<Locator> {
  await outlineKey(page).tap();
  await page.getByRole("option", { name: new RegExp(`^Section ${n}`) }).tap();
  const heading = sectionHeading(page, n);
  await expect.poll(() => lineOffBy(page, heading)).toBeLessThan(12);
  return heading;
}

/** Swipe up from `from`, then tap `target` during a coast like Safari's, which writes over every
 * scroll until the plan can't scroll. */
async function tapDuringCoast(page: Page, from: Locator, target: Locator): Promise<void> {
  // A coast sends no scrollend until it stops, but each of this one's writes would.
  await page.evaluate(() =>
    addEventListener("scrollend", (event) => event.stopImmediatePropagation(), true),
  );
  const { x, y } = await pressPoint(from);
  const hand = await finger(page);
  // A tap that stops Chromium's own fling may never reach the page.
  await hand.drag({ x, y }, { x, y: y - 100 });
  const at = await pressPoint(target);
  await page.locator(PLAN_SURFACE).evaluate((el) => {
    let top = el.scrollTop;
    const coast = () => {
      if (getComputedStyle(el).overflowY === "hidden") return;
      top += 4;
      el.scrollTop = top;
      requestAnimationFrame(coast);
    };
    coast();
  });
  await hand.tap(at);
}

const scrolled = (page: Page) => page.locator(PLAN_SURFACE).evaluate((el) => el.scrollTop);

/** Fold or unfold through `sizes`, and check `text` stays the current line. */
async function expectLineHeld(
  page: Page,
  text: Locator,
  sizes: readonly ViewportSize[],
): Promise<void> {
  for (const size of sizes) {
    await page.setViewportSize(size);
    await expect
      .poll(() => lineOffBy(page, text), { message: `lost at ${size.width}px` })
      .toBeLessThan(12);
    const plan = (await page.locator(PLAN_SURFACE).boundingBox())!;
    const line = (await readingLine(page).boundingBox())!;
    expect((middle(line) - plan.y) / plan.height).toBeCloseTo(0.4, 1);
  }
}

for (const [pose, size] of Object.entries(POSES)) {
  test(`the decision stands at the foot of the screen, ${pose}`, async ({ daemon, page }) => {
    await openPlan(daemon, page);
    await page.setViewportSize(size);

    for (const key of [moreActions(page), requestChanges(page), approve(page)]) {
      await expect(key).toBeVisible();
      await expect
        .poll(async () => (await key.boundingBox())!.y, { message: "the key is out of reach" })
        .toBeGreaterThan(size.height - 80);
      const box = (await key.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    }

    await requestChanges(page).tap();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).tap();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // The rest of the verdicts are one tap further.
    await moreActions(page).tap();
    await expect(page.getByRole("menuitem", { name: "Reject" })).toBeVisible();
    await expect(page.locator(".overflow-approve").first()).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Request changes/ })).toHaveCount(0);
    await expect
      .poll(async () => (await page.getByRole("menu").boundingBox())!.x, {
        message: "the menu touches the screen's edge",
      })
      .toBeGreaterThanOrEqual(4);
  });

  // After a turn, Safari draws an element pinned to the window where the old width put it,
  // while its box reads right. Chromium doesn't, so this holds what keeps Safari right.
  test(`the verdicts are laid out in the page, not pinned to the window, ${pose}`, async ({
    daemon,
    page,
  }) => {
    await openPlan(daemon, page);
    await page.setViewportSize(size);

    const pinned = await approve(page).evaluate((el) => {
      const up: Element[] = [];
      for (let at: Element | null = el; at; at = at.parentElement) up.push(at);
      return up.filter((at) => getComputedStyle(at).position === "fixed").map((at) => at.className);
    });
    expect(pinned).toEqual([]);
  });

  test(`a finger has room on every key of the bottom bar, ${pose}`, async ({ daemon, page }) => {
    await openPlan(daemon, page);
    await page.setViewportSize(size);

    // What a press at each key's middle, 21px above and below it, lands on.
    for (const key of [moreActions(page), requestChanges(page), approve(page)]) {
      await expect
        .poll(() =>
          key.evaluate((el) => {
            const { left, width, top, height } = el.getBoundingClientRect();
            return [-21, 0, 21].map((dy) =>
              el.contains(document.elementFromPoint(left + width / 2, top + height / 2 + dy)),
            );
          }),
        )
        .toEqual([true, true, true]);
    }
  });

  test(`a tap opens the outline and raises no keyboard, ${pose}`, async ({ daemon, page }) => {
    await openPlan(daemon, page);
    await page.setViewportSize(size);

    if (size === OPEN_SIDEWAYS) {
      await expect(page.getByRole("complementary", { name: "Outline" })).toBeVisible();
    } else {
      // The shortcut that opens the float, not the one that shows the column.
      await expect(outlineKey(page)).toHaveAttribute("aria-keyshortcuts", "\\");
      await outlineKey(page).tap();
    }
    const row = page.getByRole("option").last();
    await expect(row).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.matches("input, textarea")))
      .toBe(false);
    const list = (await page.getByRole("listbox").boundingBox())!;
    expect(list.y + list.height).toBeLessThanOrEqual(size.height);

    const surface = page.locator(PLAN_SURFACE);
    await row.scrollIntoViewIfNeeded();
    await row.tap();
    await expect.poll(() => surface.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  });
}

/** What is wrong with the row the verdicts stand in: what overlaps, is cut off, or can't be
 * pressed over its whole width and the bar's height. */
const rowFaults = (page: Page) =>
  page.evaluate(() => {
    const row = [
      ...document.querySelectorAll<HTMLElement>(
        ".status-bar :is(button, .conn), .topbar .actions button",
      ),
      // Closed and sideways, the top bar's keys stand in the same row.
      ...document.querySelectorAll<HTMLElement>(".topbar :is(.lead, .bell-slot) button"),
    ].filter((el) => el.checkVisibility());
    const name = (el: HTMLElement) => el.getAttribute("aria-label") ?? el.textContent.trim();
    const faults: string[] = [];

    row.forEach((a, i) => {
      const box = a.getBoundingClientRect();
      if (box.left < 0 || box.right > innerWidth) faults.push(`${name(a)} leaves the screen`);
      for (const b of row.slice(i + 1)) {
        const other = b.getBoundingClientRect();
        const apart =
          box.right <= other.left ||
          other.right <= box.left ||
          box.bottom <= other.top ||
          other.bottom <= box.top;
        if (!apart) faults.push(`${name(a)} overlaps ${name(b)}`);
      }
    });

    // The verdicts' tray is wider than its keys.
    const tray = document.querySelector(".topbar .actions")!.getBoundingClientRect();
    const path = document.querySelector<HTMLElement>(".status-bar .cwd")!;
    if (path.checkVisibility() && path.getBoundingClientRect().right > tray.left - 8)
      faults.push("the path meets the verdicts");

    for (const key of document.querySelectorAll<HTMLElement>(".topbar .actions button")) {
      if (!key.checkVisibility()) continue;
      const box = key.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(key);
      const ink = text.getBoundingClientRect();
      if (
        ink.left < box.left ||
        ink.right > box.right ||
        ink.top < box.top ||
        ink.bottom > box.bottom
      )
        faults.push(`${name(key)} is cut off`);
      for (const x of [box.left + 3, box.left + box.width / 2, box.right - 3])
        for (const dy of [-21, 0, 21])
          if (!key.contains(document.elementFromPoint(x, box.top + box.height / 2 + dy)))
            faults.push(`${name(key)} can't be pressed at ${Math.round(x)}, ${dy}`);
    }
    return faults;
  });

const APPROVALS = [
  { mode: "default", label: "Approve", comments: 0 },
  { mode: "default", label: "Approve", comments: 12 },
  { mode: "acceptEdits", label: "Approve & accept edits", comments: 0 },
  { mode: "acceptEdits", label: "Approve & accept edits", comments: 12 },
  { mode: "auto", label: "Approve & auto mode", comments: 12 },
];
for (const { mode, label, comments } of APPROVALS) {
  test(`every way to approve shows whole and covers nothing, ${mode} with ${comments} comments`, async ({
    daemon,
    page,
  }) => {
    await page.addInitScript((id) => localStorage.setItem("caret.approveMode", id), mode);
    await openCommentedPlan(daemon, page, comments);
    // Closed and sideways, the switcher between waiting plans shares the row too.
    await daemon.seed({ plan: "# Another plan with a long name\n" });
    await expect(page.getByRole("button", { name: "Switch review" })).toBeVisible();
    const key = page.getByRole("button", { name: label, exact: true });
    const check = async (state: string) => {
      for (const [pose, size] of Object.entries({ ...POSES, SPLIT_VIEW })) {
        await page.setViewportSize(size);
        await expect(key).toBeVisible();
        await expect.poll(() => rowFaults(page), { message: `${pose}, ${state}` }).toEqual([]);
        // As tall as the key beside it, on one line only where there is room.
        const box = (await key.boundingBox())!;
        expect(box.height).toBe((await requestChanges(page).boundingBox())!.height);
        if (size === OPEN_SIDEWAYS && mode !== "default") expect(box.width).toBeGreaterThan(150);
        else expect(box.width).toBeLessThan(150);
      }
    };
    await check("connected");

    // The word stays readable, and the tally keeps its count and its name.
    await page.route("**/api/reviews", (route) => route.abort());
    await expect(page.locator(".status-strip .conn")).toHaveText("offline");
    await check("offline");
    await expect(commentTally(page)).toHaveAccessibleName(`${comments} comments`);
  });
}

test("closed and sideways, the review switcher shows its count and no scrap of the title", async ({
  daemon,
  page,
}) => {
  await openCommentedPlan(daemon, page, 12);
  await daemon.seed({ plan: "# Another plan with a long name\n" });
  const switcher = page.getByRole("button", { name: "Switch review" });
  await expect(switcher).toBeVisible();
  const titleWidth = () =>
    switcher.locator(".title").evaluate((el) => el.getBoundingClientRect().width);

  await expect.poll(titleWidth).toBeGreaterThan(30);
  await page.setViewportSize(CLOSED_SIDEWAYS);
  await expect.poll(titleWidth).toBe(0);
  await expect(switcher).toBeVisible();
  await expect(switcher).toHaveAccessibleDescription(/^2 reviews pending/);
  await page.setViewportSize(OPEN);
  await expect.poll(titleWidth).toBeGreaterThan(30);
});

// A review that names no variants offers several.
for (const [ways, variants] of Object.entries({
  "one way": { approveVariants: [...APPROVE_VARIANTS] },
  "several ways": {},
})) {
  test(`closed, Approve is its word alone with ${ways} to approve`, async ({ daemon, page }) => {
    await daemon.seed({ plan: PLAN, ...variants });
    await page.goto("/");
    await planSurface(page);

    for (const size of [CLOSED, SPLIT_VIEW]) {
      await page.setViewportSize(size);
      await expect(approve(page)).toBeVisible();
      await expect(approve(page).locator(".icon").filter({ visible: true })).toHaveCount(0);
    }
  });
}

const NESTED_PLAN = [
  "# Caret development driver",
  "## Filename references in plans",
  PROSE.repeat(8).trim(),
  "### Opening a reference from a preview",
  PROSE.repeat(30).trim(),
  "",
].join("\n\n");

for (const [pose, size] of Object.entries({ CLOSED, SPLIT_VIEW })) {
  for (const section of ["Filename references", "Opening a reference"]) {
    test(`every part of the breadcrumb can be read and pressed, ${pose}, in ${section}`, async ({
      daemon,
      page,
    }) => {
      await openPlan(daemon, page, NESTED_PLAN);
      await page.setViewportSize(size);
      await showPreview(page);
      await outlineKey(page).tap();
      await page.getByRole("option", { name: new RegExp(`^${section}`) }).tap();

      const trail = page.getByRole("navigation", { name: "Plan location" });
      await expect(trail.locator('[aria-current="location"]')).toContainText(section);
      await expect
        .poll(() =>
          trail.evaluate((el) =>
            [...el.querySelectorAll("button")]
              .filter((part) => part.checkVisibility({ visibilityProperty: true }))
              .filter((part) => {
                const { left, top, width, height } = part.getBoundingClientRect();
                const hit = document.elementFromPoint(left + width / 2, top + height / 2);
                return width < 20 || !part.contains(hit);
              })
              .map((part) => part.textContent?.trim()),
          ),
        )
        .toEqual([]);

      // The outline still leads to the plan's title.
      await outlineKey(page).tap();
      await expect(page.getByRole("option", { name: /^Caret development driver/ })).toBeVisible();
    });
  }
}

test("closed, a long comment tally still stands clear of the verdicts", async ({
  daemon,
  page,
}) => {
  await openCommentedPlan(daemon, page, 12);

  const tally = (await commentTally(page).boundingBox())!;
  const firstKey = (await moreActions(page).boundingBox())!;
  expect(firstKey.x - (tally.x + tally.width)).toBeGreaterThanOrEqual(8);
});

test("open, the comments list opens above the tally that opens it", async ({ daemon, page }) => {
  await openCommentedPlan(daemon, page, 2);
  for (const size of [OPEN, OPEN_SIDEWAYS]) {
    await page.setViewportSize(size);
    await commentTally(page).tap();
    const list = page.locator("#comment-navigator");
    await expect(list).toBeVisible();
    const box = (await list.boundingBox())!;
    const tally = (await commentTally(page).boundingBox())!;
    expect(box.x).toBeGreaterThan(0);
    expect(box.x).toBeLessThanOrEqual(tally.x + tally.width / 2);
    expect(box.x + box.width).toBeGreaterThan(tally.x + tally.width);
    await page.getByRole("button", { name: "Close comments" }).tap();
    await expect(list).toHaveCount(0);
  }
});

test("the bottom bar steps aside while a comment is typed", async ({ daemon, page }) => {
  await openCommentedPlan(daemon, page, 1);
  const discardSaved = page.getByRole("button", { name: "Discard comment" }).first();
  await showPreview(page);
  await readingLine(page).getByRole("button", { name: "Add a comment" }).tap();
  // Safari gives the composer's field the focus as it opens. Chromium's emulated tap takes it
  // back, so this taps the field.
  await composer(page).getByRole("textbox").tap();
  await expect(approve(page)).toBeHidden();
  await expect(commentTally(page)).toBeHidden();
  // Only the bar goes: a saved comment keeps its keys.
  await expect(discardSaved).toBeVisible();

  await composer(page).getByRole("button", { name: "Discard" }).tap();
  await expect(approve(page)).toBeVisible();
  await expect(commentTally(page)).toBeVisible();
});

/** Open the composer partway down the plan, and put the cursor in its field. */
async function startTyping(page: Page, view: View): Promise<Locator> {
  if (view === "preview") await showPreview(page);
  const surface = page.locator(PLAN_SURFACE);
  await surface.evaluate((el) => (el.scrollTop = el.scrollHeight / 3));
  await pastScrollSettle(page);
  await readingLine(page).getByRole("button", { name: "Add a comment" }).tap();
  const field = composer(page).getByRole("textbox");
  await field.tap();
  await expect(field).toBeFocused();
  await expect(approve(page)).toBeHidden();
  return field;
}

/** Scroll the plan until `clearance`, how far something stands above its foot, is `above` px. */
async function scrollAboveFoot(
  page: Page,
  clearance: () => Promise<number>,
  above: number,
): Promise<void> {
  const by = above - (await clearance());
  await page.locator(PLAN_SURFACE).evaluate((el, px) => (el.scrollTop += px), by);
  await expect.poll(async () => Math.abs((await clearance()) - above)).toBeLessThan(2);
  // A tap on a plan that has just moved only stops it.
  await pastScrollSettle(page);
}

/** Scroll the plan until `key`'s middle stands `above` px above the plan's foot, and tap it
 * there. */
async function tapAboveFoot(page: Page, key: Locator, above: number): Promise<void> {
  const clearance = async () => {
    const plan = (await page.locator(PLAN_SURFACE).boundingBox())!;
    return plan.y + plan.height - middle((await key.boundingBox())!);
  };
  await scrollAboveFoot(page, clearance, above);
  const box = (await key.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

for (const view of VIEWS) {
  for (const above of [20, 45]) {
    test(`a tap on Discard ${above}px above the plan's foot discards, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openPlan(daemon, page);
      await startTyping(page, view);
      await tapAboveFoot(page, composer(page).getByRole("button", { name: "Discard" }), above);
      await expect(composer(page)).toHaveCount(0);
      await expect(approve(page)).toBeVisible();
    });

    test(`a tap on Comment ${above}px above the plan's foot comments, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openPlan(daemon, page);
      await startTyping(page, view);
      await page.keyboard.type("Why?");
      await tapAboveFoot(page, composer(page).getByRole("button", { name: /^Comment/ }), above);
      await expect(composer(page)).toHaveCount(0);
      await expect(commentTally(page)).toHaveAccessibleName(/^1 /);
      await expect(approve(page)).toBeVisible();
    });
  }
}

/** Has the browser report the height a keyboard leaves, as Safari does. */
function reportViewHeight(page: Page, height: number): Promise<void> {
  return page.evaluate((height) => {
    Object.defineProperty(visualViewport, "height", { configurable: true, value: height });
    visualViewport?.dispatchEvent(new Event("resize"));
  }, height);
}

/** Rest a finger on the composer, clear of its keys. */
async function holdComposer(page: Page) {
  const label = (await composer(page).getByText(/^Line/).boundingBox())!;
  const at = { x: label.x + 5, y: label.y + 5 };
  const beside = { x: at.x + 60, y: at.y };
  const hand = await finger(page);
  await hand.down(at);
  return {
    slide: () => hand.slide(beside, 1),
    joinSecond: () => hand.join(beside),
    lift: hand.up,
  };
}

test("the bottom bar waits for the finger to lift", async ({ daemon, page }) => {
  await openPlan(daemon, page);
  const field = await startTyping(page, "preview");
  const restingFinger = await holdComposer(page);
  await field.blur();
  await expect(approve(page)).toBeHidden();

  await restingFinger.lift();
  await expect(approve(page)).toBeVisible();
});

// Neither ends in a click.
for (const [touch, move] of [
  ["slides", "slide"],
  ["is joined by a second", "joinSecond"],
] as const) {
  test(`the bottom bar returns when a finger ${touch} and lifts`, async ({ daemon, page }) => {
    await openPlan(daemon, page);
    const field = await startTyping(page, "preview");
    const restingFinger = await holdComposer(page);
    await field.blur();
    await restingFinger[move]();
    await restingFinger.lift();
    await expect(approve(page)).toBeVisible();
  });
}

test("the bottom bar returns when the finger lifts from a composer that has gone", async ({
  daemon,
  page,
}) => {
  await openPlan(daemon, page);
  await startTyping(page, "preview");
  const restingFinger = await holdComposer(page);
  await composer(page).evaluate((el) => el.remove());
  await restingFinger.lift();
  await expect(approve(page)).toBeVisible();
});

const WAYS_OUT: Record<string, (page: Page, field: Locator) => Promise<void>> = {
  "loses focus": (_, field) => field.blur(),
  "is left with Escape": async (page) => {
    await page.keyboard.press("Escape");
    await expect(composer(page)).toBeVisible();
  },
  "gives way to another review": async (page) => {
    await page.getByRole("button", { name: "Switch review" }).tap();
    await page.getByRole("menuitem", { name: /Another plan/ }).tap();
    await expect(page.locator(PLAN_SURFACE)).toContainText("Another plan");
  },
};
for (const [way, leave] of Object.entries(WAYS_OUT)) {
  test(`the bottom bar returns when the field ${way}`, async ({ daemon, page }) => {
    await openPlan(daemon, page);
    await daemon.seed({ plan: "# Another plan\n" });
    await expect(page.getByRole("button", { name: "Switch review" })).toBeVisible();
    const field = await startTyping(page, "preview");

    await leave(page, field);
    await expect(approve(page)).toBeVisible();
    await expect(commentTally(page)).toBeVisible();
  });
}

test("the bottom bar returns when the browser takes a field off the page without a word", async ({
  daemon,
  page,
}) => {
  // Safari sends no focusout then. Chromium does, so this keeps it from the page.
  await page.addInitScript(() => {
    const hush = (event: Event) => event.stopImmediatePropagation();
    for (const type of ["blur", "focusout"]) window.addEventListener(type, hush, true);
  });
  await openPlan(daemon, page);
  await startTyping(page, "preview");

  await composer(page).evaluate((el) => el.remove());
  await expect(approve(page)).toBeVisible();
});

test("a tap just inside the next table row moves the line there", async ({ daemon, page }) => {
  const rows = Array.from({ length: 30 }, (_, i) => `| Row ${i + 1} | x |`);
  await openIn(
    "preview",
    daemon,
    page,
    `# Plan\n\n| Name | Mark |\n| --- | --- |\n${rows.join("\n")}\n`,
  );
  const row = (n: number) => page.locator(`${PLAN_SURFACE} tbody tr`).nth(n - 1);
  const hand = await finger(page);
  const tapRow = async (n: number, edge: "top" | "bottom") => {
    await pastScrollSettle(page);
    const box = (await row(n).boundingBox())!;
    const y = edge === "top" ? box.y + 3 : box.y + box.height - 3;
    await hand.tap({ x: box.x + 30, y });
  };

  for (const [n, edge] of [
    [5, "top"],
    [6, "top"],
    [5, "bottom"],
  ] as const) {
    await tapRow(n, edge);
    await expect.poll(() => lineOffBy(page, row(n))).toBeLessThan(8);
    await expect(composer(page)).toHaveCount(0);
  }
  await tapRow(5, "bottom");
  await expect(composer(page)).toBeVisible();
});

test("the bottom bar returns while the window is away and hides again with the cursor", async ({
  daemon,
  page,
}) => {
  await openPlan(daemon, page);
  const field = await startTyping(page, "preview");
  // Playwright keeps its page focused, so this sends what a browser sends: the field loses and
  // regains the focus while it stays the page's active element.
  const send = (type: "focusout" | "focusin", windowType: "blur" | "focus") =>
    field.evaluate(
      (el, [type, windowType]) => {
        el.dispatchEvent(new FocusEvent(type, { bubbles: true, composed: true }));
        window.dispatchEvent(new FocusEvent(windowType));
      },
      [type, windowType] as const,
    );
  await send("focusout", "blur");
  await expect(approve(page)).toBeVisible();
  await send("focusin", "focus");
  await expect(approve(page)).toBeHidden();
  await field.blur();
  await expect(approve(page)).toBeVisible();
});

test("the bottom bar returns when Safari closes the keyboard itself", async ({ daemon, page }) => {
  await openPlan(daemon, page);
  const field = await startTyping(page, "preview");
  // A tap on Safari's own controls sends the page these two alone, and the field stays active.
  await field.evaluate((el) => {
    el.dispatchEvent(new FocusEvent("blur"));
    window.dispatchEvent(new FocusEvent("blur"));
  });
  await expect(approve(page)).toBeVisible({ timeout: 500 });

  // The next tap gives the window its focus back before the click, which must still land.
  const key = (await moreActions(page).boundingBox())!;
  const hand = await finger(page);
  await hand.down({ x: key.x + key.width / 2, y: key.y + key.height / 2 });
  await page.evaluate(() => window.dispatchEvent(new FocusEvent("focus")));
  await expect(approve(page)).toBeVisible();
  await hand.up();
  await expect(page.getByRole("menu")).toBeVisible();
});

test("the bottom bar returns when a press ends without a lift or a click", async ({
  daemon,
  page,
}) => {
  await openPlan(daemon, page);
  const field = await startTyping(page, "preview");
  await holdComposer(page);
  await field.blur();
  await expect(approve(page)).toBeHidden();
  await expect(approve(page)).toBeVisible();
});

test("the bottom bar steps aside for the fields in the plan's pane and its outline column alone", async ({
  daemon,
  page,
}) => {
  await openCommentedPlan(daemon, page, 2);
  await page.setViewportSize(OPEN);

  await page.getByRole("button", { name: "Search", exact: true }).tap();
  await expect(approve(page)).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(approve(page)).toBeVisible();

  await outlineKey(page).tap();
  const filter = page.getByRole("combobox", { name: /outline|heading/i });
  await filter.tap();
  await expect(filter).toBeFocused();
  await expect(approve(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(filter).toHaveCount(0);

  await commentTally(page).tap();
  const search = page.locator("#comment-navigator").locator("input");
  await search.tap();
  await expect(search).toBeFocused();
  await expect(approve(page)).toBeVisible();
  await page.getByRole("button", { name: "Close comments" }).tap();

  await page.setViewportSize(OPEN_SIDEWAYS);
  await page.getByRole("complementary", { name: "Outline" }).locator("input").tap();
  await expect(approve(page)).toBeHidden();
});

test("closed and sideways, one row holds both bars", async ({ daemon, page }) => {
  await openPlan(daemon, page);
  await page.setViewportSize(CLOSED_SIDEWAYS);

  const middle = async (selector: string) => {
    const box = (await page.locator(selector).boundingBox())!;
    return box.y + box.height / 2;
  };
  await expect
    .poll(async () => Math.abs((await middle(".topbar")) - (await middle(".status-bar"))))
    .toBeLessThan(2);
  await expect
    .poll(async () => (await page.locator(".plan-pane").boundingBox())!.height)
    .toBeGreaterThan(CLOSED_SIDEWAYS.height * 0.8);
});

test("open, nothing to press lies under the home bar", async ({ daemon, page }) => {
  await openPlan(daemon, page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: HOME_BAR.inset } });

  for (const size of [OPEN, OPEN_SIDEWAYS]) {
    await page.setViewportSize(size);
    await expect
      .poll(() =>
        page.evaluate(({ clear, width }) => {
          const top = innerHeight - clear;
          const left = (innerWidth - width) / 2;
          return [...document.querySelectorAll("button")]
            .filter((el) => el.checkVisibility({ visibilityProperty: true }))
            .filter((el) => {
              const box = el.getBoundingClientRect();
              return box.bottom > top && box.right > left && box.left < left + width;
            })
            .map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim());
        }, HOME_BAR),
      )
      .toEqual([]);
  }
});

test("open and sideways, a file takes the outline's place and meets the plan at the fold", async ({
  daemon,
  page,
}) => {
  const proj = await makeProject({ "src/cache.ts": "export const cache = new Map();\n" });
  try {
    await openPlan(daemon, page, "# Refs\n\n## Cache\n\nKeep it in `src/cache.ts`.\n", proj.dir);
    await page.setViewportSize(OPEN_SIDEWAYS);
    const outline = page.getByRole("complementary", { name: "Outline" });
    await expect(outline).toBeVisible();

    await page.locator("[data-file-ref]").first().tap();
    const file = page.locator("[data-file-drawer]");
    await expect(file).toBeVisible();
    await expect(outline).toHaveCount(0);
    const left = await untilStill(async () => (await file.boundingBox())!.x);
    expect(Math.abs(left - OPEN_SIDEWAYS.width / 2)).toBeLessThan(8);

    // Every width the plan and the leaving file are laid out at while the file closes.
    await page.evaluate(() => {
      const widths: Record<string, number[]> = { plan: [], file: [] };
      (window as unknown as { widths: typeof widths }).widths = widths;
      for (const [part, selector] of [
        ["plan", ".plan-pane"],
        ["file", "[data-file-drawer]"],
      ] as const) {
        const el = document.querySelector<HTMLElement>(selector)!;
        new ResizeObserver(() => {
          if (el.isConnected) widths[part]!.push(el.offsetWidth);
        }).observe(el);
      }
    });
    await page.getByRole("button", { name: "Close preview" }).tap();
    await expect(outline).toBeVisible();
    await expect(file).toHaveCount(0);
    await untilStill(async () => (await outline.boundingBox())!.x);
    const widths = await page.evaluate(
      () => (window as unknown as { widths: Record<string, number[]> }).widths,
    );
    expect(widths.plan).toHaveLength(2);
    expect(widths.file).toHaveLength(1);
  } finally {
    await proj.cleanup();
  }
});

/** Scroll the plan until its first file reference stands `above` px above the plan's foot. */
async function scrollRefAboveFoot(page: Page, above: number) {
  const surface = page.locator(PLAN_SURFACE);
  const ref = surface.locator("[data-file-ref]").first();
  await expect(ref).toBeAttached();
  /** How far the reference's foot sits above the plan's. */
  const clearance = async () => {
    const planBounds = (await surface.boundingBox())!;
    const tokenBounds = (await ref.boundingBox())!;
    return planBounds.y + planBounds.height - (tokenBounds.y + tokenBounds.height);
  };
  await scrollAboveFoot(page, clearance, above);
  return { ref, clearance };
}

for (const above of [10, 40]) {
  test(`closed, a first tap on a reference ${above}px above the plan's foot opens its file`, async ({
    daemon,
    page,
  }) => {
    const proj = await makeProject({ "src/cache.ts": "export const cache = new Map();\n" });
    try {
      // At the line's start, because the source runs off the closed screen.
      const plan = PLAN.replace("## Section 5\n\n", "## Section 5\n\nSee `src/cache.ts`. ");
      await openPlan(daemon, page, plan, proj.dir);
      const { ref } = await scrollRefAboveFoot(page, above);
      const token = (await ref.boundingBox())!;
      await page.touchscreen.tap(token.x + token.width / 2, token.y + token.height / 2);
      await expect(page.locator("[data-file-drawer]")).toBeVisible();
    } finally {
      await proj.cleanup();
    }
  });
}

for (const view of VIEWS) {
  for (const above of [10, 40]) {
    test(`open and sideways, a reference ${above}px above the plan's foot stays in sight as its file opens, in ${view}`, async ({
      daemon,
      page,
    }) => {
      const proj = await makeProject({ "src/cache.ts": "export const cache = new Map();\n" });
      try {
        const plan = PLAN.replace(
          "## Section 5\n\n",
          `## Section 5\n\n${PROSE.repeat(4)}It lives in \`src/cache.ts\`. `,
        );
        await openPlan(daemon, page, plan, proj.dir);
        await page.setViewportSize(OPEN_SIDEWAYS);
        if (view === "preview") await showPreview(page);
        const { ref, clearance } = await scrollRefAboveFoot(page, above);
        await pastScrollSettle(page);

        // The lowest the reference sinks in any frame as the file opens.
        await ref.evaluate((token, selector) => {
          const record = window as unknown as { lowest: number };
          record.lowest = Number.POSITIVE_INFINITY;
          const foot = document.querySelector(selector)!;
          const sample = () => {
            const gap = foot.getBoundingClientRect().bottom - token.getBoundingClientRect().bottom;
            record.lowest = Math.min(record.lowest, gap);
            requestAnimationFrame(sample);
          };
          sample();
        }, PLAN_SURFACE);
        await ref.tap();
        await expect(page.locator("[data-file-drawer]")).toBeVisible();
        const rested = await untilStill(clearance);
        expect(rested).toBeGreaterThanOrEqual(0);
        expect(
          await page.evaluate(() => (window as unknown as { lowest: number }).lowest),
        ).toBeGreaterThanOrEqual(0);
        const pane = (await page.locator(PLAN_SURFACE).boundingBox())!;
        expect((await ref.boundingBox())!.y).toBeGreaterThanOrEqual(pane.y);
      } finally {
        await proj.cleanup();
      }
    });
  }
}

for (const view of VIEWS) {
  test(`folding and unfolding keeps the current line, in ${view}`, async ({ daemon, page }) => {
    await openIn(view, daemon, page);
    const heading = await goToSection(page, 4);
    await expectLineHeld(page, heading, [OPEN_SIDEWAYS, OPEN, CLOSED]);
  });
}

test("folding with a file open keeps the current line", async ({ daemon, page }) => {
  const proj = await makeProject({ "src/cache.ts": "export const cache = new Map();\n" });
  try {
    const plan = PLAN.replace("## Section 4\n\n", "## Section 4\n\nIt lives in `src/cache.ts`. ");
    await openPlan(daemon, page, plan, proj.dir);
    await showPreview(page);
    await page.setViewportSize(OPEN_SIDEWAYS);
    await page.getByRole("option", { name: /^Section 4/ }).tap();
    const surface = page.locator(PLAN_SURFACE);
    const heading = surface.getByText("Section 4", { exact: true });
    expect(await lineOffBy(page, heading)).toBeLessThan(12);

    await surface.locator("[data-file-ref]").first().tap();
    await expect(page.locator("[data-file-drawer]")).toBeVisible();
    // Safari lays a fold out once with the outline still standing, and scrolls the plan for
    // that width before the page sees the resize.
    await surface.evaluate((el) =>
      window.addEventListener("resize", () => {
        el.scrollTop += 600;
      }),
    );
    await expectLineHeld(page, heading, [CLOSED, OPEN_SIDEWAYS, OPEN, CLOSED]);
  } finally {
    await proj.cleanup();
  }
});

for (const view of VIEWS) {
  test(`the line shows at once, and a tap on it comments there, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    const title = inPlan(page, /^(# )?Plan$/);
    expect(await lineOffBy(page, title)).toBeLessThan(12);

    const hand = await finger(page);
    await hand.tap(await pressPoint(title));
    await expect(composer(page)).toContainText("Line 1");
  });

  test(`the line's own key comments on it, in ${view}`, async ({ daemon, page }) => {
    await openIn(view, daemon, page);
    await readingLine(page).getByRole("button", { name: "Add a comment" }).tap();
    await expect(composer(page)).toContainText("Line 1");
  });

  test(`a tap on another line moves the line there and comments on nothing, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    const other = sectionHeading(page, 1);
    const hand = await finger(page);
    await hand.tap(await pressPoint(other));

    await expect.poll(() => lineOffBy(page, other)).toBeLessThan(12);
    await expect(composer(page)).toHaveCount(0);
    await hand.tap(await pressPoint(other));
    await expect(composer(page)).toContainText("Line 3");
  });

  test(`a tap on the next line moves the line, or the selection's end, there, in ${view}`, async ({
    daemon,
    page,
  }) => {
    const items = Array.from({ length: 40 }, (_, i) => `- Item ${i + 1}`);
    await openIn(view, daemon, page, `# Plan\n\n${items.join("\n")}\n`);
    const item = (n: number) => inPlan(page, new RegExp(`^(- )?Item ${n}$`));
    const hand = await finger(page);
    const tap = async (n: number) => {
      await hand.tap(await pressPoint(item(n)));
    };
    const moveTo = async (n: number) => {
      await tap(n);
      await expect.poll(() => lineOffBy(page, item(n))).toBeLessThan(8);
      await expect(composer(page)).toHaveCount(0);
      await pastScrollSettle(page);
    };
    for (const n of [12, 13, 12]) await moveTo(n);

    await moreActions(page).tap();
    await page.getByRole("menuitem", { name: "Select lines" }).tap();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await moveTo(16);
    await expect(selection(page)).toContainText("5 lines");
    await moveTo(14);
    await expect(selection(page)).toContainText("3 lines");
    await tap(14);
    await expect(composer(page)).toContainText(/Lines 14\D16/);
  });

  for (const [gesture, steps] of Object.entries({ swipe: 16, flick: 3 })) {
    test(`a ${gesture} scrolls the plan under the line and comments on nothing, in ${view}`, async ({
      daemon,
      page,
    }) => {
      // Long enough that no swipe here reaches its end in the source view.
      await openIn(view, daemon, page, PLAN.repeat(4));
      const plan = (await page.locator(PLAN_SURFACE).boundingBox())!;
      const title = inPlan(page, /^(# )?Plan$/);
      const hand = await finger(page);
      const from = { x: plan.x + plan.width / 2, y: plan.y + plan.height * 0.8 };
      for (let swipe = 0; swipe < 3; swipe++) {
        await hand.down(from);
        await hand.slide({ x: from.x, y: from.y - 240 }, steps);
        await hand.up();
      }

      await untilStill(() => scrolled(page));
      expect(await scrolled(page)).toBeGreaterThan(200);
      await expect(title).not.toBeInViewport();
      const line = (await readingLine(page).boundingBox())!;
      // Half the widest gap between two lines' middles, which a heading's margins make.
      expect(Math.abs(middle(line) - plan.y - plan.height * 0.4)).toBeLessThan(30);
      await expect(composer(page)).toHaveCount(0);
    });
  }

  test(`a hold and its drag select the lines between, in ${view}`, async ({ daemon, page }) => {
    await openIn(view, daemon, page);
    const from = await pressPoint(inPlan(page, /^(# )?Plan$/));
    const to = await pressPoint(sectionHeading(page, 1));
    const hand = await finger(page);
    const select = async () => {
      await hand.down(from);
      await expect(selection(page)).toContainText("1 line");
      await hand.slide({ x: from.x, y: to.y });
    };

    await select();
    // The preview has no line for the blank one between.
    await expect(selection(page)).toContainText(view === "preview" ? "2 lines" : "3 lines");
    await hand.up();
    await selection(page).getByRole("button", { name: "Cancel" }).tap();
    await expect(selection(page)).toHaveCount(0);
    await expect(composer(page)).toHaveCount(0);

    await untilStill(() => scrolled(page));
    await page.locator(PLAN_SURFACE).evaluate((el) => (el.scrollTop = 0));
    await expect.poll(() => lineOffBy(page, inPlan(page, /^(# )?Plan$/))).toBeLessThan(12);
    await select();
    await hand.up();
    // At once, while the plan still glides to bring the selection's end to its place.
    await selection(page).getByRole("button", { name: "Comment" }).tap();
    await expect(composer(page)).toContainText(/Lines 1\D3/);
  });

  // Safari reads a plan out a row at a time, and for each row walks past all text that can't be
  // selected, so a plan that is so throughout takes it ten times as long.
  test(`only the text under a finger is kept from selection, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    const selectable = (text: Locator) =>
      text.evaluate((el) => getComputedStyle(el).userSelect !== "none");
    const held = sectionHeading(page, 1);
    expect(await selectable(held)).toBe(true);

    const hand = await finger(page);
    await hand.down(await pressPoint(held));
    await expect.poll(() => selectable(held)).toBe(false);
    await expect(selection(page)).toBeVisible();
    await hand.up();
    await expect.poll(() => selectable(held)).toBe(true);
  });

  test(`the menu starts a selection that a swipe grows, in ${view}`, async ({ daemon, page }) => {
    await openIn(view, daemon, page);
    await moreActions(page).tap();
    await page.getByRole("menuitem", { name: "Select lines" }).tap();
    await expect(selection(page)).toContainText("1 line");
    // The menu leaves before a finger can reach the plan.
    await expect(page.getByRole("menu")).toHaveCount(0);

    const plan = (await page.locator(PLAN_SURFACE).boundingBox())!;
    const at = { x: plan.x + plan.width / 2, y: plan.y + plan.height * 0.7 };
    const hand = await finger(page);
    await hand.down(at);
    await hand.slide({ x: at.x, y: at.y - 120 });
    await hand.up();
    await expect(selection(page)).toContainText(/([2-9]|\d\d) lines/);
  });

  test(`a code block's keys pass under the selection's Comment key, in ${view}`, async ({
    daemon,
    page,
  }) => {
    const code = "## Code\n\n```ts\nconst kept = plans.get(id);\nreturn kept;\n```\n";
    await openIn(view, daemon, page, PLAN.replace("## Section 5", `${code}\n## Section 5`));
    await moreActions(page).tap();
    await page.getByRole("menuitem", { name: "Select lines" }).tap();
    await expect(page.getByRole("menu")).toHaveCount(0);
    const comment = selection(page).getByRole("button", { name: "Comment" });
    const copy = page.getByRole("button", { name: /^Copy code from line/ });

    const gap = async () =>
      middle((await copy.boundingBox())!) - middle((await comment.boundingBox())!);
    // Long lines put the keys off to the side in the source view.
    await expect(async () => {
      const left = (await copy.boundingBox())!.x - (await comment.boundingBox())!.x;
      await page
        .locator(PLAN_SURFACE)
        .evaluate((el, by) => el.scrollBy({ ...by, behavior: "instant" }), {
          left,
          top: await gap(),
        });
      expect(Math.abs(await untilStill(gap))).toBeLessThan(2);
    }).toPass();
    const over = (await comment.boundingBox())!;
    const under = (await copy.boundingBox())!;
    expect(under.x).toBeLessThan(over.x + over.width);
    expect(under.x + under.width).toBeGreaterThan(over.x);

    const missed = await comment.evaluate((key) => {
      const { left, top, width, height } = key.getBoundingClientRect();
      const parts = [0.1, 0.3, 0.5, 0.7, 0.9];
      return parts
        .flatMap((x) => parts.map((y) => [x, y] as const))
        .filter(
          ([x, y]) => !key.contains(document.elementFromPoint(left + width * x, top + height * y)),
        );
    });
    expect(missed).toEqual([]);
  });

  test(`the first and last lines of a plan can be reached, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page, `${PLAN}\nThe end.\n`);
    const surface = page.locator(PLAN_SURFACE);
    await surface.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect.poll(() => lineOffBy(page, inPlan(page, "The end."))).toBeLessThan(12);
    await surface.evaluate((el) => (el.scrollTop = 0));
    await expect.poll(() => lineOffBy(page, inPlan(page, /^(# )?Plan$/))).toBeLessThan(12);
  });

  test(`a plan shorter than the screen reaches its last line, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page, "# Plan\n\nOne.\n\nThe end.\n");
    const end = inPlan(page, "The end.");
    await end.tap();
    await expect.poll(() => lineOffBy(page, end)).toBeLessThan(12);
    await expect(composer(page)).toHaveCount(0);
  });

  test(`the line goes where the outline and the keys send it, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    await goToSection(page, 4);

    await page.keyboard.press("]");
    await page.keyboard.press("]");
    expect(await lineOffBy(page, sectionHeading(page, 5))).toBeLessThan(12);
    await page.keyboard.press("Shift+V");
    await page.keyboard.press("j");
    await expect(selection(page)).toContainText("2 lines");
    await untilStill(() => scrolled(page));
    await page.keyboard.press("j");
    await expect(selection(page)).toContainText("3 lines");
    await page.keyboard.press("c");
    await expect(composer(page)).toContainText(/Lines 47\D49/);
  });

  test(`a coast gives way to a pick of the section it left, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    await page.setViewportSize(OPEN_SIDEWAYS);
    const section = page.getByRole("option", { name: /^Section 4/ });
    await section.tap();
    const heading = sectionHeading(page, 4);
    await expect.poll(() => lineOffBy(page, heading)).toBeLessThan(12);

    await tapDuringCoast(page, heading, section);
    await expect.poll(() => lineOffBy(page, heading)).toBeLessThan(12);
  });

  test(`a comment that closes gives the line back at its reading position, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    const heading = await goToSection(page, 4);

    await readingLine(page).getByRole("button", { name: "Add a comment" }).tap();
    await expect(composer(page)).toBeVisible();
    await page.locator(PLAN_SURFACE).evaluate((el) => (el.scrollTop += 90));
    await composer(page).getByRole("button", { name: "Discard" }).tap();
    await expect(composer(page)).toHaveCount(0);
    await expectLineHeld(page, heading, [CLOSED]);
  });
}

for (const view of VIEWS) {
  test(`the line keeps up with a held key, in ${view}`, async ({ daemon, page }) => {
    await openIn(view, daemon, page);
    await page.keyboard.press("j");
    const before = await scrolled(page);
    for (let repeat = 0; repeat < 25; repeat++) {
      await page.keyboard.down("j");
      // Two frames, about the pace of a held key.
      await page.evaluate(
        () => new Promise((next) => requestAnimationFrame(() => requestAnimationFrame(next))),
      );
    }
    // Two lines at most still to come, where a line is at least 22px.
    const atRelease = await scrolled(page);
    await page.keyboard.up("j");
    const settled = await untilStill(() => scrolled(page));
    expect(settled).toBeGreaterThan(before + 300);
    expect(settled - atRelease).toBeLessThan(90);
  });
}

test("the crumb walk stops at the first crumb a closed phone shows", async ({ daemon, page }) => {
  await openPlan(daemon, page);
  await goToSection(page, 4);
  const open = page.locator('.crumb-item [aria-expanded="true"]');
  await page.keyboard.press("b");
  await expect(open).toBeVisible();
  await page.keyboard.press("h");
  await expect(open).toBeVisible();
  await expect(open).toContainText("Section 4");
});

for (const view of VIEWS) {
  for (const [pose, size, viewHeight] of [
    ["closed", CLOSED, 311],
    ["closed and sideways", CLOSED_SIDEWAYS, 172],
  ] as const) {
    test(`${pose}, a comment's keys and field stay clear of Safari's address pill, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openIn(view, daemon, page);
      await page.setViewportSize(size);
      await goToSection(page, 4);
      await readingLine(page).getByRole("button", { name: "Add a comment" }).tap();
      await composer(page).getByRole("textbox").tap();
      await reportViewHeight(page, viewHeight);

      // The pill's own room for a finger starts this far above the height Safari reports.
      const pill = viewHeight - 16;
      const bottom = () =>
        composer(page)
          .getByRole("button", { name: "Discard" })
          .evaluate((el) => el.getBoundingClientRect().bottom);
      await expect.poll(bottom).toBeLessThanOrEqual(pill);
      // Sideways, Safari pans the plan's header away too, which Chromium can't.
      await expect(composer(page).getByRole("textbox")).toBeInViewport({ ratio: 0.7 });
    });
  }

  test(`open, the comment and its line stay above the keyboard's bar, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    const heading = await goToSection(page, 4);
    await page.setViewportSize(OPEN);
    await expect.poll(() => lineOffBy(page, heading)).toBeLessThan(12);
    await readingLine(page).getByRole("button", { name: "Add a comment" }).tap();
    await expect(composer(page)).toBeVisible();

    // Safari reports the height above the keyboard's bar, and then the height above its keys.
    const aboveBar = 380;
    for (const height of [aboveBar, aboveBar + 68]) {
      await reportViewHeight(page, height);
    }
    const bottom = () => composer(page).evaluate((el) => el.getBoundingClientRect().bottom);
    await expect.poll(bottom).toBeLessThanOrEqual(aboveBar + 1);
    await expect(heading).toBeInViewport({ ratio: 1 });
  });
}

for (const view of VIEWS) {
  test(`a saved comment being edited stays clear of Safari's address pill as it grows, in ${view}`, async ({
    daemon,
    page,
  }) => {
    const id = await daemon.seed({ plan: PLAN });
    await daemon.putDraft(id, {
      annotations: [{ id: "a", startLine: 36, endLine: 36, comment: "Why?" }],
    });
    await page.goto("/");
    await planSurface(page);
    await waitPastSafeModeGrace(page);
    if (view === "preview") await showPreview(page);
    const heading = await goToSection(page, 4);

    await page.getByRole("button", { name: "Edit", exact: true }).tap();
    const editor = page.getByRole("dialog", { name: "Edit comment" });
    await editor.getByRole("textbox").tap();
    const viewHeight = 311;
    await reportViewHeight(page, viewHeight);
    const cancel = editor.getByRole("button", { name: "Cancel" });
    const foot = () => cancel.evaluate((el) => el.getBoundingClientRect().bottom);
    await expect.poll(foot).toBeLessThanOrEqual(viewHeight - 16);
    for (let line = 0; line < 5; line++) await page.keyboard.press("Enter");
    await expect.poll(foot).toBeLessThanOrEqual(viewHeight - 16);
    await expect(editor.getByRole("textbox")).toBeInViewport({ ratio: 0.7 });

    await reportViewHeight(page, CLOSED.height);
    await cancel.tap();
    await expect(editor).toHaveCount(0);
    await expectLineHeld(page, heading, [CLOSED]);
  });
}

test("with two comments being edited, the one with the focus stays clear of the address pill", async ({
  daemon,
  page,
}) => {
  const id = await daemon.seed({ plan: PLAN });
  await daemon.putDraft(id, {
    annotations: [36, 47].map((line) => ({
      id: `ann-${line}`,
      startLine: line,
      endLine: line,
      comment: "Why?",
    })),
  });
  await page.goto("/");
  await planSurface(page);
  await waitPastSafeModeGrace(page);
  await goToSection(page, 4);

  const card = (line: number) => page.locator(`[data-annotation-card="ann-${line}"]`);
  const editors = page.getByRole("dialog", { name: "Edit comment" });
  await card(36).getByRole("button", { name: "Edit", exact: true }).tap();
  await expect(editors).toHaveCount(1);
  await card(47).getByRole("button", { name: "Edit", exact: true }).tap();
  await expect(editors).toHaveCount(2);

  const second = editors.nth(1);
  await second.getByRole("textbox").tap();
  const viewHeight = 311;
  await reportViewHeight(page, viewHeight);
  const keys = second.getByRole("button", { name: "Cancel" });
  await expect
    .poll(() => keys.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(viewHeight - 16);
  await expect(second.getByRole("textbox")).toBeInViewport({ ratio: 0.7 });
});

// An unfold with the keyboard up has Safari report a height below zero, for as long as it stays up.
test("a comment stays in view when Safari reports no height for it", async ({ daemon, page }) => {
  await openIn("preview", daemon, page);
  await goToSection(page, 4);
  await page.setViewportSize(OPEN);
  await readingLine(page).getByRole("button", { name: "Add a comment" }).tap();
  const top = () => composer(page).evaluate((el) => el.getBoundingClientRect().top);
  const before = await untilStill(top);

  await reportViewHeight(page, -132);
  await expect.poll(top).toBeLessThan(before);
  const pinned = await untilStill(top);
  await expect(composer(page).getByRole("textbox")).toBeInViewport({ ratio: 0.9 });

  // The next height it reports holds, with room for more than the field.
  await reportViewHeight(page, 380);
  await expect.poll(top).toBeGreaterThan(pinned + 20);
  await untilStill(top);
  await expect(composer(page).getByRole("button", { name: "Discard" })).toBeInViewport({
    ratio: 1,
  });
  await expect(composer(page).getByRole("textbox")).toBeInViewport({ ratio: 0.9 });
});

// Safari can, when the page was too busy to hear the two in turn.
test("the line settles when a scroll is reported after its end", async ({ daemon, page }) => {
  await openIn("preview", daemon, page);
  await page.locator(PLAN_SURFACE).evaluate((el) => (el.scrollTop = 65));
  await untilStill(() => scrolled(page));
  const top = () => readingLine(page).evaluate((el) => el.getBoundingClientRect().top);
  const settled = await untilStill(top);

  await page.locator(PLAN_SURFACE).evaluate((el) => el.dispatchEvent(new Event("scroll")));
  await expect.poll(async () => Math.abs((await top()) - settled)).toBeLessThan(1);
});

test("a tap counts as soon as the plan is still, before its scroll is reported over", async ({
  daemon,
  page,
}) => {
  await page.addInitScript(() => {
    const hush = (event: Event) => event.stopImmediatePropagation();
    window.addEventListener("scrollend", hush, true);
  });
  await openIn("preview", daemon, page);
  const at = await pressPoint(readingLine(page));
  // Both in the page, which times them closer than a test can.
  await page.locator(PLAN_SURFACE).evaluate(async (el, at) => {
    el.scrollTop = 400;
    await new Promise((done) => setTimeout(done, 200));
    const band = document.querySelector("[data-reading-line]")!.getBoundingClientRect();
    const target = document.elementFromPoint(at.x, band.top + band.height / 2)!;
    const touch = new Touch({
      identifier: 1,
      target,
      clientX: at.x,
      clientY: band.top + band.height / 2,
    });
    const send = (type: string, touches: Touch[]) =>
      target.dispatchEvent(
        new TouchEvent(type, {
          touches,
          changedTouches: [touch],
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );
    send("touchstart", [touch]);
    send("touchend", []);
  }, at);
  await expect(composer(page)).toBeVisible();
});

/** Open {@link PLAN} on an open phone with a comment on sections 2, 5 and 8, and their list. */
async function openCommentsList(view: View, daemon: Daemon, page: Page): Promise<void> {
  const id = await daemon.seed({ plan: PLAN });
  await daemon.putDraft(id, {
    annotations: [14, 47, 80].map((line) => ({
      id: `ann-${line}`,
      startLine: line,
      endLine: line,
      comment: `Why ${line}?`,
    })),
  });
  await page.goto("/");
  await planSurface(page);
  await waitPastSafeModeGrace(page);
  if (view === "preview") await showPreview(page);
  await page.setViewportSize(OPEN);
  await expect(readingLine(page)).toBeVisible();
  await commentTally(page).tap();
}

for (const view of VIEWS) {
  test(`a coast gives way to a comment picked from the list, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openCommentsList(view, daemon, page);
    const row = page.locator("#comment-navigator").getByText("Why 47?");
    await expect(row).toBeVisible();

    await tapDuringCoast(page, sectionHeading(page, 1), row);
    const card = page.locator('[data-annotation-card="ann-47"]');
    await expect(card).toHaveClass(/focused/);
    await untilStill(() => scrolled(page));
    await expect.poll(() => lineOffBy(page, sectionHeading(page, 5))).toBeLessThan(12);
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(card).toHaveClass(/focused/);
  });

  test(`closed and sideways, a picked comment shows whole under others on its line, in ${view}`, async ({
    daemon,
    page,
  }) => {
    const id = await daemon.seed({ plan: PLAN });
    await daemon.putDraft(id, {
      annotations: [1, 2, 3, 4, 5, 6].map((n) => ({
        id: `ann-${n}`,
        startLine: 47,
        endLine: 47,
        comment: `Why ${n}?`,
      })),
    });
    await page.goto("/");
    await planSurface(page);
    await waitPastSafeModeGrace(page);
    if (view === "preview") await showPreview(page);
    await page.setViewportSize(CLOSED_SIDEWAYS);
    await expect(readingLine(page)).toBeVisible();

    await commentTally(page).tap();
    await page.locator("#comment-navigator").getByText("Why 6?").tap();
    const card = page.locator('[data-annotation-card="ann-6"]');
    await expect(card).toHaveClass(/focused/);
    await pastScrollSettle(page);
    await untilStill(() => scrolled(page));
    // The browser rounds a scroll to whole pixels.
    await expect(card).toBeInViewport({ ratio: 0.98 });
    expect(await lineOffBy(page, sectionHeading(page, 5))).toBeLessThan(12);
  });

  test(`comments picked from the list one after another each keep the focus, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openCommentsList(view, daemon, page);

    for (const line of [80, 14, 47, 80]) {
      await page.locator("#comment-navigator").getByText(`Why ${line}?`).tap();
      const card = page.locator(`[data-annotation-card="ann-${line}"]`);
      await expect(card).toBeInViewport();
      await pastScrollSettle(page);
      await expect(card).toHaveClass(/focused/);
    }
  });
}

test("a coast too slow to see ends", async ({ daemon, page }) => {
  await openIn("preview", daemon, page);
  const hand = await finger(page);
  const from = await pressPoint(sectionHeading(page, 1));
  await hand.down(from);
  await hand.slide({ x: from.x, y: from.y - 60 });
  // At rest before it lifts, so Chromium adds no coast of its own.
  await untilStill(() => scrolled(page));
  await hand.up();
  // Safari's coast creeps a pixel at a time for most of a second and swallows every tap until
  // it ends. Only a plan that can't scroll stops it.
  const crept = await page.locator(PLAN_SURFACE).evaluate(async (el) => {
    const from = el.scrollTop;
    let stopped = false;
    const watch = () => (stopped ||= getComputedStyle(el).overflowY === "hidden");
    new MutationObserver(watch).observe(el, { attributeFilter: ["style"] });
    for (let step = 0; step < 40 && !stopped; step++) {
      el.scrollTop += 1;
      await new Promise((done) => setTimeout(done, 50));
    }
    return el.scrollTop - from;
  });
  expect(crept).toBeLessThan(10);
});

for (const view of VIEWS) {
  test(`a heading link opens the plan with its heading as the current line, in ${view}`, async ({
    daemon,
    page,
  }) => {
    // The picture lands last, so its height comes in above a line already placed.
    let serve = () => {};
    const held = new Promise<void>((done) => (serve = done));
    await page.route(LATE_PICTURE, async (route) => {
      await held;
      await route.fulfill({ contentType: "image/png", body: BIG_PNG });
    });
    const plan = PLAN.replace(
      "## Section 2",
      `![late](${LATE_PICTURE})\n\n\`\`\`ts\n${"const a = 1;\n".repeat(30)}\`\`\`\n\n## Section 2`,
    );
    const id = await daemon.seed({ plan });
    await page.goto("/");
    await planSurface(page);
    if (view === "preview") await showPreview(page);

    await page.goto(`/?review=${id}&heading=section-5`);
    await anchorNothing(page);
    const heading = sectionHeading(page, 5);
    await expect.poll(() => lineOffBy(page, heading)).toBeLessThan(12);

    const before = await page.locator(PLAN_SURFACE).evaluate((el) => el.scrollHeight);
    serve();
    await expect
      .poll(() => page.locator(PLAN_SURFACE).evaluate((el) => el.scrollHeight))
      .toBeGreaterThan(before);
    await expect.poll(() => lineOffBy(page, heading)).toBeLessThan(12);
    await expectLineHeld(page, heading, [CLOSED]);
    expect(new URL(page.url()).searchParams.get("heading")).toBe("section-5");
  });
}

// Folded from its fourth section on.
const DETAIL_MARK = "Everything below is the working detail.";
const FOLDED_PLAN = PLAN.replace("## Section 4", `---\n\n*${DETAIL_MARK}*\n\n## Section 4`);

for (const view of VIEWS) {
  test(`the line stops above a folded detail until a tap opens it, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page, FOLDED_PLAN);
    const mark = inPlan(page, DETAIL_MARK);
    const surface = page.locator(PLAN_SURFACE);
    await surface.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect.poll(() => lineOffBy(page, mark)).toBeLessThan(12);

    await page.getByRole("button", { name: "Show detail" }).tap();
    await expect(sectionHeading(page, 4)).toBeVisible();
    await expect(composer(page)).toHaveCount(0);
    expect(await lineOffBy(page, mark)).toBeLessThan(12);

    await sectionHeading(page, 4).tap();
    await expect.poll(() => lineOffBy(page, sectionHeading(page, 4))).toBeLessThan(12);
  });

  test(`the detail's control stays put as it opens under comments, in ${view}`, async ({
    daemon,
    page,
  }) => {
    // The mark's line, once the daemon has wrapped the prose above it.
    const markLine = 38;
    const id = await daemon.seed({ plan: FOLDED_PLAN });
    await daemon.putDraft(id, {
      annotations: [1, 2, 3].map((n) => ({
        id: `ann-${n}`,
        startLine: markLine,
        endLine: markLine,
        comment: "Why?",
      })),
    });
    await page.goto("/");
    await planSurface(page);
    await waitPastSafeModeGrace(page);
    if (view === "preview") await showPreview(page);
    await page.setViewportSize(CLOSED_SIDEWAYS);
    await expect(readingLine(page)).toBeVisible();

    const surface = page.locator(PLAN_SURFACE);
    const control = page.locator("[data-detail-fold]");
    const controlY = () => untilStill(async () => (await control.boundingBox())!.y);

    // Once the turn's own layout has put the line back, which undoes a scroll before it.
    await expect(async () => {
      await surface.evaluate((el) => (el.scrollTop = el.scrollHeight));
      await pastScrollSettle(page);
      await expect(control).toBeInViewport({ ratio: 1, timeout: 100 });
    }).toPass();
    await expect(page.locator('[data-annotation-card="ann-3"]')).toBeInViewport();
    await expect(control).toHaveAttribute("data-detail-fold", "closed");
    const before = await controlY();
    await control.tap();
    await expect(control).toHaveAttribute("data-detail-fold", "open");
    await pastScrollSettle(page);
    expect(Math.abs((await controlY()) - before)).toBeLessThan(8);

    // Upright, where the mark and the control both fit with the comments between them: the
    // control high on the screen, with the line inside the detail.
    await page.setViewportSize(CLOSED);
    await pastScrollSettle(page);
    await control.evaluate((el, selector) => {
      const plan = document.querySelector(selector)!;
      plan.scrollTop += el.getBoundingClientRect().top - plan.getBoundingClientRect().top - 50;
    }, PLAN_SURFACE);
    await pastScrollSettle(page);
    await control.tap();
    await expect(control).toHaveAttribute("data-detail-fold", "closed");
    const mark = inPlan(page, DETAIL_MARK);
    await expect.poll(() => lineOffBy(page, mark)).toBeLessThan(12);
    await expect(mark).toBeInViewport();
    await expect(control).toBeInViewport();
  });

  test(`a pick inside a folded detail opens it there, and closing it goes back to its mark, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page, FOLDED_PLAN);
    await goToSection(page, 7);

    await page.keyboard.press("f");
    await expect(sectionHeading(page, 7)).toBeHidden();
    await expect.poll(() => lineOffBy(page, inPlan(page, DETAIL_MARK))).toBeLessThan(12);
    await expect(page.getByRole("button", { name: "Show detail" })).toBeInViewport();
  });

  test(`a pick inside a folded detail wins over the swipe before it, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page, FOLDED_PLAN);
    await page.setViewportSize(OPEN_SIDEWAYS);
    const section = page.getByRole("option", { name: /^Section 7/ });
    await tapDuringCoast(page, sectionHeading(page, 1), section);
    await expect.poll(() => lineOffBy(page, sectionHeading(page, 7))).toBeLessThan(12);
  });

  test(`a search match inside a folded detail opens it there, in ${view}`, async ({
    daemon,
    page,
  }) => {
    const plan = FOLDED_PLAN.replace("## Section 7", "The marmalade comes last.\n\n## Section 7");
    await openIn(view, daemon, page, plan);
    await page.keyboard.press("/");
    await page.getByRole("textbox", { name: "Search plan" }).pressSequentially("marmalade");
    await page.keyboard.press("Enter");
    await expect.poll(() => lineOffBy(page, inPlan(page, "marmalade"))).toBeLessThan(12);
  });

  test(`f brings the line to a folded detail's mark, in ${view}`, async ({ daemon, page }) => {
    await openIn(view, daemon, page, FOLDED_PLAN);
    await page.keyboard.press("f");
    await expect.poll(() => lineOffBy(page, inPlan(page, DETAIL_MARK))).toBeLessThan(12);
    await expect(page.getByRole("button", { name: "Hide detail" })).toBeInViewport();
  });

  test(`a heading link into a folded detail opens it there, in ${view}`, async ({
    daemon,
    page,
  }) => {
    const id = await daemon.seed({ plan: FOLDED_PLAN });
    await page.goto("/");
    await planSurface(page);
    if (view === "preview") await showPreview(page);

    await page.goto(`/?review=${id}&heading=section-7`);
    await expect(sectionHeading(page, 7)).toBeVisible();
    await expect(readingLine(page)).toBeVisible();
    await expect.poll(() => lineOffBy(page, sectionHeading(page, 7))).toBeLessThan(12);
  });
}

test("the source view's header covers none of the first line's pane", async ({ daemon, page }) => {
  await openIn("source", daemon, page);
  const header = page.locator(PLAN_SURFACE).locator("[data-diffs-header]");
  for (const size of Object.values(POSES)) {
    await page.setViewportSize(size);
    expect(await lineOffBy(page, inPlan(page, "# Plan"))).toBeLessThan(1);
    const { y, height } = (await header.boundingBox())!;
    // The ring around the pane is half a pixel wide.
    expect((await readingLine(page).boundingBox())!.y - 0.5).toBeGreaterThanOrEqual(y + height);
  }
});

test("switching the view keeps the current line", async ({ daemon, page }) => {
  await openIn("preview", daemon, page);
  await goToSection(page, 4);

  await page.getByRole("button", { name: "Source" }).tap();
  await expect(page.locator(PLAN_PREVIEW)).toHaveCount(0);
  await expect.poll(() => lineOffBy(page, sectionHeading(page, 4))).toBeLessThan(12);
  await page.getByRole("button", { name: "Source" }).tap();
  await expect(page.locator(PLAN_PREVIEW)).toBeVisible();
  await expect.poll(() => lineOffBy(page, sectionHeading(page, 4))).toBeLessThan(12);
});

for (const [from, to] of [VIEWS, VIEWS.toReversed()] as [View, View][]) {
  test(`switching from ${from} to ${to} keeps the current line under comments`, async ({
    daemon,
    page,
  }) => {
    const plan = PLAN.replace("## Section 8", "The text being read.\n\n## Section 8");
    const id = await daemon.seed({ plan });
    await daemon.putDraft(id, {
      annotations: [3, 5, 7, 9].map((line) => ({
        id: `ann-${line}`,
        startLine: line,
        endLine: line,
        comment: "Why?\n\n".repeat(6),
      })),
      composerScratches: [{ startLine: 11, endLine: 11, text: "half a thought" }],
    });
    await page.goto("/");
    await planSurface(page);
    await waitPastSafeModeGrace(page);
    await anchorNothing(page);
    if (from === "preview") await showPreview(page);
    await page.setViewportSize(OPEN_SIDEWAYS);
    await page.getByRole("option", { name: /^Section 8/ }).tap();
    await expect.poll(() => lineOffBy(page, sectionHeading(page, 8))).toBeLessThan(12);
    const text = inPlan(page, "The text being read.");
    await pastScrollSettle(page);
    await text.tap();
    await expect.poll(() => lineOffBy(page, text)).toBeLessThan(12);

    await page.getByRole("button", { name: "Source" }).tap();
    await expect(page.locator(PLAN_PREVIEW)).toHaveCount(to === "preview" ? 1 : 0);
    await pastScrollSettle(page);
    expect(await lineOffBy(page, text)).toBeLessThan(12);
  });
}

test("the current line stays when what is above it grows as the line arrives", async ({
  daemon,
  page,
}) => {
  await openIn("preview", daemon, page);
  await anchorNothing(page);
  await page.locator(PLAN_SURFACE).evaluate((el) => {
    // As a picture does that loads just after the line's own scroll.
    const grow = () => {
      el.querySelector<HTMLElement>("h1")!.style.paddingBottom = "400px";
    };
    let still: ReturnType<typeof setTimeout>;
    el.addEventListener("scroll", () => {
      clearTimeout(still);
      still = setTimeout(grow, 50);
    });
    el.addEventListener("scrollend", (event) => event.stopImmediatePropagation(), true);
  });
  await outlineKey(page).tap();
  await page.getByRole("option", { name: /^Section 4/ }).tap();
  await expect
    .poll(() => inPlan(page, /^Plan$/).evaluate((el) => getComputedStyle(el).paddingBottom))
    .toBe("400px");
  await pastScrollSettle(page);
  expect(await lineOffBy(page, sectionHeading(page, 4))).toBeLessThan(12);
});

for (const view of VIEWS) {
  test(`the line rests in view under a tall stack of comments, in ${view}`, async ({
    daemon,
    page,
  }) => {
    const id = await daemon.seed({ plan: PLAN });
    await daemon.putDraft(id, {
      annotations: Array.from({ length: 12 }, (_, i) => ({
        id: `ann-${i}`,
        startLine: 1,
        endLine: 1,
        comment: "Why?",
      })),
    });
    await page.goto("/");
    await planSurface(page);
    await waitPastSafeModeGrace(page);
    if (view === "preview") await showPreview(page);
    await expect(readingLine(page)).toBeVisible();

    const title = inPlan(page, /^(# )?Plan$/);
    const next = sectionHeading(page, 1);
    const surface = page.locator(PLAN_SURFACE);
    const room = async () => (await surface.boundingBox())!.height;
    const above = (await title.boundingBox())!;
    const stack = (await next.boundingBox())!.y - above.y - above.height;
    // The stack fills nine tenths of the plan, so the title is the nearer line, out of sight.
    const height = CLOSED.height + Math.round(stack / 0.9 - (await room()));
    await page.setViewportSize({ width: CLOSED.width, height });
    await expect.poll(room).toBeCloseTo(stack / 0.9, -1);
    // The line rests on the title, at its row's height inside a rim.
    const rowBottom = () =>
      readingLine(page).evaluate((el) => {
        const { top, height } = el.getBoundingClientRect();
        return top + height / 2 + Number.parseFloat(getComputedStyle(el).height) / 2;
      });
    const below = (await untilStill(rowBottom)) - (await surface.boundingBox())!.y;
    // Up to a pixel of the title's row still shows.
    await surface.evaluate((el, by) => (el.scrollTop = by), Math.ceil(below) - 1);
    await pastScrollSettle(page);

    const plan = (await surface.boundingBox())!;
    await expect(next).toBeInViewport();
    const line = (await readingLine(page).boundingBox())!;
    expect(line.y).toBeGreaterThanOrEqual(plan.y);
    expect(line.y + line.height).toBeLessThanOrEqual(plan.y + plan.height);
  });
}

for (const [lines, pose] of [
  [5, "CLOSED"],
  [60, "CLOSED"],
  [1200, "CLOSED"],
  [60, "OPEN_SIDEWAYS"],
] as const) {
  test(`the "+" covers no line number in a plan of ${lines} lines, ${pose}`, async ({
    daemon,
    page,
  }) => {
    await openIn("source", daemon, page, Array.from({ length: lines }, () => "Text.").join("\n"));
    await page.setViewportSize(POSES[pose]);
    const plus = (await readingLine(page).getByRole("button").boundingBox())!;
    const leftmost = await page.locator(PLAN_SURFACE).evaluate((el) => {
      const view = el.querySelector(".diffview")!;
      const root = view.shadowRoot ?? view.querySelector("*")!.shadowRoot!;
      const text = document.createRange();
      return Math.min(
        ...[...root.querySelectorAll("[data-line-number-content]")].map((number) => {
          text.selectNodeContents(number);
          return text.getBoundingClientRect().left;
        }),
      );
    });
    expect(leftmost).toBeGreaterThanOrEqual(plus.x + plus.width);
  });
}

test("every entry of the menu starts its words at the same place", async ({ daemon, page }) => {
  await openIn("source", daemon, page);
  await moreActions(page).tap();
  const startOf = (name: string) =>
    page
      .getByRole("menuitem", { name })
      .first()
      .evaluate((item, name) => {
        const walk = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
        while (!walk.nextNode()?.textContent?.includes(name));
        const text = document.createRange();
        text.selectNodeContents(walk.currentNode);
        return text.getBoundingClientRect().left;
      }, name);
  await untilStill(() => startOf("Reject"));
  const reject = await startOf("Reject");
  expect(await startOf("Approve")).toBeCloseTo(reject, 0);
  expect(await startOf("Select lines")).toBeCloseTo(reject, 0);
});

const ITEMS = `# Plan\n\n${Array.from({ length: 40 }, (_, i) => `- Item ${i + 1}`).join("\n")}\n`;
const itemBox = (page: Page, view: View, n: number) =>
  lineBox(page, view, view === "source" ? `- Item ${n}` : `Item ${n}`);

const planItem = (page: Page, n: number) => inPlan(page, new RegExp(`^(- )?Item ${n}$`));

/** Selects from item `first` to item `last`, the line on `last` and at rest. */
async function selectItems(page: Page, first = 12, last = 15): Promise<void> {
  const pick = async (n: number, key: "j" | "k") => {
    const line = planItem(page, n);
    while (!(await line.boundingBox()) || (await lineOffBy(page, line)) > 8)
      await page.keyboard.press(key);
  };
  // Short of item 12, so only the last steps wait for the line to come to rest.
  for (let step = 0; step < 10; step++) await page.keyboard.press("j");
  await pick(first, "j");
  await page.keyboard.press("Shift+V");
  await pick(last, last > first ? "j" : "k");
}

for (const view of VIEWS) {
  for (const [pose, size] of Object.entries(POSES)) {
    test(`the pane stretches over the selected lines, and the bar at the plan's foot takes its sides, ${pose}, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openIn(view, daemon, page, ITEMS);
      await page.setViewportSize(size);
      await selectItems(page);

      const pane = await expectOver(
        page.locator(HELD_GLASS),
        await itemBox(page, view, 12),
        await itemBox(page, view, 15),
      );
      await expect(page.locator("[data-glass]")).toHaveCount(1);
      const plan = await planBox(page);
      expect(pane.left).toBeCloseTo(plan.left + 4, 0);
      expect(pane.right).toBeCloseTo(
        Math.min((await columnRight(page, view)) + 8, plan.right - 4),
        0,
      );
      const plus = readingLine(page).getByRole("button", { name: "Add a comment" });
      expect(middle((await plus.boundingBox())!)).toBeCloseTo(
        middle((await readingLine(page).boundingBox())!),
        0,
      );

      const bar = await edges(selection(page));
      expect(bar.left).toBeCloseTo(pane.left, 0);
      expect(bar.right).toBeCloseTo(pane.right, 0);
      expect(bar.bottom).toBeCloseTo(plan.bottom - 4, 0);
      const count = await edges(selection(page).getByText("4 lines"));
      const comment = await edges(selection(page).getByRole("button", { name: "Comment" }));
      expect(count.left - bar.left).toBeLessThan(20);
      // Its corners nest round its last key's.
      const inset = bar.right - comment.right;
      expect(inset).toBeCloseTo(4, 0);
      const corner = (target: Locator) =>
        target.evaluate((el) => Number.parseFloat(getComputedStyle(el).borderBottomRightRadius));
      expect(await corner(selection(page))).toBeCloseTo(
        (await corner(selection(page).getByRole("button", { name: "Comment" }))) + inset,
        0,
      );
    });

    test(`a comment's box joins the glass over its lines, ${pose}, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openIn(view, daemon, page, ITEMS);
      await page.setViewportSize(size);
      await selectItems(page);
      await selection(page).getByRole("button", { name: "Comment" }).tap();

      await expectJoined(page);
      await expectOver(
        page.locator(HELD_GLASS),
        await itemBox(page, view, 12),
        await itemBox(page, view, 15),
      );
    });
  }
}

for (const view of VIEWS) {
  for (const [way, first, last, side] of [
    ["down", 12, 15, "top"],
    ["up", 15, 12, "bottom"],
  ] as const) {
    test(`the glass keeps to the line a selection running ${way} started on in every frame of a swipe, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openIn(view, daemon, page, ITEMS);
      await selectItems(page, first, last);
      await pastScrollSettle(page);
      await expectOver(
        page.locator(HELD_GLASS),
        await itemBox(page, view, 12),
        await itemBox(page, view, 15),
      );

      // How far that line stands from the nearer end of the pane, less the gap at rest, frame by
      // frame. It is at the pane's other end once the current line has passed it.
      const other = await planItem(page, last).elementHandle();
      await planItem(page, first).evaluate(
        (line, { glass, side, other }) => {
          const pane = document.querySelector(glass)!;
          const gap = (to: Element, end: "top" | "bottom") =>
            pane.getBoundingClientRect()[end] - to.getBoundingClientRect()[end];
          const otherSide = side === "top" ? "bottom" : "top";
          const rest = gap(line, side);
          const otherRest = gap(other!, otherSide);
          const record = window as unknown as { offBy: number[] };
          record.offBy = [];
          const sample = () => {
            const off = Math.min(
              Math.abs(gap(line, side) - rest),
              Math.abs(gap(line, otherSide) - otherRest),
            );
            record.offBy.push(Math.round(off * 10) / 10);
            requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        },
        { glass: HELD_GLASS, side, other },
      );

      const plan = (await page.locator(PLAN_SURFACE).boundingBox())!;
      const from = { x: plan.x + plan.width / 2, y: plan.y + plan.height * 0.6 };
      const hand = await finger(page);
      // The first carries the current line past the one the selection started on.
      for (const by of way === "down" ? [150, -47, 58, -53] : [-150, 47, -58, 53]) {
        const before = await scrolled(page);
        // Sent together, or on a busy host the press lasts long enough to start a new selection.
        await Promise.all([
          hand.down(from),
          hand.slide({ x: from.x, y: from.y + Math.sign(by) * 20 }, 1),
        ]);
        await hand.slide({ x: from.x, y: from.y + by }, 8);
        await hand.up();
        await pastScrollSettle(page);
        await untilStill(() => edges(page.locator(HELD_GLASS)).then((pane) => pane[side]));
        expect(await scrolled(page)).not.toBe(before);
      }

      const offBy = await page.evaluate(() => (window as unknown as { offBy: number[] }).offBy);
      expect(offBy.filter((px) => px > 3)).toEqual([]);
    });

    test(`a saved comment inside a selection running ${way} keeps its colour, also in a swipe, in ${view}`, async ({
      daemon,
      page,
    }) => {
      const id = await daemon.seed({ plan: ITEMS });
      // Item 13's line.
      const on = { startLine: 15, endLine: 15 };
      await daemon.putDraft(id, { annotations: [{ id: "ann", ...on, comment: "Why?" }] });
      await page.goto("/");
      await planSurface(page);
      await waitPastSafeModeGrace(page);
      if (view === "preview") await showPreview(page);
      await selectItems(page, first, last);
      await pastScrollSettle(page);

      const card = page.locator("[data-annotation-card]");
      // The foot of the card's left side, inside its rounded corner and clear of its words.
      const corner = async () => {
        const { left, bottom } = await edges(card);
        // Playwright's `animations: "disabled"` would end the scroll-driven one that places the
        // glass, and so take the glass off the card.
        return page.screenshot({
          clip: { x: Math.round(left) + 10, y: Math.round(bottom) - 5, width: 4, height: 2 },
        });
      };
      const inSelection = await corner();
      const plan = (await page.locator(PLAN_SURFACE).boundingBox())!;
      const from = { x: plan.x + plan.width / 2, y: plan.y + plan.height * 0.6 };
      const hand = await finger(page);
      const by = way === "down" ? -47 : 47;
      // Sent together, or on a busy host the press lasts long enough to start a new selection.
      await Promise.all([
        hand.down(from),
        hand.slide({ x: from.x, y: from.y + Math.sign(by) * 20 }, 1),
      ]);
      await hand.slide({ x: from.x, y: from.y + by }, 8);
      const inSwipe = await corner();
      await hand.up();
      await pastScrollSettle(page);

      await selection(page).getByRole("button", { name: "Cancel" }).tap();
      await expect(page.locator(HELD_GLASS)).toHaveCount(0);
      // The held fill fades.
      await expect.poll(async () => inSelection.equals(await corner())).toBe(true);
      expect(inSwipe.equals(inSelection)).toBe(true);
    });
  }
}

test("the selection's keys fit a finger and show a keyboard's focus", async ({ daemon, page }) => {
  await openIn("preview", daemon, page);
  await page.keyboard.press("Shift+V");
  const look = (key: Locator) =>
    key.evaluate((el) => {
      const { backgroundColor, boxShadow } = getComputedStyle(el);
      return backgroundColor + boxShadow;
    });
  for (const name of ["Cancel", "Comment"]) {
    const key = selection(page).getByRole("button", { name });
    expect((await key.boundingBox())!.height).toBe(44);
    const resting = await look(key);
    await key.focus();
    await expect.poll(() => look(key)).not.toBe(resting);
  }
});

test("one line of a long paragraph is selected after each swipe", async ({ daemon, page }) => {
  await openIn("preview", daemon, page, `# Plan\n\n${PROSE.repeat(40).trim()}\n`);
  const plan = (await page.locator(PLAN_SURFACE).boundingBox())!;
  const from = { x: plan.x + plan.width / 2, y: plan.y + plan.height * 0.8 };
  const hand = await finger(page);
  for (let swipe = 0; swipe < 4; swipe++) {
    await hand.down(from);
    await hand.slide({ x: from.x, y: from.y - 90 });
    await hand.up();
    await pastScrollSettle(page);
    await moreActions(page).tap();
    await page.getByRole("menuitem", { name: "Select lines" }).tap();
    await expect(selection(page)).toContainText("1 line");
    await selection(page).getByRole("button", { name: "Cancel" }).tap();
    await expect(selection(page)).toHaveCount(0);
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
});

test("a wide table still pans sideways", async ({ daemon, page }) => {
  const cells = Array.from({ length: 9 }, (_, i) => `a_long_cell_number_${i}`).join(" | ");
  const rule = Array.from({ length: 9 }, () => "---").join(" | ");
  const plan = `# Plan\n\n| ${cells} |\n| ${rule} |\n| ${cells} |\n`;
  await openIn("preview", daemon, page, plan);
  const table = page.locator(PLAN_PREVIEW).locator("table");
  const box = (await table.boundingBox())!;
  const hand = await finger(page);
  await hand.down({ x: 300, y: middle(box) });
  await hand.slide({ x: 120, y: middle(box) });
  await hand.up();
  await expect
    .poll(() =>
      table.evaluate((el) => {
        let left = 0;
        for (let at: Element | null = el; at; at = at.parentElement) left += at.scrollLeft;
        return left;
      }),
    )
    .toBeGreaterThan(50);
  await expect(composer(page)).toHaveCount(0);
});

for (const view of VIEWS) {
  test(`a link and a saved comment's keys take their own taps, in ${view}`, async ({
    daemon,
    page,
  }) => {
    const origin = new URL(daemon.url).origin;
    const id = await daemon.seed({ plan: `# Plan\n\nText.\n\n[the notes](${origin}/) say.\n` });
    await daemon.putDraft(id, {
      annotations: [{ id: "a", startLine: 1, endLine: 1, comment: "Why?" }],
    });
    await page.goto("/");
    await planSurface(page);
    await waitPastSafeModeGrace(page);
    if (view === "preview") await showPreview(page);

    const hand = await finger(page);
    const tap = async (at: Locator) => {
      await hand.tap(await pressPoint(at));
    };
    const opened = page.waitForEvent("popup", { timeout: 5000 });
    await tap(inPlan(page, "the notes"));
    await opened;
    await expect(composer(page)).toHaveCount(0);

    await tap(page.getByRole("button", { name: "Edit", exact: true }).first());
    await expect(page.getByRole("dialog", { name: "Edit comment" })).toBeVisible();
  });
}

for (const view of VIEWS) {
  test(`a tap on the plan that closes the outline does nothing else, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openPlan(daemon, page);
    await page.setViewportSize(OPEN);
    if (view === "preview") await showPreview(page);
    const list = page.getByRole("listbox");
    const surface = page.locator(PLAN_SURFACE);
    const size = (await surface.boundingBox())!;
    // Clear of the float, which drops from the plan's start.
    const beside = { position: { x: size.width - 40, y: size.height - 200 } };

    await outlineKey(page).tap();
    await expect(list).toBeVisible();
    await surface.tap(beside);
    await expect(list).toHaveCount(0);
    await expect(composer(page)).toHaveCount(0);

    // The key closes it without opening it again.
    await outlineKey(page).tap();
    await expect(list).toBeVisible();
    await outlineKey(page).tap();
    await expect(list).toHaveCount(0);

    // Another control does its own job on the first tap.
    await outlineKey(page).tap();
    await expect(list).toBeVisible();
    await requestChanges(page).tap();
    const cancel = page.getByRole("dialog").getByRole("button", { name: "Cancel" });
    await expect(cancel).toBeVisible();
    await expect(list).toHaveCount(0);
    await cancel.tap();
    await expect(cancel).toHaveCount(0);

    const before = await scrolled(page);
    await surface.tap(beside);
    await expect.poll(() => scrolled(page)).not.toBe(before);
  });
}

/** Scroll the plan by 200px with a finger, beside an open outline. */
async function scrollByFinger(page: Page): Promise<void> {
  const surface = page.locator(PLAN_SURFACE);
  const box = (await surface.boundingBox())!;
  const from = { x: box.x + box.width - 40, y: box.y + box.height - 200 };
  const hand = await finger(page);
  await hand.drag(from, { x: from.x, y: from.y - 200 });
  await expect.poll(() => surface.evaluate((el) => el.scrollTop)).toBeGreaterThan(50);
}

test("a finger scrolls the plan under the open outline", async ({ daemon, page }) => {
  await openPlan(daemon, page);
  await page.setViewportSize(OPEN);
  await outlineKey(page).tap();
  await expect(page.getByRole("listbox")).toBeVisible();

  await scrollByFinger(page);
  await expect(composer(page)).toHaveCount(0);
});

test("Enter opens a link in the plan after a scroll under the outline and Escape", async ({
  daemon,
  page,
}) => {
  const origin = new URL(daemon.url).origin;
  await openPlan(daemon, page, PLAN.replace(PROSE, `See [the notes](${origin}/). ${PROSE}`));
  await page.setViewportSize(OPEN);
  await showPreview(page);
  await outlineKey(page).tap();
  const list = page.getByRole("listbox");
  await expect(list).toBeVisible();
  await scrollByFinger(page);
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);

  await page.getByRole("link", { name: "the notes" }).focus();
  const opened = page.waitForEvent("popup", { timeout: 5000 });
  await page.keyboard.press("Enter");
  await opened;
});

const OTHER_DEVICES = {
  "an ordinary iPhone": { screen: { width: 402, height: 874 }, viewport: CLOSED },
  "an iPad": { screen: { width: 820, height: 1180 }, viewport: OPEN_SIDEWAYS },
};
for (const [device, sizes] of Object.entries(OTHER_DEVICES)) {
  test.describe(device, () => {
    test.use(sizes);

    test("the page is not marked as a Duo's, and a tap on a line comments on it", async ({
      daemon,
      page,
    }) => {
      await openPlan(daemon, page);
      await expect(page.locator("html")).not.toHaveAttribute("data-duo");
      await showPreview(page);
      await expect(readingLine(page)).toHaveCount(0);
      await sectionHeading(page, 1).tap();
      await expect(composer(page)).toContainText("Line 3");
      const field = composer(page).getByRole("textbox");
      await field.tap();
      await expect(field).toBeFocused();
      await expect(page.locator("html")).not.toHaveAttribute("data-typing");
    });
  });
}
