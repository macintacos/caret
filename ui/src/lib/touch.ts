/** True on a phone or a tablet with no mouse, where focusing a text field raises a
 * keyboard over half the page. */
export function touchOnly(): boolean {
  return (
    typeof matchMedia === "function" && matchMedia("(hover: none) and (pointer: coarse)").matches
  );
}
