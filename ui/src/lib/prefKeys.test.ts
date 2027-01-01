import "@ui/support/setup.ts";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Load every pref module so its definePref/defineFlagPref/registerPrefKey call runs
// and its key joins the registry. At runtime App's static import graph does this at
// boot; here it is explicit. A new pref module added without an import here surfaces
// as a scanned key missing from knownPrefKeys() below — which is the point.
import "$lib/appearance.ts";
import "$lib/approveModePref.ts";
import "$lib/completionPreviewPref.ts";
import { knownPrefKeys } from "$lib/definePref.ts";
import "$lib/detailOpenPref.ts";
import "$lib/diffIndicatorsPref.ts";
import "$lib/diffStylePref.ts";
import "$lib/diffview/dragHint.ts";
import "$lib/diffview/refHint.ts";
import "$lib/fileDrawer.ts";
import "$lib/outlineColumn.ts";
import "$lib/planView.ts";
import "$lib/prefs.ts";
import "$lib/previewDefault.ts";
import "$lib/previewFontSizePref.ts";
import "$lib/shortcutHintsPref.ts";
import "$lib/soundPref.ts";
import "$lib/updatesPref.ts";

// The structural guard on the key registry: it scans the source for every persisted
// caret.* localStorage key and asserts each one is registered, so a pref that forgets to
// register — and would silently survive `mise run dev --fresh` — fails here instead.

const UI_SRC = join(import.meta.dir, "..");

// localStorage-shaped keys that are NOT user preferences, so they sit outside the
// `--fresh` reset set on purpose:
// - caret.freshApplied: a sessionStorage per-boot control marker (prefs.ts).
const NON_PREF_KEYS = new Set(["caret.freshApplied"]);

/** Every caret.* / caret:* string literal under ui/src (excluding tests) — the
 * candidate localStorage keys. */
function scanCaretKeys(): string[] {
  const keys = new Set<string>();
  for (const rel of readdirSync(UI_SRC, { recursive: true }) as string[]) {
    if (rel.endsWith(".test.ts")) continue;
    if (!rel.endsWith(".ts") && !rel.endsWith(".svelte")) continue;
    const src = readFileSync(join(UI_SRC, rel), "utf8");
    for (const m of src.matchAll(/["'`](caret[.:][A-Za-z0-9.:_-]+)["'`]/g)) {
      const key = m[1];
      if (key && !NON_PREF_KEYS.has(key)) keys.add(key);
    }
  }
  return [...keys].sort();
}

describe("every persisted caret.* localStorage key is registered", () => {
  const scanned = scanCaretKeys();

  test("the scan finds keys (guards against a vacuous pass)", () => {
    expect(scanned.length).toBeGreaterThan(0);
    expect(scanned).toContain("caret.theme");
  });

  for (const key of scanned) {
    test(`${key} is in knownPrefKeys()`, () => {
      expect(knownPrefKeys()).toContain(key);
    });
  }
});
