// The panes of glass that mark the plan's lines in either view (components/Glass.svelte),
// and the boxes they are measured against.

import type { Locator, Page } from "@playwright/test";

import { expect } from "@test/e2e/support/fixtures.ts";
import { PLAN_PREVIEW, PLAN_SURFACE } from "@test/e2e/support/source-view.ts";

export const VIEWS = ["preview", "source"] as const;
export type View = (typeof VIEWS)[number];

/** The pane that points at a line. */
export const CLEAR_GLASS = `${PLAN_SURFACE} [data-glass="clear"]`;
/** The pane that holds lines for a comment. */
export const HELD_GLASS = `${PLAN_SURFACE} [data-glass="held"]`;
/** The bar on the keyboard's line. */
export const INK_BAR = `${PLAN_SURFACE} [data-ink-bar]`;

export interface Edges {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** How far a pane stands past its lines, above and below. */
const RIM = 2;

export const edges = (target: Locator): Promise<Edges> =>
  target.evaluate((el) => {
    const { top, bottom, left, right } = el.getBoundingClientRect();
    return { top, bottom, left, right };
  });

/** Every edge to the nearest pixel, so that two boxes compare whole. */
export const rounded = ({ top, bottom, left, right }: Edges): Edges => ({
  top: Math.round(top),
  bottom: Math.round(bottom),
  left: Math.round(left),
  right: Math.round(right),
});

/** The box of the line that starts with `text`: its row in the source view, and its visual
 * line, at least a line height tall, in the preview. */
export function lineBox(page: Page, view: View, text: string): Promise<Edges> {
  return page.evaluate(
    ({ view, text, preview }) => {
      const starts = (el: Element) => el.textContent?.trim().startsWith(text) === true;
      if (view === "source") {
        const root = document.querySelector(".diffview")?.shadowRoot;
        const row = [...(root?.querySelectorAll("[data-content] [data-line]") ?? [])].find(starts);
        if (!row) throw new Error(`no row starts with "${text}"`);
        const { top, bottom, left, right } = row.getBoundingClientRect();
        return { top, bottom, left, right };
      }

      const walker = document.createTreeWalker(
        document.querySelector(preview) as Element,
        NodeFilter.SHOW_TEXT,
      );
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.textContent?.trim().startsWith(text)) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getClientRects()[0] as DOMRect;
        const middle = (rect.top + rect.bottom) / 2;
        const lineHeight = getComputedStyle(document.querySelector(preview) as Element).lineHeight;
        const half = Math.max(rect.height, Number.parseFloat(lineHeight)) / 2;
        return { top: middle - half, bottom: middle + half, left: rect.left, right: rect.right };
      }
      throw new Error(`no line starts with "${text}"`);
    },
    { view, text, preview: PLAN_PREVIEW },
  );
}

/** Where the reading column ends: the preview's text column, and the source view's code
 * blocks at their widest. */
export function columnRight(page: Page, view: View): Promise<number> {
  return page.evaluate(
    ({ view, preview }) => {
      if (view === "preview") {
        const root = document.querySelector(preview) as Element;
        return (
          root.getBoundingClientRect().right -
          Number.parseFloat(getComputedStyle(root).paddingInlineEnd)
        );
      }
      const content = document
        .querySelector(".diffview")
        ?.shadowRoot?.querySelector("[data-content]") as Element;
      const style = getComputedStyle(content);
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const code = content.closest("[data-code]") as Element;
      return (
        content.getBoundingClientRect().left +
        code.scrollLeft +
        Number.parseFloat(style.paddingInlineStart) +
        Number.parseFloat(style.getPropertyValue("--caret-card-inset")) * rem +
        Number.parseFloat(style.getPropertyValue("--caret-read-max"))
      );
    },
    { view, preview: PLAN_PREVIEW },
  );
}

/** The middle of the line the bar is on, or is gliding to. */
export const barMiddle = (page: Page): Promise<number> =>
  page.locator(INK_BAR).evaluate((el) => {
    if (!(el instanceof HTMLElement) || el.parentElement === null) throw new Error("no bar");
    const { top, height } = el.style;
    const layer = el.parentElement.getBoundingClientRect().top;
    return layer + Number.parseFloat(top) + Number.parseFloat(height) / 2;
  });

