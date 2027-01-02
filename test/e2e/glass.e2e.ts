// The glass over the plan's lines, in both views: which line the clear pane points at, what
// the held one covers, and the comment box that joins it. It needs a real browser for the
// pointer, for where rows, cards and the line numbers lie, and for what is painted over what.
// ui/src/lib/glass.test.ts holds the pure half, which pane shows where, and
// iphone-duo.e2e.ts holds a Duo's line, which moves with the plan's scroll.

import type { Locator, Page } from "@playwright/test";

import { sourceToggle } from "@test/e2e/support/chrome.ts";
import { type Daemon, expect, test, untilStill } from "@test/e2e/support/fixtures.ts";
import {
  atRest,
  barMiddle,
  CLEAR_GLASS,
  columnRight,
  composer,
  drawnApart,
  type Edges,
  edges,
  expectJoined,
  expectOver,
  HELD_GLASS,
  INK_BAR,
  lineBox,
  middle,
  planBox,
  rounded,
  VIEWS,
  type View,
} from "@test/e2e/support/glass.ts";
import {
  glideCounter,
  openPlanForKeys,
  PLAN_PREVIEW,
  PLAN_SURFACE,
  probeColor,
} from "@test/e2e/support/source-view.ts";
import { finger } from "@test/e2e/support/touch.ts";

// Panes are measured where they land. The tests of the glide turn motion back on.
test.use({ reducedMotion: "reduce" });

const WIDE_TABLE = [
  "| Name | First | Second | Third |",
  "| --- | --- | --- | --- |",
  `| row | ${["one", "two", "three"].map((w) => `${w} `.repeat(14).trim()).join(" | ")} |`,
].join("\n");
const PLAN = [
  "# The plan",
  ["- Item one", "- Item two", "- Item three", "- Item four", "- Item five"].join("\n"),
  ["```ts", "const first = 1;", "const second = 2;", "const third = 3;", "```"].join("\n"),
  WIDE_TABLE,
  ...Array.from({ length: 20 }, (_, i) => `Closing paragraph ${i + 1}.`),
  "",
].join("\n\n");

async function openIn(view: View, daemon: Daemon, page: Page): Promise<void> {
  await openPlanForKeys(page, daemon, PLAN);
  if (view === "source") return;
  await sourceToggle(page).click();
  await expect(page.locator(PLAN_PREVIEW)).toBeVisible();
}

/** An item's text, which the source view draws after its marker. */
const item = (view: View, name: string) => (view === "source" ? `- Item ${name}` : `Item ${name}`);

/** Moves the mouse onto the line that starts with `text`. */
async function pointAt(page: Page, view: View, text: string): Promise<Edges> {
  const line = await lineBox(page, view, text);
  await page.mouse.move(line.left + 30, middle(line));
  return line;
}

/** Puts the keyboard's line on `text`'s by stepping down to it from the top. */
async function stepTo(page: Page, view: View, text: string): Promise<Edges> {
  await page.keyboard.press("g");
  await page.keyboard.press("g");
  const line = await lineBox(page, view, text);
  for (let at = await barMiddle(page); at < middle(line) - 2; at = await barMiddle(page)) {
    await page.keyboard.press("j");
    await expect.poll(() => barMiddle(page)).toBeGreaterThan(at);
  }
  await expectBar(page, line);
  return line;
}

const expectBar = (page: Page, line: Edges) =>
  expect.poll(async () => Math.abs((await barMiddle(page)) - middle(line))).toBeLessThan(2);

/** The "+" the view draws beside a line: the library's in the source view. */
const plus = (page: Page, view: View) =>
  view === "source"
    ? page.locator(".diffview [data-utility-button]")
    : page.locator(PLAN_SURFACE).getByRole("button", { name: "Add a comment" });

const nextFrame = (page: Page) => page.evaluate(() => new Promise(requestAnimationFrame));

