/** The media query for a phone or a tablet with no mouse. The stylesheets repeat it, because
 * `@media` can't read a constant; `layout.test.ts` checks the copies. */
export const TOUCH_QUERY = "(hover: none) and (pointer: coarse)";

/** True on a phone or a tablet with no mouse, where focusing a text field raises a
 * keyboard over half the page. */
export function touchOnly(): boolean {
  return typeof matchMedia === "function" && matchMedia(TOUCH_QUERY).matches;
}
