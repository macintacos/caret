// Review switcher (EXC-760): with more than one pending plan the TopBar shows a
// shadcn DropdownMenu whose trigger carries the active title + a count Badge and
// whose items switch the active plan. The open/list/pick interaction is bits-ui
// overlay behavior (portalled, pointer/keyboard driven), so it is proven here in
// a real browser rather than in the happy-dom unit suite (per
// docs/agents/browser-testing.md). Two distinct plans are seeded (distinct
// sessions → two pending reviews) so a switch is observable in the trigger. The
// markdown-title row assertions are e2e for the same reason, and the ellipsis needs
// real layout; the rendering itself is unit-tested in ui/src/lib/title.test.ts. That a
// switch saves neither review's comments onto the other rests on the order the mounted
// app's effects run in; the guard itself is unit-tested in ui/src/state/autosave.test.ts.

import { reviewSwitcher } from "@test/e2e/support/chrome.ts";
import { seedTwoPlansAndOpen } from "@test/e2e/support/decision.ts";
import { titledPlan } from "@test/e2e/support/fixture-plan.ts";
import { expect, test } from "@test/e2e/support/fixtures.ts";
import { planSurface } from "@test/e2e/support/source-view.ts";

test("switches the active plan through the dropdown, both ways", async ({ daemon, page }) => {
  const trigger = await seedTwoPlansAndOpen(daemon, page);

  // The trigger shows a count Badge for the two pending plans, and publishes that
  // count as its accessible description (the name stays the stable "Switch review").
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAccessibleDescription("2 reviews pending");

  await trigger.click();
  await expect(page.getByRole("menuitem", { name: "Plan Alpha" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Plan Beta" })).toBeVisible();

  await page.getByRole("menuitem", { name: "Plan Alpha" }).click();
  await expect(trigger.locator(".title")).toHaveText("Plan Alpha");

  // Switching to Beta proves the wiring isn't a no-op that only ever lands on
  // the initial selection.
  await trigger.click();
  await page.getByRole("menuitem", { name: "Plan Beta" }).click();
  await expect(trigger.locator(".title")).toHaveText("Plan Beta");
});

test("switching reviews leaves each one its own comments and unsent draft", async ({
  daemon,
  page,
}) => {
  const seedCommented = async (name: string) => {
    const id = await daemon.seed({ plan: titledPlan(`Plan ${name}`), cwd: `/tmp/proj-${name}` });
    const draft = {
      annotations: [{ id: `ann-${name}`, startLine: 3, endLine: 3, comment: `note on ${name}` }],
      composerScratches: [{ startLine: 7, endLine: 7, text: `unsent on ${name}` }],
    };
    await daemon.putDraft(id, draft);
    return { id, name, draft };
  };
  const alpha = await seedCommented("Alpha");
  const beta = await seedCommented("Beta");
  await page.goto("/");
  await planSurface(page);

  // A wrong save goes out as the switch happens, before the next review's comment shows.
  for (const { name } of [alpha, beta, alpha]) {
    await reviewSwitcher(page).click();
    await page.getByRole("menuitem", { name: `Plan ${name}` }).click();
    await expect(page.locator(`[data-annotation-card="ann-${name}"]`)).toBeVisible();
  }

  for (const { id, draft } of [alpha, beta]) {
    expect((await daemon.getReview(id)).body).toMatchObject(draft);
  }
});

test("Escape closes the switcher menu, leaving the active plan unchanged", async ({
  daemon,
  page,
}) => {
  const trigger = await seedTwoPlansAndOpen(daemon, page);
  await trigger.click();
  const alpha = page.getByRole("menuitem", { name: "Plan Alpha" });
  await expect(alpha).toBeVisible();

  const before = await trigger.locator(".title").textContent();
  // Retry Escape until the menu closes: bits-ui attaches its dismiss listener a
  // tick after the content becomes visible, so a single immediate press can race
  // it (no fixed sleep — toPass polls the web-first assertion).
  await expect(async () => {
    await page.keyboard.press("Escape");
    await expect(alpha).toHaveCount(0, { timeout: 500 });
  }).toPass();
  await expect(trigger.locator(".title")).toHaveText(before ?? "");
});

test("formats a markdown title in its dropdown row", async ({ daemon, page }) => {
  await daemon.seed({ plan: titledPlan("Plan Alpha"), cwd: "/tmp/proj-alpha" });
  await daemon.seed({ plan: titledPlan("**Bold** and `code`"), cwd: "/tmp/proj-beta" });
  await page.goto("/");
  await planSurface(page);
  const trigger = reviewSwitcher(page);

  await trigger.click();
  const row = page.getByRole("menuitem", { name: "Bold and code" });
  await expect(row.locator(".m-title strong")).toHaveText("Bold");
  await expect(row.locator(".m-title code")).toHaveText("code");
});

test("a long markdown title still ellipsizes in the trigger", async ({ daemon, page }) => {
  const longTitle =
    "**Environment:** `prod` (`https://jira.example.org/a/long/path`, user `someone@example.org`)";
  await daemon.seed({ plan: titledPlan("Plan Alpha"), cwd: "/tmp/proj-alpha" });
  await daemon.seed({ plan: titledPlan(longTitle), cwd: "/tmp/proj-beta" });
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto("/");
  await planSurface(page);

  const trigger = reviewSwitcher(page);
  await trigger.click();
  await page.getByRole("menuitem", { name: /^Environment:/ }).click();

  const title = trigger.locator(".title");
  await expect(title.locator("code").first()).toBeVisible();
  await expect.poll(() => title.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
});