const PLAN_GLASS = `${PLAN_SURFACE} [data-glass]`;
const savedCard = (page: Page) => page.locator("[data-annotation-card]");

/** Waits until `target` looks the same with the glass and without it. */
async function expectUntinted(page: Page, target: Locator, corner = 8): Promise<void> {
  // Inside its rounded corner, past which the glass shows.
  const { left, top } = await edges(target);
  const clip = { x: left + corner, y: top + corner, width: 12, height: 12 };
  const look = (glass: "visible" | "hidden") =>
    page.screenshot({
      clip,
      animations: "disabled",
      style: `[data-glass] { visibility: ${glass} !important; }`,
    });

  await expect.poll(async () => (await look("visible")).equals(await look("hidden"))).toBe(true);
}

for (const view of VIEWS) {
  test(`the clear pane lies over the line under the mouse, from the plan's edge past the column, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    const line = await pointAt(page, view, item(view, "two"));
    const pane = await expectOver(page.locator(CLEAR_GLASS), line);

    expect(pane.left).toBeCloseTo((await planBox(page)).left + 4, 0);
    expect(pane.right).toBeCloseTo((await columnRight(page, view)) + 8, 0);
    await expect(page.locator(HELD_GLASS)).toHaveCount(0);
  });

  test(`the last input leads, and the keyboard's line keeps its bar, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    const pane = page.locator(CLEAR_GLASS);
    const keyed = await stepTo(page, view, item(view, "two"));
    await expectOver(pane, keyed);

    const pointed = await pointAt(page, view, item(view, "four"));
    await expectOver(pane, pointed);
    await expect(plus(page, view)).toBeVisible();
    await expectBar(page, keyed);

    await page.keyboard.press("j");
    const next = await lineBox(page, view, item(view, "three"));
    await expectOver(pane, next);
    await expectBar(page, next);
    await expect(plus(page, view)).toBeHidden();

    await pointAt(page, view, item(view, "five"));
    await expectOver(pane, await lineBox(page, view, item(view, "five")));
    await expect(plus(page, view)).toBeVisible();

    // Off the plan.
    await page.mouse.move(1, 1);
    await expectOver(pane, next);
    await expect(pane).toHaveCount(1);
  });

  test(`a drag holds its lines under one pane, in ${view}`, async ({ daemon, page }) => {
    await openIn(view, daemon, page);
    const from = await pointAt(page, view, item(view, "two"));
    await page.mouse.down();
    const to = await lineBox(page, view, item(view, "four"));
    await page.mouse.move(to.left + 40, middle(to), { steps: 8 });

    await expectOver(page.locator(HELD_GLASS), from, to);
    await expect(page.locator(CLEAR_GLASS)).toHaveCount(0);
    await expect(page.locator(`${HELD_GLASS} .fill`)).toHaveCSS(
      "background-color",
      await probeColor(page, "--accent-wash"),
    );

    await page.mouse.up();
    await expect(composer(page)).toBeVisible();
    await expectOver(page.locator(HELD_GLASS), from, to);
  });

  test(`a keyboard selection holds its lines under one pane, its end marked by the bar, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    const from = await stepTo(page, view, item(view, "two"));
    for (const key of ["V", "j", "j"]) await page.keyboard.press(key);
    const to = await lineBox(page, view, item(view, "four"));

    const pane = page.locator(HELD_GLASS);
    await expectOver(pane, from, to);
    await expectBar(page, to);
    await expect
      .poll(async () => Math.abs(middle(await edges(plus(page, view))) - middle(to)))
      .toBeLessThan(3);
    await expect(page.locator(CLEAR_GLASS)).toHaveCount(0);

    await page.keyboard.press("Escape");
    await expect(pane).toHaveCount(0);
    await expectOver(page.locator(CLEAR_GLASS), to);
  });

  for (const [what, keys] of [
    ["one line", []],
    ["several lines", ["V", "j", "j"]],
  ] as const) {
    test(`the comment box on ${what} joins the glass, in ${view}`, async ({ daemon, page }) => {
      await openIn(view, daemon, page);
      await stepTo(page, view, item(view, "two"));
      for (const key of [...keys, "c"]) await page.keyboard.press(key);

      await expectJoined(page);
      // It grows with its text, and what is under it makes room.
      const field = composer(page).getByRole("textbox", { name: "Comment" });
      for (const text of ["one", "two", "three", "four", "five", "six"]) {
        await field.pressSequentially(text);
        await page.keyboard.press("Enter");
      }
      await expectJoined(page);
      const below = item(view, keys.length === 0 ? "three" : "five");
      await expect
        .poll(async () => {
          const next = await lineBox(page, view, below);
          return next.top - (await edges(composer(page))).bottom;
        })
        .toBeGreaterThanOrEqual(0);
    });
  }

  test(`the clear pane points at another line while a comment is open, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    const held = await stepTo(page, view, item(view, "two"));
    await page.keyboard.press("c");
    await expect(composer(page)).toBeVisible();
    await expectJoined(page);

    await pointAt(page, view, item(view, "two"));
    await expect(page.locator(CLEAR_GLASS)).toHaveCount(0);
    const other = await pointAt(page, view, item(view, "five"));
    await expectOver(page.locator(CLEAR_GLASS), other);
    await expectOver(page.locator(HELD_GLASS), held);
  });

  test.describe("with motion", () => {
    test.use({ reducedMotion: "no-preference" });

    test(`the pane glides between near lines and lands on a far one, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openIn(view, daemon, page);
      const pane = page.locator(CLEAR_GLASS);
      await expectOver(pane, await stepTo(page, view, item(view, "two")));
      await atRest(page);
      const glides = await glideCounter(page, CLEAR_GLASS);

      await page.keyboard.press("j");
      await expectOver(pane, await lineBox(page, view, item(view, "three")));
      expect(await glides()).toBe(1);

      await atRest(page);
      await page.keyboard.press("g");
      await page.keyboard.press("g");
      await expectOver(pane, await lineBox(page, view, view === "source" ? "# The" : "The plan"));
      expect(await glides()).toBe(1);

      await pointAt(page, view, item(view, "two"));
      await expectOver(pane, await lineBox(page, view, item(view, "two")));
      const pointed = await glides();
      await atRest(page);
      await pointAt(page, view, item(view, "three"));
      await expectOver(pane, await lineBox(page, view, item(view, "three")));
      expect(await glides()).toBe(pointed + 1);
    });

    test(`the glass stays on its line through a sweep of the mouse and a held key, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openIn(view, daemon, page);
      const expectInStep = async (frames: number[]) => {
        expect(frames.length).toBeGreaterThan(5);
        expect(Math.max(...frames)).toBeLessThan(1);
      };

      const from = await pointAt(page, view, "Closing paragraph 2.");
      const to = await lineBox(page, view, "Closing paragraph 7.");
      const swept = await drawnApart(page);
      // A paragraph a frame, down and up the five between them, ending on the last.
      for (let step = 0; step <= 25; step++) {
        const down = 5 - Math.abs((step % 10) - 5);
        await page.mouse.move(
          from.left + 30,
          middle(from) + ((middle(to) - middle(from)) * down) / 5,
        );
        await nextFrame(page);
      }
      await expectOver(page.locator(CLEAR_GLASS), to);
      await expectInStep(await swept());

      await stepTo(page, view, item(view, "two"));
      const held = await drawnApart(page);
      for (let i = 0; i < 12; i++) {
        await page.keyboard.down("j");
        await nextFrame(page);
      }
      await page.keyboard.up("j");
      await expectInStep(await held());
    });
  });

  test.describe("in forced colors", () => {
    test.use({ forcedColors: "active" });

    test(`the pane and the bar stay visible, in ${view}`, async ({ daemon, page }) => {
      await openIn(view, daemon, page);
      await stepTo(page, view, item(view, "two"));
      const outline = await page
        .locator(CLEAR_GLASS)
        .evaluate(
          (el) => `${getComputedStyle(el).outlineStyle} ${getComputedStyle(el).outlineWidth}`,
        );
      expect(outline).toBe("solid 1px");
      const [bar, paper] = await page.locator(INK_BAR).evaluate((el) => {
        const canvas = document.body.appendChild(document.createElement("i"));
        canvas.style.cssText = "forced-color-adjust: none; background: Canvas";
        return [el, canvas].map((e) => getComputedStyle(e).backgroundColor);
      });
      expect(bar).not.toBe(paper);
    });
  });

  test.describe("on a phone", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 382, height: 580 } });

    test(`a tap's comment box joins the glass from edge to edge, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openIn(view, daemon, page);
      const line = await lineBox(page, view, item(view, "two"));
      await (await finger(page)).tap({ x: line.left + 60, y: middle(line) });

      await expect(composer(page)).toBeVisible();
      await expectOver(page.locator(HELD_GLASS), await lineBox(page, view, item(view, "two")));
      const box = await expectJoined(page);
      const plan = await planBox(page);
      expect(box.left).toBeCloseTo(plan.left + 4, 0);
      expect(box.right).toBeCloseTo(plan.right - 4, 0);
      await expect(page.locator(CLEAR_GLASS)).toHaveCount(0);
    });

    test(`discarding a tap's comment leaves the clear pane on its line, and sending it leaves no glass, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openIn(view, daemon, page);
      const touch = await finger(page);
      const tapLine = async () => {
        const line = await lineBox(page, view, item(view, "two"));
        await touch.tap({ x: line.left + 60, y: middle(line) });
        await expect(composer(page)).toBeVisible();
      };

      await tapLine();
      await composer(page).getByRole("button", { name: "Discard" }).tap();
      await expect(composer(page)).toHaveCount(0);
      const tappedLine = await lineBox(page, view, item(view, "two"));
      await expectOver(page.locator(CLEAR_GLASS), tappedLine);
      await expectBar(page, tappedLine);
      await expect(page.locator(HELD_GLASS)).toHaveCount(0);

      await tapLine();
      await composer(page).getByRole("textbox", { name: "Comment" }).fill("Why two?");
      await composer(page).getByRole("button", { name: "Comment", exact: true }).tap();
      await expect(savedCard(page)).toBeVisible();
      await expect(page.locator(PLAN_GLASS)).toHaveCount(0);
    });

    test(`a mouse on it gets the clear pane, and a finger none, in ${view}`, async ({
      daemon,
      page,
    }) => {
      await openIn(view, daemon, page);
      const pane = page.locator(CLEAR_GLASS);
      await expectOver(pane, await pointAt(page, view, item(view, "two")));

      const line = await lineBox(page, view, item(view, "four"));
      const touch = await finger(page);
      await touch.down({ x: line.left + 60, y: middle(line) });
      await touch.slide({ x: line.left + 60, y: middle(line) - 60 });
      await touch.up();
      await expect(pane).toHaveCount(0);
    });
  });
}