/** The plan's box, its scrollbar left out. */
export const planBox = (page: Page): Promise<Edges> =>
  page.locator(PLAN_SURFACE).evaluate((el) => {
    const { top, left } = el.getBoundingClientRect();
    return { top, left, right: left + el.clientWidth, bottom: top + el.clientHeight };
  });

export const middle = ({ top, bottom }: Edges): number => (top + bottom) / 2;

/** A new comment's box. */
export const composer = (page: Page): Locator =>
  page.getByRole("dialog", { name: "Add a comment" });

/** Waits for `pane` to lie over `first` through `last`, and returns its edges. */
export async function expectOver(pane: Locator, first: Edges, last: Edges = first): Promise<Edges> {
  await expect
    .poll(async () => {
      const at = await edges(pane);
      return Math.max(
        Math.abs(at.top - (first.top - RIM)),
        Math.abs(at.bottom - (last.bottom + RIM)),
      );
    })
    .toBeLessThan(1.5);
  return edges(pane);
}

/** Waits until the panes have rested as long as a glide takes, after which a step to a near
 * line glides again (glideTo in ui/src/lib/glass.ts holds the same deadline). */
export async function atRest(page: Page): Promise<void> {
  const rested = await page.evaluate(() => {
    const glide = getComputedStyle(document.documentElement).getPropertyValue("--dur-state");
    return performance.now() + Number.parseFloat(glide) * (glide.trim().endsWith("ms") ? 1 : 1000);
  });
  await page.waitForFunction((t) => performance.now() > t, rested);
}

/** Records, on every frame from the call on, how far each clear pane, bar and "+" is drawn
 * from the line it is on. What it returns stops the record and gives the frames of the lines
 * taken in quick succession: one after a pause may glide. */
export async function drawnApart(page: Page): Promise<() => Promise<number[]>> {
  await page.evaluate(
    (overlays) => {
      const last = new Map<string, { top: string; at: number; quick: boolean }>();
      const apart: number[] = [];
      const sample = () => {
        const now = performance.now();
        for (const selector of overlays) {
          const el = document.querySelector<HTMLElement>(selector);
          if (el === null) {
            last.delete(selector);
            continue;
          }
          const { top } = el.style;
          let on = last.get(selector);
          if (on?.top !== top) {
            // Under --dur-state by more than a frame, since a frame can show a change late.
            const since = on === undefined ? Number.POSITIVE_INFINITY : now - on.at;
            on = { top, at: on === undefined ? Number.NEGATIVE_INFINITY : now, quick: since < 120 };
            last.set(selector, on);
          }
          if (on.quick)
            apart.push(
              Math.abs(Number.parseFloat(getComputedStyle(el).top) - Number.parseFloat(top)),
            );
        }
        frame = requestAnimationFrame(sample);
      };
      let frame = requestAnimationFrame(sample);
      Object.assign(window, {
        stopDrawnApart: () => {
          cancelAnimationFrame(frame);
          return apart;
        },
      });
    },
    [CLEAR_GLASS, INK_BAR, `${PLAN_SURFACE} .preview-plus`],
  );
  return () =>
    page.evaluate(() => (window as unknown as { stopDrawnApart(): number[] }).stopDrawnApart());
}

/** Waits for the open comment box to stand 3px under the held pane, on its two sides, with
 * the corners between them tight, and returns its edges. */
export async function expectJoined(page: Page, pane = page.locator(HELD_GLASS)): Promise<Edges> {
  await expect
    .poll(async () => {
      const [glass, box] = [await edges(pane), await edges(composer(page))];
      return [box.left - glass.left, box.right - glass.right, box.top - glass.bottom].map(
        Math.round,
      );
    })
    .toEqual([0, 0, 3]);
  const corners = (target: Locator, side: "Top" | "Bottom") =>
    target.evaluate(
      (el, side) => [
        getComputedStyle(el)[`border${side}LeftRadius`],
        getComputedStyle(el)[`border${side}RightRadius`],
      ],
      side,
    );
  await expect.poll(() => corners(pane, "Bottom")).toEqual(["4px", "4px"]);
  await expect.poll(() => corners(composer(page), "Top")).toEqual(["4px", "4px"]);
  await expect.poll(() => corners(pane, "Top")).toEqual(["14px", "14px"]);
  return edges(composer(page));
}
