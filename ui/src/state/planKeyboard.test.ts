import "@ui/support/setup.ts";
import { beforeEach, describe, expect, test } from "bun:test";

import { createPlanKeyboard, type PlanKeyboardStore } from "@/state/planKeyboard.svelte.ts";
import { type CommentStop, deriveStops, type FocusedStop } from "$lib/diffview/commentStops.ts";
import { type CursorMotion, lineCountOf } from "$lib/diffview/lineCursor.ts";
import { findMatches, type SearchMatch } from "$lib/diffview/planSearch.ts";
import type { CursorPlacement } from "$lib/diffview/types.ts";
import type { SoundEvent } from "$lib/sound.ts";

// A plan whose lines carry known "alpha" matches: line 3 has two, line 5 has one
// (the same fixture DiffPlanView.test.ts uses to prove the "1/3" counter). Split on
// "\n" yields 6 entries — the trailing newline leaves a final "" that is not a match.
const PLAN = "# Title\n\nalpha beta alpha\n\nalpha gamma\n";

function makeStore(over: Partial<PlanKeyboardStore> = {}): PlanKeyboardStore {
  return {
    cursorLine: null,
    visualAnchor: null,
    searchOpen: false,
    searchCommitted: false,
    searchQuery: "",
    searchIndex: -1,
    lastQuery: "",
    searchClosing: false,
    ...over,
  };
}

/** Fake deps around a mutable text/reading control surface, capturing the
 * effects (follow and jump lines, focus/blur counts) and the scheduled close timers
 * so a test can fire them by hand — no real DOM, no real setTimeout. */