test("the clear pane keeps the mouse's last line where the source view has no row under it", async ({
  daemon,
  page,
}) => {
  await openIn("source", daemon, page);
  await stepTo(page, "source", "# The");
  const from = await pointAt(page, "source", item("source", "five"));
  const to = await lineBox(page, "source", "Closing paragraph 1.");
  const first = await expectOver(page.locator(CLEAR_GLASS), from);

  // Past a code block's two edges and a table's, a pixel or two at a time.
  const tops = [first.top];
  for (let y = middle(from); y < middle(to); y += 1.5) {
    await page.mouse.move(from.left + 30, y);
    await nextFrame(page);
    tops.push((await edges(page.locator(CLEAR_GLASS))).top);
  }
  expect(tops).toEqual(tops.toSorted((a, b) => a - b));
  await expectOver(page.locator(CLEAR_GLASS), to);

  await page.mouse.move(1, 1);
  await expectOver(page.locator(CLEAR_GLASS), await lineBox(page, "source", "# The"));
});

test("a new version takes the clear pane off a line the mouse is beside but not on", async ({
  daemon,
  page,
}) => {
  await openIn("source", daemon, page);
  const row = await pointAt(page, "source", WIDE_ROW);
  const next = await lineBox(page, "source", "Closing paragraph 1.");
  // Into the margin under the table, a pixel at a time so that no row is skipped.
  for (let y = middle(row); y < row.bottom + 4; y++) await page.mouse.move(row.left + 30, y);
  expect(row.bottom + 4).toBeLessThan(next.top);
  await expectOver(page.locator(CLEAR_GLASS), row);

  const [review] = await daemon.listReviews();
  await daemon.addVersion(review!.id, PLAN.replace("# The plan", "# The plan\n\nA new opening."));
  await expect.poll(() => lineBox(page, "source", "A new opening.").catch(() => null)).toBeTruthy();
  await expect(page.locator(CLEAR_GLASS)).toHaveCount(0);
});

