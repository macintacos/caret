// The iPhone Duo, a folding phone. What differs there hangs on one mark on the page, which
// styles/duo.css and the few components that behave differently read.

import { DUO_SCREEN } from "$lib/layout.ts";
import { TOUCH_QUERY } from "$lib/touch.ts";

const DUO_QUERY = `${TOUCH_QUERY} and (device-width: ${DUO_SCREEN.width}px) and (device-height: ${DUO_SCREEN.height}px)`;

/** Mark the page when it runs on a Duo. Called once, at boot, because a fold changes the
 * window and never the device. */
export function markDuo(): void {
  if (matchMedia(DUO_QUERY).matches) document.documentElement.dataset.duo = "";
}

/** True on a page {@link markDuo} marked. */
export function onDuo(): boolean {
  return document.documentElement.dataset.duo !== undefined;
}
