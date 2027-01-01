import "@ui/support/mount.ts";
import { describe, expect, test } from "bun:test";

import { render } from "@ui/support/mount.ts";
import DetailFoldControl from "@/components/DetailFoldControl.svelte";
import type { FoldContents } from "$lib/detailFold.ts";

const PLAIN: FoldContents = { sections: 3, lines: 120, comments: 0, drafts: 0, change: null };

function mount(over: Record<string, unknown> = {}) {
  let toggled = 0;
  const { target } = render(DetailFoldControl, {
    open: false,
    contents: PLAIN,
    since: null,
    showShortcutHints: true,
    onToggle: () => toggled++,
    ...over,
  });
  const button = target.querySelector("button") as HTMLButtonElement;
  const note = target.querySelector(`#${button.getAttribute("aria-describedby")}`);
  return { button, note: note?.textContent ?? "", toggled: () => toggled };
}

/** What a screen reader names the button by: its text outside the aria-hidden parts. */
function nameOf(button: HTMLElement): string {
  const copy = button.cloneNode(true) as HTMLElement;
  for (const hidden of copy.querySelectorAll("[aria-hidden='true']")) hidden.remove();
  return copy.textContent?.trim() ?? "";
}

describe("DetailFoldControl", () => {
  test("is named for what pressing it does", () => {
    expect(nameOf(mount().button)).toBe("Show detail");
    expect(nameOf(mount({ open: true }).button)).toBe("Hide detail");
  });

  test("toggles on a click", () => {
    const { button, toggled } = mount();
    button.click();
    expect(toggled()).toBe(1);
  });

  test("says how much is inside, open or closed", () => {
    expect(mount().button.textContent).toContain("3 sections, 120 lines");
    expect(mount({ open: true }).button.textContent).toContain("3 sections, 120 lines");
  });

  test("counts only lines for a detail with no headings, and one of each in the singular", () => {
    expect(mount({ contents: { ...PLAIN, sections: 0 } }).note).toBe("120 lines");
    expect(mount({ contents: { ...PLAIN, sections: 1, lines: 1 } }).note).toBe("1 section, 1 line");
  });

  test("shows the comments, the unsent drafts and the change inside, and describes them", () => {
    const contents: FoldContents = { ...PLAIN, comments: 2, drafts: 1, change: "edited" };
    const { button, note } = mount({ contents, since: 4 });
    const marks = [...button.querySelectorAll("[data-mark]")].map((m) => m.textContent?.trim());
    expect(marks).toEqual(["Edited since v4", "2", "1"]);
    expect(note).toBe("3 sections, 120 lines, edited since v4, 2 comments, 1 unsent");
  });

  test("shows no mark for a detail with nothing to report", () => {
    expect(mount({ since: 4 }).button.querySelectorAll("[data-mark]").length).toBe(0);
  });

  test("shows its key unless the hints are off, and names it to assistive tech either way", () => {
    const cap = (button: HTMLElement) =>
      button.querySelector('[data-slot="kbd"]')?.textContent?.toLowerCase();
    const shown = mount().button;
    const hidden = mount({ showShortcutHints: false }).button;
    expect(cap(shown)).toBe(shown.getAttribute("aria-keyshortcuts") ?? "no shortcut");
    expect(cap(hidden)).toBe(undefined);
    expect(hidden.getAttribute("aria-keyshortcuts")).toBe(shown.getAttribute("aria-keyshortcuts"));
  });
});
