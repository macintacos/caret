<script lang="ts">
  // Inline comment composer, which the parent places under the line or range chosen,
  // in room held open between the plan's rows. Submit creates a line-anchored
  // annotation; Discard drops the draft, confirming first when it holds text; Keep
  // for later stashes it as a resumable scratch. The editing surface is
  // MarkdownEditor, the swappable CodeMirror boundary, which owns the
  // autofocus/preventScroll guard and reports the chords back here.
  import { untrack } from "svelte";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Card } from "$lib/components/ui/card/index.js";
  import { rangeLabel } from "$lib/diffview/commenting.ts";
  import type { InputVia } from "$lib/diffview/commentStops.ts";
  import { revealCard } from "$lib/diffview/scroll.ts";
  import type { ReviewContext } from "$lib/editorCompletion.ts";
  import { ariaKeyshortcutsFor } from "$lib/shortcuts/index.ts";
  import ConfirmPopover from "@/components/ConfirmPopover.svelte";
  import Icon from "@/components/Icon.svelte";
  import MarkdownEditor from "@/components/MarkdownEditor.svelte";
  import SubmitCap from "@/components/SubmitCap.svelte";

  interface Props {
    /** First annotated line (1-based, inclusive). */
    startLine: number;
    /** Last annotated line (1-based, inclusive). */
    endLine: number;
    /** Text to pre-fill, restoring a resumed scratch draft. Default "" opens an
     * empty composer for a fresh comment. */
    initial?: string;
    /** "create" (default) is the gutter flow that mints a new annotation:
     * Keep-for-later / Discard / Comment. "edit" reuses the exact same surface to
     * revise a saved comment (EXC-765), swapping only the action row to Cancel /
     * Save — so editing a comment looks identical to writing one, never a bespoke
     * inline form. */
    mode?: "create" | "edit";
    /** `via` is "key" for the ⌘↵ chord or Escape, "pointer" for the button. */
    onSubmit: (comment: string, via: InputVia) => void;
    /** Discard the draft outright — the Discard/Cancel button and the Esc chord.
     * In "create" this drops the text with no scratch retained; in "edit" it
     * reverts to the saved comment. Either way the host closes the composer. */
    onDiscard: () => void;
    /** Keep the draft for later, handing back the current text so the host retains
     * it as a resumable scratch. The "Keep for later" button; disabled when the
     * box is empty (nothing to keep). "create" only. */
    onKeep?: (text: string) => void;
    /** Report the live text on every edit, so the host can retain it as a scratch
     * if the composer is replaced (a new range opened) without an explicit
     * dismiss. Optional. */
    onInput?: (text: string) => void;
    /** The review being commented on, forwarded to the editor so reference
     * completion resolves against it. */
    reviewContext?: ReviewContext;
  }
  let {
    startLine,
    endLine,
    initial = "",
    mode = "create",
    onSubmit,
    onDiscard,
    onKeep,
    onInput,
    reviewContext,
  }: Props = $props();

  const isEdit = $derived(mode === "edit");

  // Seeded once, at mount: untrack makes that explicit, so a later `initial` change
  // cannot clobber in-progress edits. MarkdownEditor keeps it in sync via onInput.
  let comment = $state(untrack(() => initial));

  // Fires immediately with the seeded value too (Svelte effects run on mount),
  // not just later edits — see the onInput prop doc for why the host wants this.
  $effect(() => {
    onInput?.(comment);
  });

  // Shared with the live drag readout (see DiffPlanView) so the preview while
  // dragging and this post-release label always read the same range.
  const label = $derived(rangeLabel(startLine, endLine));

  // With an empty box a keep and a discard behave identically, so the button stays
  // disabled until the reviewer has typed.
  const canKeep = $derived(comment.trim() !== "");

  // The composer surface, focused when the first Escape blurs the editor so the
  // card can catch the second Escape (see the two-stage Escape below).
  let cardEl = $state<HTMLElement | null>(null);

  // The composer opens BELOW its anchor line, so one started near the bottom of the
  // plan can leave the action row off screen. The only reactive read is cardEl, which
  // changes once at mount, so this is a one-shot: the view does not chase the box as
  // it grows while the reviewer types.
  $effect(() => {
    if (cardEl == null) return;
    return revealCard(cardEl);
  });

  function submit(via: InputVia) {
    onSubmit(comment, via);
  }

  function keep() {
    onKeep?.(comment);
  }

  // Two-stage Escape: the first, fired from the focused editor, blurs into this card
  // WITHOUT dismissing, so a stray keypress can't nuke work in progress. The card
  // (tabindex -1) catches the SECOND and commits the way clicking away would — an
  // edit saves, a new draft is kept for later, never silently discarded.
  function blurToCard() {
    cardEl?.focus({ preventScroll: true });
  }
  function dismiss() {
    if (isEdit) submit("key");
    else keep();
  }
  // The first press bubbles up from the still-focused editor, carrying it as the
  // target rather than the card — only the second must dismiss.
  function onCardKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && e.target === e.currentTarget) dismiss();
  }