/** Saves a comment on lines "two" to "three" by keyboard. */
async function saveComment(page: Page, view: View): Promise<void> {
  await stepTo(page, view, item(view, "two"));
  for (const key of ["V", "j", "c"]) await page.keyboard.press(key);
  await composer(page).getByRole("textbox", { name: "Comment" }).fill("Why two?");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(composer(page)).toHaveCount(0);
  await expect(savedCard(page)).toBeVisible();
  // The lines under the box's room move up once it closes.
  await untilStill(async () => (await lineBox(page, view, item(view, "five"))).top);
}

for (const view of VIEWS) {
  test(`a saved comment lies over the glass held across it, in ${view}`, async ({
    daemon,
    page,
  }) => {
    await openIn(view, daemon, page);
    await saveComment(page, view);
    const from = await pointAt(page, view, item(view, "one"));
    const to = await lineBox(page, view, item(view, "five"));
    await page.mouse.down();
    await page.mouse.move(from.left + 40, middle(to), { steps: 8 });
    await expectOver(page.locator(HELD_GLASS), from, to);
    await expectUntinted(page, savedCard(page));

    await page.keyboard.press("Escape");
    await page.mouse.up();
  });
}

test("a comment being edited lies over the glass held across it, in source", async ({
  daemon,
  page,
}) => {
  await openIn("source", daemon, page);
  await saveComment(page, "source");
  await savedCard(page).getByRole("button", { name: "Edit" }).click();
  const field = savedCard(page).getByRole("textbox", { name: "Comment" });
  await expect(field).toBeVisible();

  const from = await pointAt(page, "source", item("source", "one"));
  const to = await lineBox(page, "source", item("source", "five"));
  await page.mouse.down();
  await page.mouse.move(from.left + 40, middle(to), { steps: 8 });
  await expectOver(page.locator(HELD_GLASS), from, to);
  await expectUntinted(page, savedCard(page).locator(".composer"));
});

