// A finger on the page, through the browser's own input: it scrolls, flings and taps as a
// real one does, which synthetic pointer events can't.
import type { Page } from "@playwright/test";

type Point = { x: number; y: number };

export interface Finger {
  down(at: Point): Promise<void>;
  /** Slide to `to` in `steps` frames. */
  slide(to: Point, steps?: number): Promise<void>;
  /** Lands at `from`, slides to `to` and rests there before it lifts, so no fling follows. */
  drag(from: Point, to: Point): Promise<void>;
  /** A second finger lands at `to`. */
  join(to: Point): Promise<void>;
  /** Every finger lifts. */
  up(): Promise<void>;
  /** Lands and lifts without waiting for the page in between, which on a busy computer can
   * take long enough to make a hold of it. */
  tap(at: Point): Promise<void>;
}

export async function finger(page: Page): Promise<Finger> {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", touchPoints: Point[]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  let at: Point = { x: 0, y: 0 };
  const hand: Finger = {
    async down(to) {
      at = to;
      await send("touchStart", [to]);
    },
    async slide(to, steps = 10) {
      const from = at;
      for (let step = 1; step <= steps; step++) {
        const part = step / steps;
        at = { x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part };
        await send("touchMove", [at]);
        await page.evaluate(() => new Promise(requestAnimationFrame));
      }
    },
    async drag(from, to) {
      await hand.down(from);
      await hand.slide(to);
      // Chromium takes a fling's speed from the last 100 ms.
      await hand.slide(to, 8);
      await hand.up();
    },
    async join(to) {
      await send("touchStart", [at, to]);
    },
    async up() {
      await send("touchEnd", []);
    },
    async tap(to) {
      await Promise.all([send("touchStart", [to]), send("touchEnd", [])]);
    },
  };
  return hand;
}