</script>

<!-- One Discard button for both branches below. Declared out here rather than
     inside the Card, since a snippet inside a component's tags is passed to that
     component as a prop. -->
{#snippet discardButton(props: Record<string, unknown>)}
  <Button {...props} variant="secondary" class="float-chip ghost">Discard</Button>
{/snippet}

<Card
  bind:ref={cardEl}
  class={isEdit ? "composer" : "composer under-glass"}
  role="dialog"
  aria-label={isEdit ? "Edit comment" : "Add a comment"}
  tabindex={-1}
  onkeydown={onCardKeydown}
>
  <p class="label metric">{label}</p>
  <MarkdownEditor
    value={initial}
    placeholder={isEdit ? "" : "What should change here?"}
    ariaLabel={isEdit ? "Edit comment" : "Comment"}
    {reviewContext}
    autofocus
    onInput={(text) => (comment = text)}
    onSubmitChord={() => submit("key")}
    onCancelChord={blurToCard}
  />
  <div class="row">
    {#if isEdit}
      <!-- Edit mode: revise a saved comment. Cancel reverts (the comment survives,
           so no confirm), Save commits — same amber primary + ⌘↵ hint as Comment. -->
      <Button variant="ghost" class="cancel" onclick={onDiscard}>Cancel</Button>
      <span class="tray tray-submit">
        <Button class="save" onclick={() => submit("pointer")} aria-keyshortcuts={ariaKeyshortcutsFor("editor.submit")}>
          Save
          <SubmitCap />
        </Button>
      </span>
    {:else}
      <Button variant="ghost" class="keep" onclick={keep} disabled={!canKeep}>Keep for later</Button>
      <!-- Dropping a non-empty draft loses typed text with no undo, so it confirms
           (EXC-749); an empty box discards at once. The rule lives in the branch
           rather than the click handler because Popover.Trigger opens
           unconditionally — the empty case must never get a trigger. -->
      <span class="tray tray-submit">
        {#if canKeep}
          <ConfirmPopover
            question="Discard this comment?"
            confirmLabel="Discard"
            cancelLabel="Keep editing"
            onConfirm={onDiscard}
            trigger={discardButton}
          />
        {:else}
          {@render discardButton({ onclick: onDiscard })}
        {/if}
        <Button onclick={() => submit("pointer")} aria-keyshortcuts={ariaKeyshortcutsFor("editor.submit")}>
          Comment
          <SubmitCap />
        </Button>
      </span>
    {/if}
  </div>
</Card>

<style>
  /* Inline between the plan's rows — a Card reshaped to caret's tight inline padding,
     floating over the plan on the mid float (see SourceAnnotationCard's .body). The
     compound [data-slot] selector (0,2,0) outranks the copied Card's utilities. */
  :global([data-slot="card"].composer) {
    display: block;
    max-width: min(46rem, 100%);
    margin: 0.4rem 0 0.55rem;
    padding: 0.7rem var(--composer-inset) 0;
    border: 0;
    border-radius: var(--composer-radius);
    box-shadow: var(--float-surface-mid);
    /* Opacity only: the room held open for this box follows its measure, so one that
       grew or shifted mid-reveal would fight the preventScroll guard. */
    animation: reveal var(--dur-state) var(--ease-out);
  }
  /* A new comment stands right under the glass over its lines (Glass.svelte's .joined), and
     the two read as one object. Where it stands is DiffPlanView.svelte's .composer-place. */
  :global([data-slot="card"].composer.under-glass) {
    position: relative;
    max-width: none;
    margin-block-start: 0;
    border-start-start-radius: 4px;
    border-start-end-radius: 4px;
    box-shadow: var(--glass-cast);
  }
  /* Over the shelf, which would hide the half of the edge that lies inside the box. */
  :global([data-slot="card"].composer.under-glass)::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: inherit;
    box-shadow: var(--glass-edge);
    pointer-events: none;
  }
  .label {
    margin: 0 0 0.4rem;
    font-size: var(--text-xs);
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--ink-soft);
  }
  /* The actions rest on a shelf a step below the sheet, as a modal's footer does, its
     top shaded by the sheet's edge. */
  .row {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 0.4rem;
    margin: 0.6rem calc(-1 * var(--composer-inset)) 0;
    padding: var(--composer-inset);
    border-bottom-right-radius: inherit;
    border-bottom-left-radius: inherit;
    background: var(--group-floor);
    box-shadow: inset 0 7px 8px -7px var(--pane-shade);
  }
  /* The quietest control in the row, so it drops to soft ink until hovered —
     Discard and Comment must carry more weight than the stash. --ink-faint falls under
     4.5:1 on the shelf in several palettes. */
  :global([data-slot="button"].keep) {
    color: var(--ink-soft);
  }
  :global([data-slot="button"].keep:is(:hover, :focus-visible):not(:disabled)) {
    color: var(--ink);
  }
  @keyframes reveal {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
</style>
