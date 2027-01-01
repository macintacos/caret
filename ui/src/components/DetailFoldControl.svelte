<script lang="ts">
  // The one control over a plan's working detail (detailFold.ts). It stands under the
  // italic line that marks the detail, in both views, whether the detail is open or closed,
  // and says what the detail holds either way.
  import Icon from "@/components/Icon.svelte";
  import ShortcutCap from "@/components/ShortcutCap.svelte";
  import type { FoldContents } from "$lib/detailFold.ts";
  import { ariaKeyshortcutsFor } from "$lib/shortcuts/index.ts";
  import { plural } from "$lib/tocSections.ts";

  interface Props {
    open: boolean;
    contents: FoldContents;
    /** The previous version's number, which the change is since; null with none. */
    since: number | null;
    showShortcutHints: boolean;
    onToggle: () => void;
  }
  let { open, contents, since, showShortcutHints, onToggle }: Props = $props();

  const CHANGE_LABEL = { new: "New", edited: "Edited" } as const;

  const uid = $props.id();
  const extent = $derived(
    [
      contents.sections > 0 ? plural(contents.sections, "section") : "",
      plural(contents.lines, "line"),
    ]
      .filter((part) => part !== "")
      .join(", "),
  );
  const change = $derived(
    contents.change !== null && since !== null
      ? `${CHANGE_LABEL[contents.change]} since v${since}`
      : "",
  );
  const note = $derived(
    [
      extent,
      change.toLowerCase(),
      contents.comments > 0 ? plural(contents.comments, "comment") : "",
      contents.drafts > 0 ? `${contents.drafts} unsent` : "",
    ]
      .filter((part) => part !== "")
      .join(", "),
  );
</script>

<button
  type="button"
  class="fold tray"
  data-detail-fold={open ? "open" : "closed"}
  aria-keyshortcuts={ariaKeyshortcutsFor("actions.toggleDetail")}
  aria-describedby="{uid}-note"
  onclick={onToggle}
>
  <span class="cap key"
    ><Icon name="chevron-right" size={14} />{open ? "Hide" : "Show"} detail{#if showShortcutHints}<ShortcutCap
        id="actions.toggleDetail"
      />{/if}</span
  >
  <span class="extent" aria-hidden="true">{extent}</span>
  <span class="marks" aria-hidden="true">
    {#if change !== ""}
      <span class="change" data-mark>{change}</span>
    {/if}
    {#if contents.comments > 0}
      <span class="count stamp" data-mark
        ><Icon name="message-square" size={12} />{contents.comments}</span
      >
    {/if}
    {#if contents.drafts > 0}
      <span class="count unsent" data-mark
        ><Icon name="message-square-more" size={12} />{contents.drafts}</span
      >
    {/if}
  </span>
</button>
<span id="{uid}-note" hidden>{note}</span>

<style>
  /* One bed the width of a comment card, and the whole bed is the button, so the extent and
     the marks take a tap too. The key presses with it (styles/atoms.css). */
  .fold {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    column-gap: 0.6rem;
    row-gap: 0.3rem;
    width: 100%;
    max-width: min(46rem, 100%);
    margin: 0.4rem 0 0.55rem;
    border: none;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .key {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    height: 1.75rem;
    padding: 0 0.65rem 0 0.45rem;
    font-size: var(--text-sm);
    font-weight: 600;
  }
  .key > :global(.icon) {
    transition: transform var(--dur-state) var(--ease-out);
  }
  .fold[data-detail-fold="open"] .key > :global(.icon) {
    transform: rotate(90deg);
  }
  .extent {
    font-size: var(--text-sm);
    color: var(--ink-soft);
    font-variant-numeric: tabular-nums;
  }
  .marks {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    margin-inline-start: auto;
    padding-inline-end: 0.35rem;
  }
  .marks:empty {
    display: none;
  }
  /* The novelty dot the outline draws on a changed section, with the words it has no room
     for. */
  .change {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    margin-inline-end: 0.15rem;
    font-size: var(--text-xs);
    font-weight: 600;
    color: color-mix(in lab, var(--attention), var(--stamp-word-toward) var(--stamp-word-mix));
  }
  .change::before {
    content: "";
    width: 0.4rem;
    height: 0.4rem;
    border-radius: 99px;
    background: var(--attention);
  }
  /* The outline's comment and unsent counts (PlanToc.svelte), a step larger. */
  .count {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    height: 1.3rem;
    padding: 0 0.5rem 0 0.4rem;
    border-radius: 99px;
    font-family: var(--font-mono);
    font-size: var(--text-xs);
    font-weight: 600;
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }
  .unsent {
    background: color-mix(in lab, var(--well-floor), var(--attention) var(--stamp-floor));
    box-shadow: var(--well-shade), var(--well-lip);
    color: color-mix(in lab, var(--attention), var(--stamp-word-toward) var(--stamp-word-mix));
  }
</style>
