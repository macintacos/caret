import "@ui/support/setup.ts";
import { afterEach, describe, expect, test } from "bun:test";

import { SCROLL_TAKEOVER_SLOP } from "$lib/diffview/scroll.ts";
import { markFoldStart } from "$lib/foldStart.ts";
import { SCROLL_OFFSET_TOP } from "$lib/layout.ts";
import { blockIndexForLine, holdPlace, holdThroughRewrap, previewTopLine } from "$lib/planPlace.ts";

// happy-dom has no layout, so every rect is stubbed in the viewport space
// getBoundingClientRect reads from.
const rect = (top: number, bottom = top) => new DOMRect(0, top, 0, bottom - top);

const TOP = 100;
const ZONE = TOP + SCROLL_OFFSET_TOP;
const BLOCK = 40;

afterEach(() => {
  document.body.replaceChildren();
});

describe("blockIndexForLine", () => {
  const blocks = [
    { start: 1, end: 3 },
    { start: 5, end: 5 },
    { start: 8, end: 12 },
  ];

  test("returns the block holding the line, on its start, end and inner lines", () => {
    expect(blockIndexForLine(blocks, 1)).toBe(0);
    expect(blockIndexForLine(blocks, 2)).toBe(0);
    expect(blockIndexForLine(blocks, 3)).toBe(0);
    expect(blockIndexForLine(blocks, 10)).toBe(2);
    expect(blockIndexForLine(blocks, 12)).toBe(2);
  });

  test("a one-line block holds its line", () => {
    expect(blockIndexForLine(blocks, 5)).toBe(1);
  });

  test("a line in a gap takes the next block", () => {
    expect(blockIndexForLine(blocks, 4)).toBe(1);
    expect(blockIndexForLine(blocks, 7)).toBe(2);
  });

  test("a line before the first block takes the first", () => {
    expect(blockIndexForLine([{ start: 3, end: 4 }], 1)).toBe(0);
  });

  test("a line past the last block takes the last", () => {
    expect(blockIndexForLine(blocks, 99)).toBe(2);
  });

  test("no blocks gives null", () => {
    expect(blockIndexForLine([], 1) === null).toBe(true);
  });
});

/** A preview of `n` stacked blocks, the first block's top at `firstTop`. Counts
 * every child rect read. */
function preview(n: number, firstTop: number) {
  const box = document.createElement("div");
  const reads = { count: 0 };
  for (let i = 0; i < n; i++) {
    const child = document.createElement("div");
    const top = firstTop + i * BLOCK;
    child.getBoundingClientRect = () => {
      reads.count += 1;
      return rect(top, top + BLOCK);
    };
    box.append(child);
  }
  const blocks = Array.from({ length: n }, (_, i) => ({ start: i * 3 + 1, end: i * 3 + 2 }));
  return { box, blocks, reads };
}

describe("previewTopLine", () => {
  test("returns the start of the block crossing the reading zone, as a linear scan would", () => {
    for (const firstTop of [
      ZONE,
      ZONE - 10,
      ZONE - BLOCK,
      ZONE - BLOCK - 5,
      ZONE - 3 * BLOCK + 1,
    ]) {
      const { box, blocks } = preview(6, firstTop);
      const linear = blocks.find((_, i) => firstTop + (i + 1) * BLOCK > ZONE + 1);
      expect(previewTopLine(TOP, box, blocks)).toBe(linear?.start ?? null);
    }
  });

  test("returns the last block's start when every block sits above the zone", () => {
    const { box, blocks } = preview(4, ZONE - 10 * BLOCK);
    expect(previewTopLine(TOP, box, blocks)).toBe(blocks[3]?.start ?? -1);
  });

  test("reads only the blocks above a closed fold", () => {
    const blocksAbove = 2;
    for (const [firstTop, topBlock] of [
      [ZONE, 0],
      [ZONE - BLOCK, 1],
      [ZONE - 10 * BLOCK, 1],
    ] as const) {
      const { box, blocks } = preview(8, firstTop);
      for (const child of [...box.children].slice(blocksAbove))
        child.getBoundingClientRect = () => rect(0);
      markFoldStart(box, box.children[blocksAbove] ?? null);
      expect(previewTopLine(TOP, box, blocks)).toBe(blocks[topBlock]?.start ?? -1);
    }
  });

  test("returns null with no blocks", () => {
    const { box } = preview(0, 0);
    expect(previewTopLine(TOP, box, [])).toBe(null);
  });

  test("reads at most 11 block rects over a 1,000-block preview", () => {
    const { box, blocks, reads } = preview(1000, ZONE - 500 * BLOCK - 5);
    expect(previewTopLine(TOP, box, blocks)).toBe(blocks[500]?.start ?? -1);
    expect(reads.count).toBeLessThanOrEqual(11);
  });
});

