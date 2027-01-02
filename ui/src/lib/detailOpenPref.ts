// The reviews whose folded detail the reader opened, remembered per browser so the choice
// outlives a reload and the review's next version. A review missing from the list is folded.

import { registerPrefKey } from "$lib/definePref.ts";

export const DETAIL_OPEN_KEY = "caret.detailOpen";
registerPrefKey(DETAIL_OPEN_KEY);

// The list keeps the 50 reviews opened last, so a review older than that folds again; raise
// it if readers keep more reviews than that in hand.
const KEPT_REVIEWS = 50;

/** Whether the reader opened this review's detail; false when the store can't be read. */
export function isDetailOpen(reviewId: string): boolean {
  return openReviews().includes(reviewId);
}

/** Remembers the reader's choice for this review. A write that can't land is dropped. */
export function rememberDetailOpen(reviewId: string, open: boolean): void {
  const others = openReviews().filter((id) => id !== reviewId);
  const next = open ? [...others, reviewId].slice(-KEPT_REVIEWS) : others;

  try {
    localStorage.setItem(DETAIL_OPEN_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable (private mode, quota, disabled): the choice lasts this page.
  }
}

/** Review ids, opened longest ago first. */
function openReviews(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(DETAIL_OPEN_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}
