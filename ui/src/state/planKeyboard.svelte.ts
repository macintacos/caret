// The plan's keyboard surface (source view and preview): the vim line cursor, visual
// line-select, and the `/` full-text search HUD, as one deep, unit-testable factory the
// DiffPlanView shell drives (EXC-875). Like the other state modules (compare, autosave), a
// plain factory over an injected backing store plus a deps bag.
//
// The three surfaces are one machine: they share the reading-position seed
// (`focusedStop?.line ?? cursorLine ?? readingLine()`), the Esc-priority chain (Esc closes search, THEN exits
// visual — never clears the cursor), and the content-switch reset. The pure sinks
// (resolveCursorLine, nearestMatchIndex, matchStepFromLine, stepIndex) do
// the arithmetic; this factory only sequences them and mutates the store.

import { normalizeRange } from "$lib/diffview/commenting.ts";
import {
  type CommentStop,
  crossedStop,
  type FocusedStop,
  stepComment,
  stopIndex,
  stopLines,
  stopNeighbour,
} from "$lib/diffview/commentStops.ts";
import {
  blankLinesOf,
  type CursorMotion,
  JUMP_MOTIONS,
  lineCountOf,
  resolveCursorLine,
} from "$lib/diffview/lineCursor.ts";
import {
  matchStepFromLine,
  nearestMatchIndex,
  type SearchMatch,
  stepIndex,
} from "$lib/diffview/planSearch.ts";
import type { CursorPlacement } from "$lib/diffview/types.ts";
import type { SoundEvent } from "$lib/sound.ts";

/** Reactive fields the host component owns and the factory mutates. App/DiffPlanView
 * supplies a `$state`-backed literal; tests pass a plain object. */
export interface PlanKeyboardStore {
  /** The focused line the vim motions move and a line click relocates (EXC-788);
   * null when the cursor is unplaced. */
  cursorLine: number | null;
  /** The fixed end of a `V` selection (EXC-790); null when not in visual mode. */
  visualAnchor: number | null;
  /** The search pill is mounted (open for typing, or a committed HUD). */
  searchOpen: boolean;
  /** Enter committed the query: the field is blurred, n/N step, `/` reopens it. */
  searchCommitted: boolean;
  /** The live query bound to the search field. */
  searchQuery: string;
  /** The current match index, or -1 when there is none. */
  searchIndex: number;
  /** The last COMMITTED query, remembered for the session so `/` reopens with it
   * prefilled and n/N can resume it while the pill is closed. Held separately from
   * searchQuery so a close or a content switch never clears it. */
  lastQuery: string;
  /** The pill is playing its collapse-back-to-the-chip animation before teardown. */
  searchClosing: boolean;
}

/** The effects the factory performs, injected so it stays DOM-free and testable. */
export interface PlanKeyboardDeps {
  /** The rendered plan text as lines (the view's `linkLayer.text` split on "\n"). */
  lines(): string[];
  /** Heading source lines in ascending order (the `{`/`}`-adjacent motion targets). */
  headingLines(): number[];
  /** The last line on screen: the plan's last, or the last above a closed fold. The
   * stepping motions stop there; a heading or comment jump goes past it. */
  lastLine(): number;
  /** The reading-position seed — the top-visible line, or null before the view paints. */
  readingLine(): number | null;
  /** Lines a half-page motion (Ctrl+d / Ctrl+u) covers — measured from the scroller. */
  halfPage(): number;
  /** Scroll the view to keep `line` visible — the keyboard cursor's follow scroll. */
  follow(line: number): void;
  /** Every match for `query` over the text the reader sees, in document order, `line` never
   * decreasing. */
  matchesFor(query: string): SearchMatch[];
  /** Bring `match` into view once the cursor's line is on it: the source view follows the
   * line; the preview also pins the cursor's column to the match, so it lands on the
   * match's visual line. */
  followMatch(match: SearchMatch): void;
  /** Scroll `line` to the top of the view, opening a closed fold over it — the shared jump
   * every navigation to an explicit place takes (a heading pick, a deep link), the
   * counterpart to `follow`'s scrolloff-only nudge. */
  jump(line: number): void;
  /** Scroll the view so `line` rests at `where` — `zz`/`zt`/`zb`. */
  place(line: number, where: CursorPlacement): void;
  /** Open the comment composer over an inclusive line range (retaining any live text and
   * relocating the cursor, as a gutter/line click does). */
  openComposer(startLine: number, endLine: number): void;
  /** Focus + select the search input. */
  focusField(): void;
  /** Blur the active element, returning focus to the plan. */
  blur(): void;
  /** Schedule the deferred close teardown; defaults to setTimeout. */
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  /** Cancel a scheduled teardown; defaults to clearTimeout. */
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  /** Play a moment's cue. Optional so a test drives the factory silently. */
  sound?: (event: SoundEvent) => void;
  /** The comment stops in render order, with source lines as slots; empty where comments
   * take no keys. */
  stops(): CommentStop[];
  /** The hovered stop, owned by the host. */
  focusedStop(): FocusedStop | null;
  setFocusedStop(stop: FocusedStop | null): void;
  /** Scroll `stop`'s card or marker into view, opening a closed fold over it. */
  followStop(stop: CommentStop): void;
}