describe("holdPlace", () => {
  /** A hold whose target sits at `targetTop` (mutable) and whose observer the
   * test fires by hand. */
  function arrange() {
    const scroller = document.createElement("div");
    scroller.getBoundingClientRect = () => rect(TOP);
    const content = document.createElement("div");
    const target = document.createElement("div");
    const geo = { targetTop: TOP + 500 };
    target.getBoundingClientRect = () => rect(geo.targetTop - scroller.scrollTop);
    content.append(target);
    scroller.append(content);
    document.body.append(scroller);
    const observer = { fire: () => {}, disconnects: 0, observed: null as Element | null };
    const observe = (el: Element, onResize: () => void) => {
      observer.observed = el;
      observer.fire = onResize;
      return () => {
        observer.disconnects += 1;
      };
    };
    let resolved: Element | null = target;
    const release = holdPlace({ scroller, content, target: () => resolved }, observe);
    return {
      scroller,
      content,
      geo,
      observer,
      release,
      drop: () => {
        resolved = null;
      },
    };
  }

  test("parks the target immediately and watches the content", () => {
    const { scroller, content, observer } = arrange();
    expect(scroller.scrollTop).toBe(500 - SCROLL_OFFSET_TOP);
    expect(observer.observed === content).toBe(true);
  });

  test("re-parks on every content resize", () => {
    const { scroller, geo, observer } = arrange();
    geo.targetTop += 80; // an image above loaded and pushed the target down
    observer.fire();
    expect(scroller.scrollTop).toBe(500 + 80 - SCROLL_OFFSET_TOP);
  });

  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
    test(`a reader's ${type} releases the hold`, () => {
      const { scroller, geo, observer } = arrange();
      document.dispatchEvent(new Event(type));
      expect(observer.disconnects).toBe(1);
      geo.targetTop += 80;
      observer.fire();
      expect(scroller.scrollTop).toBe(500 - SCROLL_OFFSET_TOP);
    });
  }

  test("releases itself when the content is detached", () => {
    const { scroller, content, observer } = arrange();
    content.remove();
    const before = scroller.scrollTop;
    observer.fire();
    expect(observer.disconnects).toBe(1);
    expect(scroller.scrollTop).toBe(before);
  });

  test("releases itself when the target no longer resolves", () => {
    const { observer, drop } = arrange();
    drop();
    observer.fire();
    expect(observer.disconnects).toBe(1);
  });

  test("an observer that fires during observe releases cleanly when the target is gone", () => {
    const scroller = document.createElement("div");
    const content = document.createElement("div");
    scroller.append(content);
    document.body.append(scroller);
    let disconnects = 0;
    const observe = (_el: Element, onResize: () => void) => {
      onResize();
      return () => {
        disconnects += 1;
      };
    };
    holdPlace({ scroller, content, target: () => null }, observe);
    expect(disconnects).toBe(1);
  });

  test("a second release is harmless and disconnects once", () => {
    const { observer, release } = arrange();
    release();
    release();
    document.dispatchEvent(new Event("wheel"));
    expect(observer.disconnects).toBe(1);
  });
});

