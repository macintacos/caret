// Which panes of glass lie over the plan's lines, when they glide, and how wide they are. Each
// view says where its lines lie: the preview from its text, the source view from its rows
// (diffview/sourceMarks.ts). components/PlanGlass.svelte draws the panes.

import type { Box } from "$lib/geometry.ts";
import type { TextPoint } from "$lib/planSourceMap.ts";

/** Lines of the plan that a mark is on, and where they lie in the scroller's content. */
export interface Mark {
  start: TextPoint;
  end: TextPoint;
  top: number;
  height: number;
  /** A row among them runs past the pane over the reading column. */
  wide: boolean;
}

/** What the lines are marked for. */
export interface Marks {
  /** Held for a comment: a drag's, a selection's, or the open comment box's. */
  held: Mark | null;
  /** Under the mouse. */
  hover: Mark | null;
  /** The keyboard's. */
  cursor: Mark | null;
}

export type MainPane = Mark & { held: boolean };

const overlap = (a: Mark, b: Mark): boolean => a.top < b.top + b.height && b.top < a.top + a.height;

/** The pane over the held lines, or else a clear one over the line of the last input, and a
 * second, clear one for another line while a comment is open. */
export function panesOver(
  { held, hover, cursor }: Marks,
  by: { keysLead: boolean; composing: boolean },
): { main: MainPane | null; second: Mark | null } {
  const pointed = by.keysLead ? cursor : (hover ?? cursor);
  if (held === null) return { main: pointed && { ...pointed, held: false }, second: null };
  const apart = by.composing && pointed !== null && !overlap(held, pointed);
  return { main: { ...held, held: true }, second: apart ? pointed : null };
}

/** How a pane took its lines: `at` a time in ms, gliding or landing. */
export interface Move {
  glide: boolean;
  at: number;
}

/** How a pane on `was` takes `to`. It glides from rest to near lines, and otherwise lands: a
 * pane that set out again before its last glide ended would trail a sweep of the mouse or a
 * held key. `moves` is whether a move of the mouse or the keys brought it. */
export function glideTo(
  was: (Mark & Move) | null,
  to: Mark,
  by: {
    now: number;
    moves: boolean;
    near: (a: TextPoint, b: TextPoint) => boolean;
    duration: number;
  },
): Move {
  if (was === null) return { glide: false, at: by.now };
  const same = samePoint(was.start, to.start) && samePoint(was.end, to.end);
  if (same) return { glide: by.moves && was.glide, at: was.at };

  const rested = by.now - was.at >= by.duration;
  const near = () => by.near(was.start, to.start) && by.near(was.end, to.end);
  return { glide: by.moves && rested && near(), at: by.now };
}

const samePoint = (a: TextPoint, b: TextPoint): boolean =>
  a.line === b.line && a.column === b.column;

/** Something in the plan that the glass must leave clear, in the scroller's content
 * coordinates, and its corners' radius. */
export interface Cutout extends Box {
  radius: number;
}

/** How far a pane stands past its lines, above and below. */
export const RIM_PX = 2;
/** How far a pane stands inside the plan's sides. */
const INSET_PX = 4;
/** How far a pane stands past the reading column's end. */
export const PAST_COLUMN_PX = 8;

/** Past the foot and the right edge of any pane, also one that is still gliding. */
const FAR_PX = 1_000_000;

/** The `clip-path` that leaves `cutouts` out of a pane over the lines from `top`, `height` px
 * tall. One shape for them all, because a mask layer each slows every step of a selection. */
export function clipAround(
  cutouts: readonly Cutout[],
  { top, height }: Pick<Mark, "top" | "height">,
): string {
  const holes = cutouts
    .filter((c) => c.top < top + height && top < c.bottom)
    .map((c) => roundedRect(c, { left: INSET_PX, top: top - RIM_PX }));
  if (holes.length === 0) return "none";
  return `path(evenodd, "M0 0H${FAR_PX}V${FAR_PX}H0Z${holes.join("")}")`;
}

/** `cutout` as SVG path commands, from `origin`. */
function roundedRect(cutout: Cutout, origin: Pick<Box, "left" | "top">): string {
  const [left, right] = [cutout.left - origin.left, cutout.right - origin.left];
  const [top, bottom] = [cutout.top - origin.top, cutout.bottom - origin.top];
  const r = Math.min(cutout.radius, (right - left) / 2, (bottom - top) / 2);
  const corner = (x: number, y: number) => `a${r} ${r} 0 0 1 ${x} ${y}`;
  return [
    `M${left + r} ${top}H${right - r}${corner(r, r)}`,
    `V${bottom - r}${corner(-r, r)}`,
    `H${left + r}${corner(-r, -r)}`,
    `V${top + r}${corner(r, -r)}Z`,
  ].join("");
}

/** A pane's sides, in px from the plan's left edge: `width` over the reading column, `wide`
 * over a row that runs past it. */
export interface GlassEdges {
  left: number;
  width: number;
  wide: number;
}

/** The sides for a plan `plan` px wide whose reading column ends at `column`. */
export function glassEdges({ plan, column }: { plan: number; column: number }): GlassEdges {
  const wide = plan - 2 * INSET_PX;
  return { left: INSET_PX, width: Math.min(column + PAST_COLUMN_PX - INSET_PX, wide), wide };
}
