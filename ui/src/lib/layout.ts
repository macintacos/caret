// Shared layout constants. Pure TS (no node imports) so it stays node-free
// and is importable from both the UI and the Playwright config and its e2e helpers.

/**
 * The reference layout width, in CSS px: the viewport at which the source view
 * has room for the full plan column without wrapping its lines.
 * playwright.config.ts derives its e2e viewport from this constant (with
 * headroom) so the e2e layout tracks the reference width instead of being
 * coupled to it by prose alone; `layout.test.ts` asserts that derivation.
 */
export const REFERENCE_WIDTH_PX = 1400;

/** Breathing room (px) above a parked row, so it isn't flush with the scroll
 * container's top edge; the reading zone sits on the same line. */
export const SCROLL_OFFSET_TOP = 12;

/** Sub-pixel margin (px) below the reading-zone line. A parked row's top sits on
 * that line and the row above ends exactly there; scrollTop rounds to device
 * pixels, so without this margin the prior row can round past the line and steal
 * the active slot. Kept well under a source line's height. */
export const READING_ZONE_SLOP = 1;

/** Rows the follow keeps between the keyboard cursor and each viewport edge — a
 * vim-style `scrolloff`. Stepping the cursor into this margin scrolls the view
 * with it (one row per keystroke) instead of letting the cursor reach the edge. */
export const CURSOR_SCROLLOFF = 5;

/**
 * Width foundation for the responsive effort (EXC-806, parent EXC-770). Four
 * thresholds, single-sourced here and mirrored as `--w-*` custom properties in
 * `app.css`; `layout.test.ts` pins the two in sync. `@media` conditions cannot
 * read `var()`, so the surface tickets (EXC-807–814) write these px literals in
 * their media queries — this file is the canonical source those literals must
 * match.
 *
 * The tight and narrow values are grounded in a narrow-width screenshot audit,
 * not generic breakpoints:
 * - {@link MIN_APP_WIDTH_PX} — the supported minimum, the width WCAG 2.2's Reflow
 *   asks a page to fit. `.shell` takes it as a `min-width` floor, so below it the
 *   window scrolls horizontally instead of the layout collapsing further.
 * - {@link PHONE_WIDTH_PX} — below it the window is a phone's: the bars keep only what
 *   the review needs. An iPhone Duo's outer screen leaves the page 382px, and Safari
 *   draws its own buttons over anything wider.
 * - {@link TIGHT_WIDTH_PX} — the ~⅓-screen regime: TopBar controls go icon-only
 *   and the pinned comment navigator unpins into a full-bleed bottom sheet.
 * - {@link NARROW_WIDTH_PX} — the ~½-screen regime: TopBar consolidation,
 *   unified compare diff, and cwd relocation begin at/below this width.
 */
export const MIN_APP_WIDTH_PX = 320;
export const PHONE_WIDTH_PX = 480;
export const TIGHT_WIDTH_PX = 640;
export const NARROW_WIDTH_PX = 960;

/** An iPhone Duo's screen, in CSS px. Safari gives the outer screen's size in every pose,
 * closed or open, and no other device has one this size. */
export const DUO_SCREEN = { width: 466, height: 678 } as const;

/** The width Safari leaves the page on a Duo held open and sideways. The wide layout fits
 * there, so on a Duo it starts here rather than at {@link NARROW_WIDTH_PX}. */
export const DUO_WIDE_PX = 951;