export interface PlanKeyboard {
  /** Hover `stop` without scrolling: exits visual mode and puts the cursor on its last line. */
  enterStop(stop: CommentStop): void;
  /** enterStop, then follow the stop. */
  placeOnStop(stop: CommentStop): void;
  /** `]c`/`[c`: hover the next or previous comment, wrapping; no-op with none. */
  stepComment(delta: 1 | -1): void;
  /** Put the cursor on `line`, leaving any hovered stop. Scrolls nothing. */
  landOnLine(line: number): void;
  /** The matches for the current query over the rendered text — consumed by the host's
   * `searchMatches` derived (pill counter, highlight) and internally by the transitions.
   * An empty query yields no matches. */
  matches(): SearchMatch[];
  /** A vim motion (j/k, Ctrl+d/u, gg/G, heading and blank-line jumps): resolve the target
   * line, place the cursor there, and scroll to it — the heading motions take the shared
   * top-parked jump, every other motion the scrolloff follow. An unplaced cursor reveals
   * at the reading position rather than stepping past it. */
  moveCursor(motion: CursorMotion): void;
  /** `zz`/`zt`/`zb`: scroll the cursor line to `where`, leaving the cursor and any visual
   * anchor where they are. An unplaced cursor reveals at the reading position first. */
  scrollCursor(where: CursorPlacement): void;
  /** `c`: open the composer over the cursor line, or — in visual mode — over the whole
   * anchored selection, exiting visual mode as it opens. Seeds an unplaced cursor at the
   * reading position. */
  commentCursorLine(): void;
  /** `V`: toggle visual line-select. On entry, anchor at the cursor (seeded at the reading
   * position when unplaced) so j/k extend the span; pressing V again exits, keeping the
   * cursor placed. */
  enterVisualMode(): void;
  /** Esc: close the search HUD if open, else exit visual mode if active — in that priority
   * order. Never clears the line cursor (the reader keeps their place). */
  clearSelectionOrCursor(): void;
  /** `/`: open the pill prefilled with the last committed query and focus the field. */
  openSearch(): void;
  /** Esc / ✕: blur at once, and dismiss the pill after its collapse animation.
   * Clearing the query clears the highlights. */
  closeSearch(): void;
  /** Enter: remember the query, land the cursor on the nearest match, keep the pill as a
   * HUD, and blur so bare n/N/Esc fire globally. No matches → nothing to commit. */
  commitSearch(): void;
  /** n (+1) / N (-1): step the current match with wrap while a search is up, or RESUME a
   * remembered query from the reading position when the pill is closed. */
  stepSearch(delta: number): void;
  /** Re-track the index to the nearest match at the reading position — the host calls
   * this (gated + untracked) when the query changes while the field is being edited. */
  retrackToNearest(): void;
  /** Cancel a pending close animation (reopening mid-collapse). */
  cancelClose(): void;
  /** A content switch (new version / review switch): drop cursor, visual, and the live
   * search, keeping the remembered query so a later `/` still resumes it. */
  clearForContentSwitch(): void;
}

// Must match PlanSearch's search-collapse duration (--dur-state = 160ms), pinned by
// motion.test.ts. happy-dom fires no animationend, so a timer — not that event —
// drives the teardown.
const CLOSE_ANIM_MS = 160;