test("a saved comment's rail stands clear of the pane and the bar", async ({ daemon, page }) => {
  await openIn("source", daemon, page);
  await saveComment(page, "source");
  const line = await stepTo(page, "source", item("source", "two"));
  const pane = await expectOver(page.locator(CLEAR_GLASS), line);
  const rail = await edges(page.locator("[data-comment-bracket]"));
  expect(rail.left).toBeGreaterThanOrEqual((await planBox(page)).left);
  expect(rail.right).toBeLessThanOrEqual(pane.left);
});

const WIDE_ROW = "| row | one";

test("over a wide table's row the pane runs to the plan's edge, and the comment box keeps to the column", async ({
  daemon,
  page,
}) => {
  await openIn("source", daemon, page);
  const row = await pointAt(page, "source", WIDE_ROW);
  const plan = await planBox(page);
  expect(row.right).toBeGreaterThan(await columnRight(page, "source"));
  const pane = await expectOver(page.locator(CLEAR_GLASS), row);
  expect(pane.right).toBeCloseTo(plan.right - 4, 0);

  await page.mouse.down();
  await page.mouse.up();
  await expect(composer(page)).toBeVisible();
  const held = await expectOver(page.locator(HELD_GLASS), row);
  expect(held.right).toBeCloseTo(plan.right - 4, 0);
  await expect
    .poll(async () => rounded(await edges(composer(page))))
    .toMatchObject({
      left: Math.round(held.left),
      right: Math.round((await columnRight(page, "source")) + 8),
      top: Math.round(held.bottom + 3),
    });
});

