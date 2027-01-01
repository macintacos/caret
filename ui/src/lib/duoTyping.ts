// Whether the reader is typing in the plan on an iPhone Duo, kept as `data-typing` on the
// page for styles/duo.css, which hides the bottom bar by it. An attribute rather than
// `:has(:focus)`, which restyles the whole page whenever anything in it changes.
import { type Schedule, schedule } from "$lib/schedule.ts";

/** The fields whose keyboard takes the bar's room: those in the plan's pane and the outline
 * column. The outline's float and the comments list stand outside `.plan-body`. */
const FIELDS = ".plan-body :is(input, textarea, .cm-content)";

/** How long after a finger lifts its click may still come. */
const CLICK_WAIT_MS = 400;

/** How long a press counts after its last sign of life, should the browser never end it. */
const PRESS_MS = 2000;

/** Keep the mark for as long as the page lives. A field sets it at once. It goes when the
 * field does, or, where a press took the focus, after that press's click: a bar that came
 * back sooner would move under the finger and take the click. */
export function watchTyping(later: Schedule = schedule): void {
  const root = document.documentElement;
  let field: Element | null = null;
  let pressed = false;
  let away = false;
  let cancelRelease = () => {};

  function update(): void {
    if (field !== null && !away) root.dataset.typing = "";
    else if (!pressed) delete root.dataset.typing;
  }

  // Safari sends no focusout for a focused field that leaves the page.
  const removal = new MutationObserver(() => {
    if (document.activeElement !== field) setField(null);
  });
  function setField(next: Element | null): void {
    field = next;
    removal.disconnect();
    if (field !== null) removal.observe(document, { childList: true, subtree: true });
    update();
  }

  function press(): void {
    pressed = true;
    releaseIn(PRESS_MS);
  }
  function releaseIn(ms: number): void {
    cancelRelease();
    cancelRelease = later(() => {
      pressed = false;
      update();
    }, ms);
  }

  /** Listen ahead of every handler in the page, which may stop the event. */
  function on<K extends keyof WindowEventMap>(
    type: K,
    handle: (event: WindowEventMap[K]) => void,
  ): void {
    window.addEventListener(type, handle, { capture: true, passive: true });
  }

  on("focusin", ({ target }) =>
    setField(target instanceof Element && target.matches(FIELDS) ? target : null),
  );
  on("focusout", () => setField(null));

  // A tap's mouse events follow its pointerup, and the mousedown is what moves the focus. A
  // second finger clicks nothing.
  on("pointerdown", (event) => event.isPrimary && press());
  on("pointermove", (event) => event.isPrimary && event.buttons > 0 && press());
  on("mousedown", press);
  on("pointerup", (event) => event.isPrimary && releaseIn(CLICK_WAIT_MS));
  on("mouseup", () => releaseIn(CLICK_WAIT_MS));
  on("click", () => releaseIn(0));
  on("pointercancel", (event) => event.isPrimary && releaseIn(0));
  // A tap on Safari's own controls closes the keyboard and only blurs the window: the field
  // stays active, with no focusout, and no lift comes. The capture also hears each field's blur.
  on("blur", ({ target }) => {
    if (target !== window) return;
    away = true;
    releaseIn(0);
  });
  // The next tap brings the focus back before its click, so a press settles the mark first.
  on("focus", ({ target }) => {
    if (target !== window) return;
    away = false;
    if (!pressed) update();
  });
}