describe("holdThroughRewrap", () => {
  const OFFSET = 12;
  const POINT = { line: 40, column: 3 };

  /** A hold whose reading line sits at `geo.lineTop` (content space, mutable), whose
   * content width the test sets, and whose observer the test fires by hand. */
  function arrange() {
    const scroller = document.createElement("div");
    scroller.getBoundingClientRect = () => rect(TOP);
    const content = document.createElement("div");
    const geo = { width: 800, lineTop: 2000, text: true };
    content.getBoundingClientRect = () => new DOMRect(0, 0, geo.width, 0);
    scroller.append(content);
    document.body.append(scroller);
    const observer = { fire: () => {}, disconnects: 0 };
    const observed: Element[] = [];
    const observe = (el: Element, onResize: () => void) => {
      observed.push(el);
      observer.fire = onResize;
      return () => {
        observer.disconnects += 1;
      };
    };
    const settle = { run: null as (() => void) | null, ms: 0 };
    const schedule = (fn: () => void, ms: number) => {
      settle.run = fn;
      settle.ms = ms;
      return () => {
        if (settle.run === fn) settle.run = null;
      };
    };
    // The place's point carries the scrollTop it was taken at, so a park shows which
    // take it parked: the line sits `taken` px further down the content.
    const disconnect = holdThroughRewrap(
      {
        scroller,
        content,
        take: () =>
          geo.text
            ? { point: { line: POINT.line, column: scroller.scrollTop }, offset: OFFSET }
            : null,
        lineTop: (point) => (geo.text ? geo.lineTop + point.column - scroller.scrollTop : null),
      },
      observe,
      schedule,
    );
    const scrollTo = (top: number) => {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
    };
    const settled = () => {
      const run = settle.run;
      settle.run = null;
      run?.();
    };
    return { scroller, geo, observer, observed, settle, settled, disconnect, scrollTo };
  }

  const parked = (lineTop: number) => lineTop - TOP - OFFSET;

  test("a width change parks the line taken before it at its offset below the top", () => {
    const { scroller, geo, observer } = arrange();
    geo.width = 500;
    geo.lineTop = 2600;
    observer.fire();
    expect(scroller.scrollTop).toBe(parked(2600));
  });

  test("a height-only resize before any width change parks nothing", () => {
    const { scroller, geo, observer } = arrange();
    geo.lineTop = 2600;
    observer.fire();
    expect(scroller.scrollTop).toBe(0);
  });

  test("after a width change, a height-only resize parks again", () => {
    const { scroller, geo, observer } = arrange();
    geo.width = 500;
    observer.fire();
    geo.lineTop = 2700;
    observer.fire();
    expect(scroller.scrollTop).toBe(parked(2700));
  });

  test("it observes the content", () => {
    const { observed, scroller } = arrange();
    expect(observed.length === 1 && observed[0] === scroller.firstElementChild).toBe(true);
  });

  test("a reader's scroll ends the hold, and a width change before it settles parks nothing", () => {
    const { scroller, geo, observer, scrollTo } = arrange();
    geo.width = 500;
    observer.fire();
    scrollTo(scroller.scrollTop + 300);
    const top = scroller.scrollTop;
    geo.width = 400;
    geo.lineTop = 2900;
    observer.fire();
    expect(scroller.scrollTop).toBe(top);
  });

  test("once scrolling settles, a width change parks the line taken then", () => {
    const { scroller, geo, observer, settle, settled, scrollTo } = arrange();
    scrollTo(300);
    expect(settle.ms).toBeGreaterThan(0);
    settled();
    geo.width = 500;
    geo.lineTop = 2600;
    observer.fire();
    // The line taken at 300 sits 300px further down, at 2900 in the content.
    expect(scroller.scrollTop).toBe(parked(2900));
  });

  test("the park's own scroll keeps the hold", () => {
    const { scroller, geo, observer, scrollTo } = arrange();
    geo.width = 500;
    observer.fire();
    scrollTo(scroller.scrollTop + SCROLL_TAKEOVER_SLOP);
    geo.lineTop = 2700;
    observer.fire();
    expect(scroller.scrollTop).toBe(parked(2700));
  });

  test("with no text, a width change parks nothing", () => {
    const { scroller, geo, observer } = arrange();
    geo.text = false;
    geo.width = 500;
    observer.fire();
    expect(scroller.scrollTop).toBe(0);
  });

  test("the disconnect stops observing and cancels a pending settle", () => {
    const { observer, settle, disconnect, scrollTo } = arrange();
    scrollTo(300);
    disconnect();
    expect(observer.disconnects).toBe(1);
    expect(settle.run).toBeNull();
  });
});