test("the source view's sideways scroll leaves the pane and the comment box where they are", async ({
  daemon,
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 800 });
  await openIn("source", daemon, page);
  await stepTo(page, "source", item("source", "two"));
  await page.keyboard.press("c");
  const box = await expectJoined(page);
  const pane = await edges(page.locator(HELD_GLASS));

  const scrolled = await page.locator(".diffview [data-code]").evaluate((el) => {
    el.scrollLeft = 200;
    return el.scrollLeft;
  });
  expect(scrolled).toBe(200);
  expect(rounded(await edges(page.locator(HELD_GLASS)))).toEqual(rounded(pane));
  expect(rounded(await edges(composer(page)))).toEqual(rounded(box));
});

for (const [where, text] of [
  ["a code block", "const second"],
  ["a table", WIDE_ROW],
] as const) {
  test(`a comment box inside ${where} lies over the line numbers and the block's edge`, async ({
    daemon,
    page,
  }) => {
    await openIn("source", daemon, page);
    const line = await pointAt(page, "source", text);
    await page.mouse.down();
    await page.mouse.up();
    await expect(composer(page)).toBeVisible();
    const pane = await expectOver(page.locator(HELD_GLASS), line);
    await expect
      .poll(async () => (await edges(composer(page))).top)
      .toBeCloseTo(pane.bottom + 3, 0);

    const box = await edges(composer(page));
    expect(box.left).toBeCloseTo(pane.left, 0);
    const owners = await composer(page).evaluate((el, { left, right, top, bottom }) => {
      const y = (top + bottom) / 2;
      return [left + 6, right - 6].map((x) => el.contains(document.elementFromPoint(x, y)));
    }, box);
    expect(owners).toEqual([true, true]);
  });
}

test('the pane is whole where the keyboard hid the source view\'s "+"', async ({
  daemon,
  page,
}) => {
  await openIn("source", daemon, page);
  await stepTo(page, "source", item("source", "two"));
  await pointAt(page, "source", item("source", "three"));
  const plusEdges = await edges(plus(page, "source"));
  await page.keyboard.press("j");
  const line = await lineBox(page, "source", item("source", "three"));
  const pane = await expectOver(page.locator(CLEAR_GLASS), line);
  await expectBar(page, line);

  const pixel = (x: number) =>
    page.screenshot({
      clip: { x: Math.round(x), y: Math.round(middle(plusEdges)), width: 1, height: 1 },
      animations: "disabled",
    });
  expect(
    (await pixel((plusEdges.left + plusEdges.right) / 2)).equals(await pixel(pane.right - 40)),
  ).toBe(true);
});

test('the glass leaves the source view\'s "+" its own colour', async ({ daemon, page }) => {
  await openIn("source", daemon, page);
  await pointAt(page, "source", item("source", "two"));
  await expect(page.locator(CLEAR_GLASS)).toHaveCount(1);
  await expectUntinted(page, plus(page, "source"), 3);
});
