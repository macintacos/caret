// The plan view's surfaces and where each source-view behavior runs: the reader's
// remembered source/preview and outline choices, and SURFACE_BEHAVIORS, the one
// declaration of which surfaces each behavior runs on.
//
// Each choice is a pure display pref with no security surface, so it lives in localStorage;
// definePref registers the key for the `--fresh` reset and degrades a blocked store.

import { definePref } from "$lib/definePref.ts";

/** Which view of a single plan version the reader reads. */
export type PlanView = "source" | "preview";
/** What the plan pane shows: the reader's view, or "compare", which overrides it while comparing. */
export type PlanSurface = PlanView | "compare";

/** localStorage key holding the remembered plan view. */
export const PLAN_VIEW_KEY = "caret.planView";

const pref = definePref<PlanView>(PLAN_VIEW_KEY, ["source", "preview"], "preview");

/** Read the remembered view, defaulting to "preview" on a missing, unrecognized, or
 * unreadable value. */
export const readPlanView = pref.read;

/** Persist the chosen view; a storage failure is swallowed. */
export const writePlanView = pref.write;

/** Whether the reader keeps the outline column out beside the plan. */
export type PlanOutline = "shown" | "hidden";

/** localStorage key holding the remembered outline choice. */
export const PLAN_OUTLINE_KEY = "caret.planOutline";

const outlinePref = definePref<PlanOutline>(PLAN_OUTLINE_KEY, ["shown", "hidden"], "shown");

/** Read the remembered outline choice, defaulting to "shown". */
export const readPlanOutline = outlinePref.read;

/** Persist the outline choice; a storage failure is swallowed. */
export const writePlanOutline = outlinePref.write;

/** The surfaces each source-view behavior runs on — the only place that is declared.
 * Running a behavior on another surface means adding the surface to its row; see
 * docs/agents/plan-render-rules.md § Surfaces for what that does and does not switch on. */
export const SURFACE_BEHAVIORS = {
  codeChrome: ["source", "preview"], // copy / soft-wrap chrome over fenced code
  referenceHints: ["source"], // ref-hint badges
  fileReferences: ["source", "preview"], // the file lane and folder card a reference opens
  search: ["source", "preview"], // `/` dock, n/N, match highlights, Esc's close
  keyboardCursor: ["source", "preview"], // cursor motions
  keyboardComments: ["source", "preview"], // c, V, Esc's visual exit, visual hint chip
  commentThreads: ["source", "preview"], // inline threads, draft markers, the open composer, the preview's comment highlight, comment reveal
  lineComments: ["source"], // drag readout, gutter drag, drag hint chip, hover re-fire
  textComments: ["source", "preview"], // a click or text selection on the plan opens the composer
  headingTracking: ["source", "preview"], // top-visible heading, ?heading= mirror, ToC, breadcrumbs, b and \
  glass: ["source", "preview"], // the panes over the mouse's, the keyboard's and the held lines
  readingLine: ["source", "preview"], // a Duo's current line
  outlinePeek: ["source", "preview"], // the outline row's peek, copied from the live view
  detailFold: ["source", "preview"], // the working detail a marked plan folds, its control and f
} as const satisfies Record<string, readonly PlanSurface[]>;

export type SurfaceBehavior = keyof typeof SURFACE_BEHAVIORS;

/** Whether `behavior` is declared to run on `surface`. */
export function runsOn(behavior: SurfaceBehavior, surface: PlanSurface): boolean {
  const surfaces: readonly PlanSurface[] = SURFACE_BEHAVIORS[behavior];
  return surfaces.includes(surface);
}
