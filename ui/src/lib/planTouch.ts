// Tells one finger's gestures on the plan apart: a tap, a hold and its drag, and a swipe,
// which it leaves to the browser. It decides nothing about what they do.
import { type Schedule, schedule } from "$lib/schedule.ts";

const HOLD_MS = 400;
/** How far a finger may drift from its press and still be tapping or holding. */
const SLOP_PX = 10;
/** A comment's card, draft or composer, in either view. */
const COMMENTS = "[data-preview-slot], [data-annotation-slot]";
/** What takes its own taps. */
const CONTROLS = `a, input, label, select, summary, textarea, .cm-editor, [data-file-ref], [data-md~="link"], ${COMMENTS}`;

/** One row of the source view, or one block of the preview. */
const BLOCK = "[data-line], .plan-preview > *";

/** Keeps a hold on `el` from selecting its text, until the returned release. Only for the
 * text under a finger: where none of a plan can be selected, Safari walks the whole of it for
 * each row that VoiceOver reads. */
function keepUnselected(el: HTMLElement): () => void {
  el.style.setProperty("-webkit-user-select", "none");
  return () => el.style.removeProperty("-webkit-user-select");
}

export interface PlanTouch {
  /** A finger landed. True when it caught the plan moving, so its tap does nothing. */
  land(): boolean;
  /** A tap on the text. True when it was used, which keeps the browser from clicking. */
  tap(clientY: number): boolean;
  hold(clientY: number): void;
  holdMove(clientY: number): void;
  holdEnd(): void;
}

/** Listens on `scroller` until the returned release. */
export function watchPlanTouch(
  scroller: HTMLElement,
  on: PlanTouch,
  later: Schedule = schedule,
): () => void {
  let phase: "gone" | "pressed" | "caught" | "holding" = "gone";
  let start = { x: 0, y: 0, onControl: false };
  let cancelHold = () => {};
  let release = () => {};

  const finish = () => {
    cancelHold();
    release();
    const was = phase;
    phase = "gone";
    if (was === "holding") on.holdEnd();
    return was;
  };

  const onStart = (event: TouchEvent) => {
    finish();
    const touch = event.touches[0];
    // Inside the source view's shadow root, whose elements `event.target` hides.
    const target = event.composedPath()[0];
    if (touch === undefined || event.touches.length > 1 || !(target instanceof Element)) return;

    // A button's press always counts, even one on the line while the plan moves under it.
    if (target.closest("button")) return;
    phase = on.land() ? "caught" : "pressed";
    const inComment = event
      .composedPath()
      .some((el) => el instanceof Element && el.matches(COMMENTS));
    const onControl = inComment || target.closest(CONTROLS) !== null;
    start = { x: touch.clientX, y: touch.clientY, onControl };
    if (inComment) return;
    const block = target.closest(BLOCK) ?? target;
    if (block instanceof HTMLElement) release = keepUnselected(block);
    if (phase === "caught") return;
    const hold = () => {
      phase = "holding";
      on.hold(start.y);
    };
    // After a busy spell, moves the finger has already made are handled before the hold.
    cancelHold = later(() => {
      cancelHold = later(hold, 0);
    }, HOLD_MS);
  };

  const onMove = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (touch === undefined || phase === "gone") return;
    if (phase === "holding") {
      event.preventDefault();
      on.holdMove(touch.clientY);
    } else if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > SLOP_PX) finish();
  };

  const onEnd = (event: TouchEvent) => {
    const was = finish();
    const used = was === "pressed" ? !start.onControl && on.tap(start.y) : was !== "gone";
    if (used && event.cancelable) event.preventDefault();
  };

  // Not passive, because a hold's drag stops the browser's pan.
  const notPassive = { passive: false } as const;
  scroller.addEventListener("touchstart", onStart, { passive: true });
  scroller.addEventListener("touchmove", onMove, notPassive);
  scroller.addEventListener("touchend", onEnd, notPassive);
  scroller.addEventListener("touchcancel", finish);
  return () => {
    cancelHold();
    release();
    scroller.removeEventListener("touchstart", onStart);
    scroller.removeEventListener("touchmove", onMove);
    scroller.removeEventListener("touchend", onEnd);
    scroller.removeEventListener("touchcancel", finish);
  };
}