export function createPlanKeyboard(store: PlanKeyboardStore, deps: PlanKeyboardDeps): PlanKeyboard {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h));
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  // The host picks the match space, so each surface searches the text its reader sees; a
  // match's line still maps straight onto the line cursor.
  function matches(): SearchMatch[] {
    return store.searchQuery === "" ? [] : deps.matchesFor(store.searchQuery);
  }

  // The shared seed every search/motion transition starts from.
  function seedLine(): number {
    return deps.focusedStop()?.line ?? store.cursorLine ?? deps.readingLine() ?? 1;
  }

  function leaveStop(): void {
    if (deps.focusedStop() != null) deps.setFocusedStop(null);
  }

  function enterStop(stop: CommentStop): void {
    store.visualAnchor = null;
    deps.setFocusedStop({ ref: stop.ref, line: stop.line });
    store.cursorLine = stop.line;
  }

  function placeOnStop(stop: CommentStop): void {
    enterStop(stop);
    deps.followStop(stop);
  }

  /** The hovered stop's index in `stops`, or -1 when none is hovered. */
  function focusedIndex(stops: readonly CommentStop[]): number {
    const focused = deps.focusedStop();
    return focused == null ? -1 : stopIndex(stops, focused.ref);
  }

  /** The stops `j`/`k` reach: those on screen. */
  const shownStops = () => deps.stops().filter((s) => s.line <= deps.lastLine());

  function landOnLine(line: number): void {
    leaveStop();
    store.cursorLine = line;
  }

  /** `j`/`k` off the hovered stop: to its slot's next stop, else past the slot. Reports
   * whether a stop was hovered. */
  function stepFromStop(dir: 1 | -1): boolean {
    const stops = shownStops();
    const i = focusedIndex(stops);
    const stop = stops[i];
    if (stop == null) return false;

    const next = stops[stopNeighbour(stops, i, dir)];
    if (next != null) {
      placeOnStop(next);
      return true;
    }

    if (dir > 0 && stop.line >= deps.lastLine()) return true;
    const line = dir > 0 ? stop.line + 1 : stop.line;
    landOnLine(line);
    deps.follow(line);
    return true;
  }

  /** `j`/`k` from line `from` to `to`: the stop between them, if any. A `j` that cannot move
   * counts as reaching Infinity, so a comment on the last line stays reachable. */
  function stopBetween(from: number, to: number, dir: 1 | -1): CommentStop | undefined {
    const stops = shownStops();
    const end = dir > 0 && to === from ? Number.POSITIVE_INFINITY : to;
    return stops[crossedStop(stops, from, end, dir)];
  }

  // `scroll` picks WHICH scroll: the scrolloff follow by default (a match reveal, the
  // visual-mode anchor, every stepping motion), the shared top-parked jump for a
  // heading motion, or a `zz`/`zt`/`zb` placement.
  function reveal(line: number, scroll: (line: number) => void = deps.follow): void {
    store.cursorLine = line;
    scroll(line);
  }

  function cancelClose(): void {
    if (closeTimer !== undefined) {
      clearTimer(closeTimer);
      closeTimer = undefined;
    }
    store.searchClosing = false;
  }

  // Resets the search state without touching focus, and cancels an in-flight close so a
  // version change mid-collapse leaves no stale timer to fire against the new content.
  // Never touches lastQuery, so the remembered query survives.
  function resetSearch(): void {
    cancelClose();
    store.searchOpen = false;
    store.searchCommitted = false;
    store.searchQuery = "";
    store.searchIndex = -1;
  }

  // Reports whether it landed on a match, so a step that found nothing stays silent.
  function revealMatch(): boolean {
    const m = matches()[store.searchIndex];
    if (m == null) return false;
    leaveStop();
    reveal(m.line, () => deps.followMatch(m));
    return true;
  }

  // Dismiss the pill. Blur now so focus returns to the plan and the cursor/highlights stay
  // where they landed, and keep the pill mounted for one --dur-state while it slides back
  // into the header's Search entry, then reset.
  function closeSearch(): void {
    // Sounds at the dismissal rather than at the deferred teardown, so the Esc chain and
    // the pill's ✕ inherit it by routing through. Silent while already collapsing: the
    // pill stays open for one --dur-state, so a second press inside that window is the
    // same dismissal rather than another one.
    if (!store.searchClosing) deps.sound?.("searchClosed");
    deps.blur();
    if (closeTimer !== undefined) clearTimer(closeTimer);
    store.searchClosing = true;
    closeTimer = setTimer(resetSearch, CLOSE_ANIM_MS);
  }

  return {
    matches,
    enterStop,
    placeOnStop,
    landOnLine,

    stepComment(delta) {
      const stops = deps.stops();
      const i = focusedIndex(stops);
      const hit = stops[stepComment(stops, i >= 0 ? { stop: i } : { slot: seedLine() }, delta)];
      if (hit != null) placeOnStop(hit);
    },

    moveCursor(motion) {
      const lines = deps.lines();
      const dir = motion === "down" ? 1 : motion === "up" ? -1 : 0;
      if (dir !== 0 && store.visualAnchor == null && stepFromStop(dir)) return;

      const line = resolveCursorLine(motion, {
        cursor: store.cursorLine,
        lineCount: JUMP_MOTIONS.has(motion) ? lineCountOf(lines) : deps.lastLine(),
        headingLines: deps.headingLines(),
        blankLines: blankLinesOf(lines),
        halfPage: deps.halfPage(),
        seed: deps.readingLine() ?? 1,
      });
      const crossed =
        dir !== 0 && store.visualAnchor == null && store.cursorLine != null
          ? stopBetween(store.cursorLine, line, dir)
          : undefined;
      if (crossed != null) {
        placeOnStop(crossed);
        return;
      }

      leaveStop();
      reveal(line, JUMP_MOTIONS.has(motion) ? deps.jump : deps.follow);
    },

    scrollCursor(where) {
      reveal(seedLine(), (line) => deps.place(line, where));
    },

    commentCursorLine() {
      if (store.visualAnchor != null) {
        const { startLine, endLine } = normalizeRange({
          start: store.visualAnchor,
          end: store.cursorLine ?? store.visualAnchor,
        });
        store.visualAnchor = null;
        deps.openComposer(startLine, endLine);
        return;
      }
      const focused = deps.focusedStop();
      if (focused?.ref.kind === "resume") return;
      if (focused != null) {
        const { start, end } = stopLines(deps.stops(), focused);
        deps.openComposer(start, end);
        return;
      }
      const line = seedLine();
      deps.openComposer(line, line);
    },

    enterVisualMode() {
      // Pressing V again exits, as vim's V does.
      if (store.visualAnchor != null) {
        store.visualAnchor = null;
        deps.sound?.("visualExited");
        return;
      }
      if (deps.focusedStop()?.ref.kind === "resume") return;
      const anchor = seedLine();
      leaveStop();
      reveal(anchor);
      store.visualAnchor = anchor;
      deps.sound?.("visualEntered");
    },

    clearSelectionOrCursor() {
      // Esc never clears the line cursor (EXC-834) — the reader keeps their place; a
      // content switch clears it via clearForContentSwitch, not Esc.
      if (store.searchOpen) {
        closeSearch();
        return;
      }
      if (store.visualAnchor != null) {
        store.visualAnchor = null;
        deps.sound?.("visualExited");
      }
    },

    openSearch() {
      cancelClose();
      store.searchOpen = true;
      store.searchCommitted = false;
      store.searchQuery = store.lastQuery;
      store.searchIndex = -1;
      deps.focusField();
      deps.sound?.("searchOpened");
    },

    closeSearch,

    commitSearch() {
      const ms = matches();
      if (ms.length === 0) return;
      store.lastQuery = store.searchQuery;
      store.searchIndex = nearestMatchIndex(ms, seedLine());
      revealMatch();
      store.searchCommitted = true;
      deps.blur();
      deps.sound?.("searchCommitted");
    },

    stepSearch(delta) {
      // Pill closed with a remembered query → RESUME, seeding the match from the reading
      // position (next/previous relative to where you are).
      if (!store.searchOpen) {
        if (store.lastQuery === "") return;
        store.searchQuery = store.lastQuery;
        store.searchOpen = true;
        store.searchCommitted = true;
        store.searchIndex = matchStepFromLine(matches(), seedLine(), delta);
        if (revealMatch()) deps.sound?.("searchStepped");
        return;
      }
      const ms = matches();
      if (ms.length === 0) return;
      store.searchIndex = stepIndex(ms.length, store.searchIndex, delta);
      if (revealMatch()) deps.sound?.("searchStepped");
    },

    retrackToNearest() {
      store.searchIndex = nearestMatchIndex(matches(), seedLine());
    },

    cancelClose,

    clearForContentSwitch() {
      store.cursorLine = null;
      store.visualAnchor = null;
      resetSearch();
    },
  };
}