function build(
  store: PlanKeyboardStore,
  over: {
    text?: string;
    reading?: number | null;
    headings?: number[];
    halfPage?: number;
    lastLine?: number;
    matchesFor?: (query: string) => SearchMatch[];
    stops?: CommentStop[];
    focused?: FocusedStop | null;
  } = {},
) {
  const stops = over.stops ?? [];
  let focusedStop: FocusedStop | null = over.focused ?? null;
  const followedStops: CommentStop[] = [];
  let text = over.text ?? "";
  let reading: number | null = over.reading ?? null;
  const headings = over.headings ?? [];
  const halfPage = over.halfPage ?? 5;
  const followed: number[] = [];
  const jumped: number[] = [];
  const placed: Array<[number, CursorPlacement]> = [];
  const composerOpens: Array<{ startLine: number; endLine: number }> = [];
  const scheduled: Array<{ fn: () => void; handle: number }> = [];
  const sounds: SoundEvent[] = [];
  const landed: SearchMatch[] = [];
  let nextHandle = 1;
  let focused = 0;
  let blurred = 0;

  const keyboard = createPlanKeyboard(store, {
    lines: () => text.split("\n"),
    headingLines: () => headings,
    readingLine: () => reading,
    halfPage: () => halfPage,
    lastLine: () => over.lastLine ?? lineCountOf(text.split("\n")),
    follow: (line) => followed.push(line),
    matchesFor: over.matchesFor ?? ((query) => findMatches(text.split("\n"), query)),
    followMatch: (m) => {
      landed.push(m);
      followed.push(m.line);
    },
    jump: (line) => jumped.push(line),
    place: (line, where) => placed.push([line, where]),
    openComposer: (startLine, endLine) => {
      composerOpens.push({ startLine, endLine });
      // Mirror the component's openRange, which relocates the cursor onto the opened line.
      store.cursorLine = endLine;
    },
    focusField: () => {
      focused += 1;
    },
    blur: () => {
      blurred += 1;
    },
    setTimer: (fn) => {
      const handle = nextHandle++;
      scheduled.push({ fn, handle });
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (h) => {
      const i = scheduled.findIndex((s) => s.handle === (h as unknown as number));
      if (i >= 0) scheduled.splice(i, 1);
    },
    sound: (e) => sounds.push(e),
    stops: () => stops,
    focusedStop: () => focusedStop,
    setFocusedStop: (s) => {
      focusedStop = s;
    },
    followStop: (s) => followedStops.push(s),
  });

  return {
    keyboard,
    followedStops,
    focused: () => focusedStop,
    followed,
    landed,
    jumped,
    placed,
    composerOpens,
    sounds,
    focusCount: () => focused,
    blurCount: () => blurred,
    pendingTimers: () => scheduled.length,
    setText: (t: string) => {
      text = t;
    },
    setReading: (l: number | null) => {
      reading = l;
    },
    /** Fire (and drain) the scheduled close callbacks, as the collapse timeout would. */
    runTimers: () => {
      for (const { fn } of scheduled.splice(0)) fn();
    },
  };
}

let store: PlanKeyboardStore;

beforeEach(() => {
  store = makeStore();
});

/** The search fields are all back to their closed/unset state. */
function expectSearchReset(): void {
  expect(store.searchOpen).toBe(false);
  expect(store.searchCommitted).toBe(false);
  expect(store.searchQuery).toBe("");
  expect(store.searchIndex).toBe(-1);
}

/** A committed "alpha" search sitting on its first match. */
function committedSearchAtZero() {
  store.searchQuery = "alpha";
  store.searchOpen = true;
  store.searchCommitted = true;
  store.searchIndex = 0;
  return build(store, { text: PLAN });
}

describe("matches", () => {
  test("an empty query matches nothing", () => {
    const { keyboard } = build(store, { text: PLAN });
    expect(keyboard.matches()).toEqual([]);
  });

  test("finds every literal occurrence across the rendered lines", () => {
    store.searchQuery = "alpha";
    const { keyboard } = build(store, { text: PLAN });
    expect(keyboard.matches().map((m) => m.line)).toEqual([3, 3, 5]);
  });
});

describe("openSearch", () => {
  test("opens uncommitted, seeded from the remembered query, and focuses the field", () => {
    store.lastQuery = "beta";
    const h = build(store, { text: PLAN });
    h.keyboard.openSearch();
    expect(store.searchOpen).toBe(true);
    expect(store.searchCommitted).toBe(false);
    expect(store.searchQuery).toBe("beta");
    expect(store.searchIndex).toBe(-1);
    expect(h.focusCount()).toBe(1);
  });

  test("cancels a pending close when reopening mid-collapse", () => {
    store.searchOpen = true;
    const h = build(store, { text: PLAN });
    h.keyboard.closeSearch(); // defers, marks closing
    expect(store.searchClosing).toBe(true);
    expect(h.pendingTimers()).toBe(1);
    h.keyboard.openSearch();
    expect(store.searchClosing).toBe(false);
    expect(h.pendingTimers()).toBe(0);
    expect(store.searchOpen).toBe(true);
  });
});

describe("retrackToNearest", () => {
  test("lands the index on the nearest match at or after the reading position", () => {
    store.searchQuery = "alpha";
    const h = build(store, { text: PLAN, reading: 4 });
    h.keyboard.retrackToNearest();
    // Nearest match on/after line 4 is the line-5 occurrence (index 2).
    expect(store.searchIndex).toBe(2);
  });

  test("seeds from the placed cursor over the reading position", () => {
    store.searchQuery = "alpha";
    store.cursorLine = 1;
    const h = build(store, { text: PLAN, reading: 4 });
    h.keyboard.retrackToNearest();
    // Cursor at line 1 wins over reading 4 → first match (index 0).
    expect(store.searchIndex).toBe(0);
  });
});

describe("commitSearch", () => {
  test("remembers the query, lands the cursor on the nearest match, and blurs", () => {
    store.searchQuery = "alpha";
    const h = build(store, { text: PLAN, reading: 4 });
    h.keyboard.commitSearch();
    expect(store.lastQuery).toBe("alpha");
    expect(store.searchIndex).toBe(2);
    expect(store.cursorLine).toBe(5); // the line-5 match
    expect(h.followed).toEqual([5]);
    expect(store.searchCommitted).toBe(true);
    expect(h.blurCount()).toBe(1);
  });

  test("is a no-op when the query matches nothing", () => {
    store.searchQuery = "zzz";
    const h = build(store, { text: PLAN, reading: 1 });
    h.keyboard.commitSearch();
    expect(store.lastQuery).toBe("");
    expect(store.searchCommitted).toBe(false);
    expect(store.searchIndex).toBe(-1);
    expect(h.followed).toEqual([]);
  });
});

describe("an injected match space", () => {
  const crafted: SearchMatch[] = [
    { line: 3, startCol: 0, endCol: 1 },
    { line: 3, startCol: 4, endCol: 5 },
    { line: 9, startCol: 2, endCol: 3 },
  ];

  test("commit and n/N land on the matches matchesFor returns", () => {
    store.searchQuery = "x";
    const h = build(store, { text: PLAN, reading: 8, matchesFor: () => crafted });
    h.keyboard.commitSearch();
    expect(store.cursorLine).toBe(9);
    h.keyboard.stepSearch(1);
    expect(store.cursorLine).toBe(3);
    h.keyboard.stepSearch(-1);
    expect(store.cursorLine).toBe(9);
  });

  test("each landing hands its exact match to followMatch", () => {
    store.searchQuery = "x";
    const h = build(store, { text: PLAN, reading: 8, matchesFor: () => crafted });
    h.keyboard.commitSearch();
    h.keyboard.stepSearch(1);
    h.keyboard.stepSearch(1);
    expect(h.landed).toEqual([crafted[2], crafted[0], crafted[1]] as SearchMatch[]);
    expect(h.landed[0]).toBe(crafted[2] as SearchMatch);
  });
});

describe("stepSearch", () => {
  test("steps the committed index with wraparound", () => {
    const h = committedSearchAtZero();
    h.keyboard.stepSearch(1); // 0 → 1 (still line 3)
    expect(store.searchIndex).toBe(1);
    h.keyboard.stepSearch(1); // 1 → 2 (line 5)
    expect(store.searchIndex).toBe(2);
    h.keyboard.stepSearch(1); // 2 → 0 (wrap, line 3)
    expect(store.searchIndex).toBe(0);
    expect(h.followed).toEqual([3, 5, 3]);
  });

  test("N wraps backwards past the first match", () => {
    const h = committedSearchAtZero();
    h.keyboard.stepSearch(-1);
    expect(store.searchIndex).toBe(2);
  });

  test("resumes a remembered query from the reading position when the pill is closed", () => {
    store.lastQuery = "alpha";
    const h = build(store, { text: PLAN, reading: 3 });
    h.keyboard.stepSearch(1);
    expect(store.searchOpen).toBe(true);
    expect(store.searchCommitted).toBe(true);
    expect(store.searchQuery).toBe("alpha");
    // From reading line 3, the first match strictly after it is line 5 (index 2).
    expect(store.searchIndex).toBe(2);
    expect(store.cursorLine).toBe(5);
  });

  test("does nothing when closed with no remembered query", () => {
    const h = build(store, { text: PLAN });
    h.keyboard.stepSearch(1);
    expect(store.searchOpen).toBe(false);
    expect(h.followed).toEqual([]);
  });

  test("does nothing when open with no matches", () => {
    store.searchQuery = "zzz";
    store.searchOpen = true;
    store.searchCommitted = true;
    store.searchIndex = -1;
    const h = build(store, { text: PLAN });
    h.keyboard.stepSearch(1);
    expect(store.searchIndex).toBe(-1);
    expect(h.followed).toEqual([]);
  });
});

describe("closeSearch", () => {
  test("blurs at once and defers the reset through the collapse animation", () => {
    store.searchOpen = true;
    store.searchQuery = "alpha";
    const h = build(store, { text: PLAN });
    h.keyboard.closeSearch();
    expect(h.blurCount()).toBe(1);
    expect(store.searchClosing).toBe(true);
    expect(store.searchOpen).toBe(true);
    expect(h.pendingTimers()).toBe(1);
    h.runTimers();
    expect(store.searchOpen).toBe(false);
    expect(store.searchClosing).toBe(false);
    expect(store.searchQuery).toBe("");
  });

  test("keeps the remembered query across a close, so / reopens where you left off", () => {
    store.searchOpen = true;
    store.searchQuery = "alpha";
    store.lastQuery = "alpha";
    const h = build(store, { text: PLAN });
    h.keyboard.closeSearch();
    h.runTimers();
    expect(store.searchQuery).toBe("");
    expect(store.lastQuery).toBe("alpha");
  });
});

describe("cancelClose", () => {
  test("cancels a pending close without resetting the search", () => {
    store.searchOpen = true;
    store.searchQuery = "alpha";
    const h = build(store, { text: PLAN });
    h.keyboard.closeSearch();
    h.keyboard.cancelClose();
    expect(store.searchClosing).toBe(false);
    expect(h.pendingTimers()).toBe(0);
    expect(store.searchOpen).toBe(true);
    expect(store.searchQuery).toBe("alpha");
  });
});

describe("clearForContentSwitch", () => {
  test("drops cursor, visual, and search but keeps the remembered query", () => {
    store.cursorLine = 5;
    store.visualAnchor = 3;
    store.searchOpen = true;
    store.searchQuery = "alpha";
    store.searchIndex = 1;
    store.lastQuery = "alpha";
    const h = build(store, { text: PLAN });
    h.keyboard.clearForContentSwitch();
    expect(store.cursorLine).toBeNull();
    expect(store.visualAnchor).toBeNull();
    expectSearchReset();
    expect(store.lastQuery).toBe("alpha");
  });
});

// Two headings (lines 1 and 5) and three blank lines (2, 4, 6); split on "\n" yields 8
// entries, the last a trailing "" — so lineCount is 7 and `G` must land there, not on 8.
const CURSOR_PLAN = "# Alpha\n\nbody one\n\n## Beta\n\nbody two\n";
const CURSOR_HEADINGS = [1, 5];

describe("moveCursor", () => {
  test("reveals an unplaced cursor at the reading position, then steps from there", () => {
    const h = build(store, { text: CURSOR_PLAN, reading: 3, headings: CURSOR_HEADINGS });
    h.keyboard.moveCursor("down"); // unplaced → reveal at the reading line
    expect(store.cursorLine).toBe(3);
    h.keyboard.moveCursor("down"); // 3 → 4
    expect(store.cursorLine).toBe(4);
    expect(h.followed).toEqual([3, 4]);
  });

  test("G lands on the last real line, not past a trailing newline", () => {
    store.cursorLine = 2;
    const h = build(store, { text: CURSOR_PLAN, headings: CURSOR_HEADINGS });
    h.keyboard.moveCursor("bottom");
    expect(store.cursorLine).toBe(7); // 7 real lines; the trailing "" (would-be 8) is not a row
  });

  test("gg lands on the first line", () => {
    store.cursorLine = 6;
    const h = build(store, { text: CURSOR_PLAN, headings: CURSOR_HEADINGS });
    h.keyboard.moveCursor("top");
    expect(store.cursorLine).toBe(1);
  });

  test("a half-page motion steps by the injected half-page size", () => {
    store.cursorLine = 1;
    const h = build(store, { text: CURSOR_PLAN, headings: CURSOR_HEADINGS, halfPage: 3 });
    h.keyboard.moveCursor("halfDown"); // 1 + 3
    expect(store.cursorLine).toBe(4);
  });

  test("heading motions jump between the heading lines, taking the shared jump", () => {
    store.cursorLine = 1;
    const h = build(store, { text: CURSOR_PLAN, headings: CURSOR_HEADINGS });
    h.keyboard.moveCursor("nextHeading"); // 1 → 5
    expect(store.cursorLine).toBe(5);
    h.keyboard.moveCursor("prevHeading"); // 5 → 1
    expect(store.cursorLine).toBe(1);
    expect(h.jumped).toEqual([5, 1]);
    expect(h.followed).toEqual([]);
  });

  test("stepping and page motions keep the scrolloff follow", () => {
    store.cursorLine = 1;
    const h = build(store, { text: CURSOR_PLAN, headings: CURSOR_HEADINGS, halfPage: 3 });
    h.keyboard.moveCursor("down"); // 1 → 2
    h.keyboard.moveCursor("halfDown"); // 2 → 5
    h.keyboard.moveCursor("top"); // → 1
    expect(h.followed).toEqual([2, 5, 1]);
    expect(h.jumped).toEqual([]);
  });

  test("exactly the two heading motions take the jump — every other motion follows", () => {
    // The whole CursorMotion union, so the EXCLUSION is pinned rather than left to
    // the two cases above: `{`/`}` and `G` navigate somewhere explicit too, and
    // reading JUMP_MOTIONS' rule that broadly would wrongly sweep them in.
    const motions: CursorMotion[] = [
      "down",
      "up",
      "halfDown",
      "halfUp",
      "top",
      "bottom",
      "nextHeading",
      "prevHeading",
      "nextBlank",
      "prevBlank",
    ];
    const jumping = motions.filter((motion) => {
      const h = build(
        { ...store, cursorLine: 3 },
        { text: CURSOR_PLAN, headings: CURSOR_HEADINGS },
      );
      h.keyboard.moveCursor(motion);
      expect(h.jumped.length + h.followed.length).toBe(1); // every motion scrolls exactly once
      return h.jumped.length === 1;
    });
    expect(jumping).toEqual(["nextHeading", "prevHeading"]);
  });

  test("blank-line motions jump between the paragraph boundaries", () => {
    store.cursorLine = 1;
    const h = build(store, { text: CURSOR_PLAN, headings: CURSOR_HEADINGS });
    h.keyboard.moveCursor("nextBlank"); // blanks are 2, 4, 6 → 2
    expect(store.cursorLine).toBe(2);
    h.keyboard.moveCursor("nextBlank"); // 2 → 4
    expect(store.cursorLine).toBe(4);
  });
});

describe("comment stops", () => {
  // Two comments end on line 3; one on line 7, the last line.
  const STOPS = deriveStops(
    [
      {
        line: 3,
        annotations: [
          { id: "a", startLine: 2, endLine: 3 },
          { id: "b", startLine: 3, endLine: 3 },
        ],
      },
      { line: 7, annotations: [{ id: "c", startLine: 7, endLine: 7 }] },
    ],
    [],
    (line) => line,
  );
  const onStop = (id: string, line: number): FocusedStop => ({
    ref: { kind: "comment", id },
    line,
  });
  const stopsBuild = (focused: FocusedStop | null = null) =>
    build(store, { text: CURSOR_PLAN, headings: CURSOR_HEADINGS, stops: STOPS, focused });

  test("j from a comment's last line lands on the comment", () => {
    store.cursorLine = 3;
    const h = stopsBuild();
    h.keyboard.moveCursor("down");
    expect(h.focused()).toEqual(onStop("a", 3));
    expect(store.cursorLine).toBe(3);
    expect(h.followedStops.map((s) => s.ref)).toEqual([{ kind: "comment", id: "a" }]);
  });

  test("k from the next line lands on the line's last comment", () => {
    store.cursorLine = 4;
    const h = stopsBuild();
    h.keyboard.moveCursor("up");
    expect(h.focused()).toEqual(onStop("b", 3));
  });

  test("j and k step between a line's comments, then leave them", () => {
    store.cursorLine = 3;
    const h = stopsBuild(onStop("a", 3));
    h.keyboard.moveCursor("down");
    expect(h.focused()).toEqual(onStop("b", 3));
    h.keyboard.moveCursor("down");
    expect(h.focused() === null).toBe(true);
    expect(store.cursorLine).toBe(4);
    h.keyboard.moveCursor("up");
    h.keyboard.moveCursor("up");
    h.keyboard.moveCursor("up");
    expect(h.focused() === null).toBe(true);
    expect(store.cursorLine).toBe(3);
  });

  test("a comment on the last line is reachable, and j stays on it", () => {
    store.cursorLine = 7;
    const h = stopsBuild();
    h.keyboard.moveCursor("down");
    expect(h.focused()).toEqual(onStop("c", 7));
    h.keyboard.moveCursor("down");
    expect(h.focused()).toEqual(onStop("c", 7));
  });

  test("j in visual mode passes over comments", () => {
    store.cursorLine = 3;
    store.visualAnchor = 2;
    const h = stopsBuild();
    h.keyboard.moveCursor("down");
    expect(h.focused() === null).toBe(true);
    expect(store.cursorLine).toBe(4);
  });

  test.each<CursorMotion>(["halfDown", "top", "bottom", "nextBlank", "nextHeading"])(
    "%s leaves a hovered comment for a line",
    (motion) => {
      store.cursorLine = 3;
      const h = stopsBuild(onStop("a", 3));
      h.keyboard.moveCursor(motion);
      expect(h.focused() === null).toBe(true);
      expect(h.followedStops).toEqual([]);
    },
  );

  test("n leaves a hovered comment for the match", () => {
    store.cursorLine = 3;
    store.lastQuery = "body";
    const h = stopsBuild(onStop("a", 3));
    h.keyboard.stepSearch(1);
    expect(h.focused() === null).toBe(true);
    expect(store.cursorLine).toBe(7);
  });

  test("V on a hovered comment anchors at its last line and leaves it", () => {
    store.cursorLine = 1;
    const h = stopsBuild(onStop("a", 3));
    h.keyboard.enterVisualMode();
    expect(store.visualAnchor).toBe(3);
    expect(h.focused() === null).toBe(true);
  });

  test("c on a hovered comment comments on its anchored lines", () => {
    store.cursorLine = 1;
    const h = stopsBuild(onStop("a", 3));
    h.keyboard.commentCursorLine();
    expect(h.composerOpens).toEqual([{ startLine: 2, endLine: 3 }]);
  });

  test("landOnLine leaves the hovered comment for the line", () => {
    const h = stopsBuild(onStop("a", 3));
    h.keyboard.landOnLine(5);
    expect(h.focused() === null).toBe(true);
    expect(store.cursorLine).toBe(5);
  });

  test("]c from a line takes the next comment, its own line's first", () => {
    store.cursorLine = 3;
    const h = stopsBuild();
    h.keyboard.stepComment(1);
    expect(h.focused()).toEqual(onStop("a", 3));
    expect(h.followedStops.map((s) => s.ref)).toEqual([{ kind: "comment", id: "a" }]);
  });

  test("]c walks every comment and wraps; [c wraps back", () => {
    store.cursorLine = 1;
    const h = stopsBuild();
    const walked = [1, 1, 1, 1].map(() => {
      h.keyboard.stepComment(1);
      return h.focused()?.ref;
    });
    expect(walked.map((r) => (r?.kind === "comment" ? r.id : null))).toEqual(["a", "b", "c", "a"]);
    h.keyboard.stepComment(-1);
    expect(h.focused()).toEqual(onStop("c", 7));
  });

  test("[c from a line takes the last comment before it", () => {
    store.cursorLine = 5;
    const h = stopsBuild();
    h.keyboard.stepComment(-1);
    expect(h.focused()).toEqual(onStop("b", 3));
  });

  test("]c with no comments leaves the cursor where it is", () => {
    store.cursorLine = 2;
    const h = build(store, { text: CURSOR_PLAN, headings: CURSOR_HEADINGS, stops: [] });
    h.keyboard.stepComment(1);
    expect(h.focused() === null).toBe(true);
    expect(store.cursorLine).toBe(2);
  });

  test("placeOnStop exits visual mode and follows the stop", () => {
    store.visualAnchor = 1;
    const h = stopsBuild();
    h.keyboard.placeOnStop(STOPS[2]!);
    expect(store.visualAnchor === null).toBe(true);
    expect(h.focused()).toEqual(onStop("c", 7));
    expect(store.cursorLine).toBe(7);
  });

  test("a motion after enterStop resolves from the stop's line, without following it", () => {
    store.cursorLine = 1;
    const h = stopsBuild();
    h.keyboard.enterStop(STOPS[0]!);
    expect(h.followedStops).toEqual([]);
    h.keyboard.moveCursor("nextBlank");
    expect(store.cursorLine).toBe(4);
  });
});

describe("above a closed fold", () => {
  // Lines 5-9 are folded: a heading on 7, and a comment on 4 and on 8.
  const FOLDED = "# A\n\n## B\nbody\n\n\n## C\nmore\nlast\n";
  const HEADINGS = [1, 3, 7];
  const STOPS = deriveStops(
    [
      { line: 4, annotations: [{ id: "shown", startLine: 4, endLine: 4 }] },
      { line: 8, annotations: [{ id: "folded", startLine: 8, endLine: 8 }] },
    ],
    [],
    (line) => line,
  );
  const foldBuild = (stops: CommentStop[] = [], focused: FocusedStop | null = null) =>
    build(store, { text: FOLDED, headings: HEADINGS, lastLine: 4, stops, focused });
  const focusedId = (h: ReturnType<typeof build>) => {
    const ref = h.focused()?.ref;
    return ref?.kind === "comment" ? ref.id : null;
  };

  test("the stepping motions stop at the last line on screen", () => {
    for (const motion of ["down", "halfDown", "nextBlank", "bottom"] as const) {
      store.cursorLine = 4;
      foldBuild().keyboard.moveCursor(motion);
      expect(store.cursorLine).toBe(4);
    }
  });

  test("j steps onto the last comment on screen and no further", () => {
    store.cursorLine = 4;
    const h = foldBuild(STOPS);
    h.keyboard.moveCursor("down");
    expect(focusedId(h)).toBe("shown");
    h.keyboard.moveCursor("down");
    expect(focusedId(h)).toBe("shown");
    expect(store.cursorLine).toBe(4);
  });

  test("j past the last line on screen reaches no comment in the fold", () => {
    store.cursorLine = 4;
    const h = foldBuild(STOPS.slice(1));
    h.keyboard.moveCursor("down");
    expect(h.focused() === null).toBe(true);
  });

  test("the next heading and the next comment are reached inside the fold", () => {
    store.cursorLine = 3;
    const heading = foldBuild();
    heading.keyboard.moveCursor("nextHeading");
    expect(heading.jumped).toEqual([7]);

    store.cursorLine = 4;
    const comment = foldBuild(STOPS, { ref: { kind: "comment", id: "shown" }, line: 4 });
    comment.keyboard.stepComment(1);
    expect(focusedId(comment)).toBe("folded");
  });
});

describe("enterVisualMode", () => {
  test("anchors the selection at the seed and follows the cursor there", () => {
    const h = build(store, { text: CURSOR_PLAN, reading: 3 });
    h.keyboard.enterVisualMode();
    expect(store.cursorLine).toBe(3);
    expect(store.visualAnchor).toBe(3);
    expect(h.followed).toEqual([3]);
  });

  test("seeds from a placed cursor over the reading position", () => {
    store.cursorLine = 5;
    const h = build(store, { text: CURSOR_PLAN, reading: 3 });
    h.keyboard.enterVisualMode();
    expect(store.visualAnchor).toBe(5);
  });

  test("on a Resume marker, does nothing", () => {
    store.cursorLine = 5;
    const h = build(store, {
      text: CURSOR_PLAN,
      focused: { ref: { kind: "resume", key: "k" }, line: 5 },
    });
    h.keyboard.enterVisualMode();
    expect(store.visualAnchor).toBeNull();
    expect(h.focused()?.ref).toEqual({ kind: "resume", key: "k" });
  });

  test("pressing V again exits, keeping the cursor placed", () => {
    store.cursorLine = 6;
    store.visualAnchor = 4;
    const h = build(store, { text: CURSOR_PLAN });
    h.keyboard.enterVisualMode();
    expect(store.visualAnchor).toBeNull();
    expect(store.cursorLine).toBe(6);
  });
});

describe("commentCursorLine", () => {
  test("opens the composer on the cursor line", () => {
    store.cursorLine = 4;
    const h = build(store, { text: CURSOR_PLAN });
    h.keyboard.commentCursorLine();
    expect(h.composerOpens).toEqual([{ startLine: 4, endLine: 4 }]);
  });

  test("seeds an unplaced cursor at the reading position", () => {
    const h = build(store, { text: CURSOR_PLAN, reading: 3 });
    h.keyboard.commentCursorLine();
    expect(h.composerOpens).toEqual([{ startLine: 3, endLine: 3 }]);
  });

  test("on a Resume marker, opens nothing", () => {
    const stops = deriveStops([], [{ key: "k", startLine: 3, endLine: 5 }], (l) => l);
    const h = build(store, {
      text: CURSOR_PLAN,
      stops,
      focused: { ref: { kind: "resume", key: "k" }, line: 5 },
    });
    h.keyboard.commentCursorLine();
    expect(h.composerOpens).toEqual([]);
  });

  test("in visual mode, comments the whole (normalized) selection and exits visual mode", () => {
    store.visualAnchor = 6;
    store.cursorLine = 2;
    const h = build(store, { text: CURSOR_PLAN });
    h.keyboard.commentCursorLine();
    expect(h.composerOpens).toEqual([{ startLine: 2, endLine: 6 }]);
    expect(store.visualAnchor).toBeNull();
    expect(store.cursorLine).toBe(6); // openComposer relocates the cursor to the range end
  });
});

describe("clearSelectionOrCursor", () => {
  test("closes the search HUD first, leaving any visual selection intact", () => {
    store.searchOpen = true;
    store.visualAnchor = 3;
    const h = build(store, { text: CURSOR_PLAN });
    h.keyboard.clearSelectionOrCursor();
    h.runTimers();
    expect(store.searchOpen).toBe(false);
    expect(store.visualAnchor).toBe(3); // search took priority; the selection survives
  });

  test("exits visual mode when no search is open, never clearing the cursor", () => {
    store.searchOpen = false;
    store.visualAnchor = 3;
    store.cursorLine = 5;
    const h = build(store, { text: CURSOR_PLAN });
    h.keyboard.clearSelectionOrCursor();
    expect(store.visualAnchor).toBeNull();
    expect(store.cursorLine).toBe(5); // Esc never clears the line cursor
  });

  test("leaves a bare placed cursor untouched", () => {
    store.searchOpen = false;
    store.visualAnchor = null;
    store.cursorLine = 5;
    const h = build(store, { text: CURSOR_PLAN });
    h.keyboard.clearSelectionOrCursor();
    expect(store.cursorLine).toBe(5);
  });
});

// Every cue sits inside the transition it names, so PlanSearch's ‹ › ✕ buttons —
// which route through stepSearch/closeSearch — sound identically to n/N/Esc with
// no play written at either call site. The no-op branches stay silent: nothing
// happened, so nothing is announced.
describe("sound events (EXC-1126)", () => {
  test("openSearch sounds the HUD opening", () => {
    const h = build(store, { text: PLAN });
    h.keyboard.openSearch();
    expect(h.sounds).toEqual(["searchOpened"]);
  });

  test("commitSearch sounds the commit", () => {
    store.searchQuery = "alpha";
    const h = build(store, { text: PLAN, reading: 1 });
    h.keyboard.commitSearch();
    expect(h.sounds).toEqual(["searchCommitted"]);
  });

  test("commitSearch with no matches commits nothing and says nothing", () => {
    store.searchQuery = "zzz";
    const h = build(store, { text: PLAN, reading: 1 });
    h.keyboard.commitSearch();
    expect(h.sounds).toEqual([]);
  });

  test("closeSearch sounds at once, not when the deferred teardown fires", () => {
    store.searchOpen = true;
    store.searchQuery = "alpha";
    const h = build(store, { text: PLAN });
    h.keyboard.closeSearch();
    expect(h.sounds).toEqual(["searchClosed"]);
    h.runTimers();
    expect(h.sounds).toEqual(["searchClosed"]);
  });

  // The pill stays mounted for one --dur-state playing its collapse, so Esc is still
  // live during it — and Esc is a two-stage idiom elsewhere in the plan view, so a
  // reviewer pressing it twice is dismissing once.
  test("a second Esc inside the collapse window does not re-sound the dismissal", () => {
    store.searchOpen = true;
    store.searchQuery = "alpha";
    const h = build(store, { text: PLAN });
    h.keyboard.clearSelectionOrCursor();
    h.keyboard.clearSelectionOrCursor();
    expect(h.sounds).toEqual(["searchClosed"]);
  });

  test("stepSearch sounds each step it lands", () => {
    const h = committedSearchAtZero();
    h.keyboard.stepSearch(1);
    h.keyboard.stepSearch(1);
    expect(h.sounds).toEqual(["searchStepped", "searchStepped"]);
  });

  test("stepSearch over an open search with no matches is silent", () => {
    store.searchQuery = "zzz";
    store.searchOpen = true;
    store.searchCommitted = true;
    const h = build(store, { text: PLAN });
    h.keyboard.stepSearch(1);
    expect(h.sounds).toEqual([]);
  });

  test("resuming a remembered query sounds the step it lands on", () => {
    store.lastQuery = "alpha";
    const h = build(store, { text: PLAN, reading: 3 });
    h.keyboard.stepSearch(1);
    expect(h.sounds).toEqual(["searchStepped"]);
  });

  test("resuming with nothing remembered is silent", () => {
    const h = build(store, { text: PLAN });
    h.keyboard.stepSearch(1);
    expect(h.sounds).toEqual([]);
  });

  test("resuming a query the new content no longer matches lands nowhere, silently", () => {
    store.lastQuery = "alpha";
    const h = build(store, { text: "# Beta\n\nbody one\n", reading: 3 });
    h.keyboard.stepSearch(1);
    expect(h.sounds).toEqual([]);
  });

  test("visual mode sounds its entry and its exit", () => {
    const h = build(store, { text: CURSOR_PLAN, reading: 3 });
    h.keyboard.enterVisualMode();
    expect(h.sounds).toEqual(["visualEntered"]);
    h.keyboard.enterVisualMode();
    expect(h.sounds).toEqual(["visualEntered", "visualExited"]);
  });

  test("Esc over an open search takes the close branch's cue", () => {
    store.searchOpen = true;
    store.visualAnchor = 3;
    const h = build(store, { text: PLAN });
    h.keyboard.clearSelectionOrCursor();
    expect(h.sounds).toEqual(["searchClosed"]);
  });

  test("Esc over a visual selection takes the exit branch's cue", () => {
    store.visualAnchor = 3;
    const h = build(store, { text: CURSOR_PLAN });
    h.keyboard.clearSelectionOrCursor();
    expect(h.sounds).toEqual(["visualExited"]);
  });

  test("Esc that clears neither is silent", () => {
    store.cursorLine = 5;
    const h = build(store, { text: CURSOR_PLAN });
    h.keyboard.clearSelectionOrCursor();
    expect(h.sounds).toEqual([]);
  });

  test("commenting a visual selection leaves the cue to the composer it opens", () => {
    store.visualAnchor = 6;
    store.cursorLine = 2;
    const h = build(store, { text: CURSOR_PLAN });
    h.keyboard.commentCursorLine();
    expect(h.sounds).toEqual([]);
  });

  test("a content switch tears everything down silently — the reviewer dismissed nothing", () => {
    store.searchOpen = true;
    store.searchQuery = "alpha";
    store.visualAnchor = 3;
    const h = build(store, { text: PLAN });
    h.keyboard.clearForContentSwitch();
    expect(h.sounds).toEqual([]);
  });
});

describe("scrollCursor", () => {
  test("places the cursor line, leaving the cursor and visual anchor where they are", () => {
    store.cursorLine = 12;
    store.visualAnchor = 8;
    const h = build(store, { text: PLAN });
    h.keyboard.scrollCursor("center");
    expect(h.placed).toEqual([[12, "center"]]);
    expect(store.cursorLine).toBe(12);
    expect(store.visualAnchor).toBe(8);
    expect(h.followed).toEqual([]);
    expect(h.jumped).toEqual([]);
  });

  test("an unplaced cursor reveals at the reading line, then places it", () => {
    const h = build(store, { text: PLAN, reading: 30 });
    h.keyboard.scrollCursor("top");
    expect(store.cursorLine).toBe(30);
    expect(h.placed).toEqual([[30, "top"]]);
  });
});
