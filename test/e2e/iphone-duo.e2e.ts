// The iPhone Duo, a folding phone: the review page on its outer and inner screens, and
// through a fold. It needs a real browser for touch, layout at the Duo's own sizes, focus,
// and a plan that rewraps as the window changes under it. ui/src/lib/duo.test.ts holds the
// pure half: which device counts as a Duo, and that the Duo's styles reach no other.
// narrow-regression.e2e.ts holds the layout any other phone takes at the same size.

import type { Page } from "@playwright/test";

import { type Daemon, expect, test, waitPastSafeModeGrace } from "@test/e2e/support/fixtures.ts";
import { planSurface } from "@test/e2e/support/source-view.ts";
import { DUO_SCREEN, DUO_WIDE_PX } from "@ui/src/lib/layout.ts";

// What Safari leaves the page in each pose, with two tabs open.
const CLOSED = { width: 382, height: 580 };
const CLOSED_SIDEWAYS = { width: 594, height: 368 };
const OPEN = { width: 669, height: 819 };
const OPEN_SIDEWAYS = { width: DUO_WIDE_PX, height: 537 };
const POSES = { CLOSED, CLOSED_SIDEWAYS, OPEN, OPEN_SIDEWAYS };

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

async function openPlan(daemon: Daemon, page: Page, plan = PLAN, cwd?: string): Promise<void> {
  await daemon.seed({ plan, ...(cwd === undefined ? {} : { cwd }) });
  await page.goto("/");
  await planSurface(page);
  await waitPastSafeModeGrace(page);
}

const approve = (page: Page) => page.getByRole("button", { name: "Approve", exact: true });
const requestChanges = (page: Page) => page.getByRole("button", { name: /^Request changes/ });
const moreActions = (page: Page) => page.getByRole("button", { name: /^More actions/ });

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
}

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
