<script lang="ts">
  // A line-anchored annotation on the source-view surface, rendered inline in the
  // per-line annotation row the parent projects into the library's slot
  // (annotationSlot.ts), so it sits between the code lines rather than over them.
  // Editing swaps the body for the SAME composer that creates a comment
  // (SourceComposer, mode="edit"), never a second, differently-shaped form.
  //
  // Expand state is UI-only, owned per card so several comments on one line can be
  // open at once (EXC-765). It seeds from focus but is never written to disk and
  // never auto-collapsed when focus moves to a sibling.
  //
  // The expand/collapse is a caret-owned grid-template-rows: 0fr↔1fr animation
  // rather than a bits-ui Collapsible: the card is unit-tested under happy-dom,
  // where the Collapsible's animation-gated presence machine waits forever for an
  // animationend a headless DOM never fires.
  import { untrack } from "svelte";
  import type { LineAnnotation } from "@core/lib/types";
  import { Button } from "$lib/components/ui/button/index.js";
  import { commentState } from "$lib/commentState.ts";
  import { type CommentKey, commentKeys, type RegisterCard } from "$lib/diffview/commentStops.ts";
  import { ariaKeyshortcutsFor } from "$lib/shortcuts/index.ts";
  import ShortcutCap from "@/components/ShortcutCap.svelte";
  import type { ReviewContext } from "$lib/editorCompletion.ts";
  import { renderMarkdown } from "$lib/markdown.ts";
  import ConfirmPopover from "@/components/ConfirmPopover.svelte";
  import Icon from "@/components/Icon.svelte";
  import SourceComposer from "@/components/SourceComposer.svelte";

  interface Props {
    annotation: LineAnnotation;
    /** Whether this is the single focused annotation; seeds expanded state. */
    focused: boolean;
    onFocus: (id: string) => void;
    onEdit: (id: string, comment: string) => void;
    onDelete: (id: string) => void;
    /** An edit opened. Returns what its close calls. */
    onEditing?: () => () => void;
    /** The review being commented on, forwarded to the edit-mode composer. */
    reviewContext?: ReviewContext;
    /** Hands the parent this card's keyboard handle on mount. */
    register?: RegisterCard;
    /** Show key caps on the controls while this card is focused. */
    showCaps?: boolean;
  }
  let {
    annotation,
    focused,
    onFocus,
    onEdit,
    onDelete,
    onEditing,
    reviewContext,
    register,
    showCaps = false,
  }: Props = $props();

  // Seeded once from focus, so a just-submitted comment mounts open; later focus
  // changes never expand it (a reveal expands through the registered handle).
  let expanded = $state(untrack(() => focused));

  // Editing reuses SourceComposer (mode="edit"); implies expanded.
  let editing = $state(false);
  let confirming = $state(false);
  $effect(() => (editing ? onEditing?.() : undefined));

  $effect(() =>
    register?.(annotation.id, {
      expand: () => (expanded = true),
      collapse: () => {
        expanded = false;
        editing = false;
      },
      edit: startEdit,
      discard: () => (confirming = true),
      expanded: () => expanded,
    }),
  );


  const label = $derived(
    annotation.startLine === annotation.endLine
      ? `Line ${annotation.startLine}`
      : `Lines ${annotation.startLine}–${annotation.endLine}`,
  );

  // Rendered to sanitized HTML for display; the stored value stays literal text.
  const renderedComment = $derived(renderMarkdown(annotation.comment));

  // The same stamp shows collapsed and expanded, so draft-vs-resolved reads without
  // opening the card.
  const stateView = $derived(commentState(annotation.state));

  const liveKeys = $derived(commentKeys({ kind: "comment", state: annotation.state }, expanded));
  const live = (key: CommentKey) => focused && liveKeys.includes(key);
  const showsCap = (key: CommentKey) => showCaps && live(key);
  const keysFor = (key: CommentKey) =>
    live(key) ? ariaKeyshortcutsFor(`commenting.${key}`) : undefined;

  function toggle() {
    expanded = !expanded;
    if (!expanded) editing = false;
    onFocus(annotation.id);
  }

  // The whole card is the toggle surface (EXC-765) — the pointer layer over the
  // chip button, which stays the keyboard control. It bows out for the three clicks
  // that don't mean "toggle": the actions, a link in the rendered comment, and one
  // that just finished a text selection (the reviewer is copying, not collapsing).
  function handleCardClick(e: MouseEvent) {
    if (editing) return;
    const target = e.target as Element | null;
    if (target?.closest(".actions") || target?.closest("a")) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    toggle();
  }

  function startEdit() {
    editing = true;
    expanded = true;
  }
  function saveEdit(text: string) {
    // Don't persist a blank or unchanged edit — a no-op save is a cancel.
    const next = text.trim();
    if (next !== "" && next !== annotation.comment) onEdit(annotation.id, next);
    editing = false;
  }
  function cancelEdit() {
    editing = false;
  }

  function confirmDelete() {
    onDelete(annotation.id);
  }
</script>

<!-- The chip <button> below is the keyboard-accessible control (aria-expanded,
     Enter/Space), so the card-wide click needs no key handler of its own. In runes
     mode svelte-ignore codes are comma-separated — a space stops parsing. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  class="card"
  class:focused
  class:editing
  class:expanded
  data-annotation-card={annotation.id}
  data-state={stateView.status}
  onclick={handleCardClick}
>
  {#if editing}
    <!-- Editing IS the composer, with no card chrome around it, so it reads exactly
         like creating (EXC-765). -->
    <SourceComposer
      mode="edit"
      startLine={annotation.startLine}
      endLine={annotation.endLine}
      initial={annotation.comment}
      {reviewContext}
      onSubmit={saveEdit}
      onDiscard={cancelEdit}
    />
  {:else}
    <div class="head">
      <Button
        variant="ghost"
        class="chip"
        aria-expanded={expanded}
        aria-label={expanded ? "Collapse comment" : "Expand comment"}
        aria-keyshortcuts={keysFor(expanded ? "collapse" : "expand")}
      >
        <Icon name="chevron-down" size={12} />
        <span class="ref">{label}</span>
        <span class="stamp state"><Icon name={stateView.icon} size={11} />{stateView.label}</span>
        {#if !expanded}
          <span class="clamp-line preview">{annotation.comment}</span>
        {/if}
        <!-- Trailing, so the cap appearing on hover never shifts the label or stamp. An
             expanded card's Enter edits, which Edit's own cap already names. -->
        {#if !expanded && showsCap("activate")}
          <span class="caps"><ShortcutCap id="commenting.activate" /></span>
        {/if}
      </Button>
      <div class="actions">
        <Button
          variant="ghost"
          size="sm"
          class="edit"
          onclick={startEdit}
          aria-keyshortcuts={keysFor("edit")}
          >Edit{#if showsCap("edit")}<ShortcutCap id="commenting.edit" />{/if}</Button
        >
        <!-- Deleting a submitted comment is irreversible, so it routes through a
             confirmation (EXC-749) instead of firing on the first click. -->
        <ConfirmPopover
          question="Discard this comment?"
          confirmLabel="Discard"
          onConfirm={confirmDelete}
          bind:open={confirming}
        >
          {#snippet trigger(props)}
            <Button
              {...props}
              variant="ghost"
              size="sm"
              class="danger"
              aria-label="Discard comment"
              aria-keyshortcuts={keysFor("discard")}
            >
              <Icon name="trash-2" size={14} />
              {#if showsCap("discard")}<ShortcutCap id="commenting.discard" />{/if}
            </Button>
          {/snippet}
        </ConfirmPopover>
      </div>
    </div>
    <!-- Stays mounted while collapsed (height 0) so the .body-wrap animation has
         something to grow; aria-hidden then keeps this copy out of the a11y tree,
         where the header preview carries the text instead. -->
    <div class="body-wrap" aria-hidden={!expanded}>
      <div class="body">
        <!-- renderedComment is sanitized HTML from renderMarkdown (see lib/markdown.ts). -->
        <div class="comment">{@html renderedComment}</div>
      </div>
    </div>
  {/if}
</div>

<style>
  /* Capped so the comment reads as a block under its line, not a full-bleed band. It
     sits on the composer's sheet with no rail on its edge; its state is the stamp in
     its header, inked in the state's own hue (--st). */
  .card {
    --st: var(--attention);
    --st-settle: 1;
    max-width: min(46rem, 100%);
    margin: 0.4rem 0 0.55rem;
    border-radius: var(--radius-lg);
    background: var(--paper-raised);
    box-shadow: var(--float-surface-low);
    /* Opacity only: the card mounts inside the library-reserved annotation row, so
       a transform that grew or shifted its box would change the row's measured
       height and fight the preventScroll guard. */
    animation: reveal var(--dur-state) var(--ease-out);
    transition:
      background-color var(--dur-state) var(--ease-out),
      box-shadow var(--dur-state) var(--ease-out);
  }
  .card[data-state="rejected"] {
    --st: var(--danger);
  }
  .card[data-state="approved"] {
    --st: var(--ok);
    --st-settle: 0.5;
  }
  .card.focused {
    box-shadow: var(--float-surface-mid);
  }
  /* While editing the card is just the composer, which owns its own surface — so
     the card drops its border/paper/box and lets the composer be the sole frame. */
  .card.editing {
    margin: 0;
    max-width: none;
    border-radius: 0;
    background: none;
    box-shadow: none;
  }
  /* Editing hands the surface to the composer, so it opts out of the lift. */
  .card:not(.editing) {
    cursor: pointer;
  }
  /* The keyboard cursor's stop, or a control inside the card under keyboard focus, wears
     the card's hover paper, as the pointer over it does. */
  .card:not(.editing):is(:hover, .focused, :has(:global(:focus-visible))) {
    background: color-mix(in lab, var(--paper-raised), var(--ink) 8%);
  }

  /* Centered so a taller action button and the one-line trigger read as one row. */
  .head {
    --head-pad-y: 0.15rem;
    --head-pad-end: 0.3rem;
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: var(--head-pad-y) var(--head-pad-end) var(--head-pad-y) 0.35rem;
  }
  /* The header's controls round concentric with the card's corners they sit in. */
  .head :global(button.chip) {
    border-radius: calc(var(--radius-lg) - var(--head-pad-y));
  }
  .actions :global(button.danger) {
    border-radius: calc(var(--radius-lg) - var(--head-pad-end));
  }
  /* Grows to fill the head so the whole line is a click target. The compound
     button.chip selector outranks the copied button's utilities, so it takes no
     ghost wash: the card's lift shows the hover. */
  :global(button.chip) {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 0.5rem;
    flex: 1 1 auto;
    height: auto;
    min-width: 0;
    padding: 0.35rem 0.4rem;
    background: none;
    text-align: start;
    font-weight: 400;
    color: inherit;
  }
  /* The whole card is the toggle, so its header row takes no dimple of its own. */
  :global(button.chip.cap-ghost:is(:active, [data-key-pressed])) {
    background: none;
    box-shadow: none;
  }
  :global(button.chip > .icon) {
    flex: none;
    color: var(--ink-faint);
    transition: transform var(--dur-state) var(--ease-out);
  }
  :global(button.chip[aria-expanded="false"] > .icon) {
    transform: rotate(-90deg);
  }
  .ref {
    flex: none;
    font-size: var(--text-xs);
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--ink-soft);
  }
  /* The .stamp atom, its floor tinted toward the state's hue (half as far for a settled
     one) and its glyph and word inked in it, at the --stamp-* strengths. */
  .state {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 0.28rem;
    height: 1.25rem;
    padding: 0 0.5rem 0 0.4rem;
    border-radius: 99px;
    font-size: var(--text-2xs);
    font-weight: 600;
    letter-spacing: 0.02em;
    line-height: var(--leading-none);
    white-space: nowrap;
    background: color-mix(
      in lab,
      var(--well-floor),
      var(--st) calc(var(--stamp-floor) * var(--st-settle))
    );
    color: color-mix(in lab, var(--st), var(--stamp-word-toward) var(--stamp-word-mix));
  }
  .card[data-state="expired"] .state {
    background: var(--well-floor);
    color: var(--ink-soft);
  }

  .caps {
    flex: none;
    display: inline-flex;
    gap: 0.2rem;
    margin-inline-start: auto;
  }
  .actions {
    flex: none;
    display: flex;
    align-items: center;
    gap: 0.1rem;
  }
  /* Keyed on the ELEMENT, not `data-slot`. A Button writes its own
     `data-slot="button"` before `{...restProps}`, so on a Button that is also a
     bits-ui trigger the trigger's slot value wins and `[data-slot="button"].x` stops
     matching — silently. Discard is a Popover.Trigger; Edit takes the same form so
     it cannot break the day it grows a menu. */
  :global(button.edit),
  :global(button.danger) {
    position: relative;
    height: auto;
    padding: 0.2rem 0.45rem;
    font-size: var(--text-xs);
  }
  /* The keys are under the 24px a target needs, so the press area takes in the head's
     padding. */
  :global(:is(button.edit, button.danger)::after) {
    content: "";
    position: absolute;
    inset: -0.4rem 0;
  }
  /* The one destructive action: quiet until hovered, then danger red, so the
     consequence reads before the click. */
  :global(button.danger) {
    padding: 0.25rem 0.3rem;
    color: var(--ink-faint);
  }
  :global(button.danger:is(:hover, :focus-visible)) {
    color: var(--danger);
  }
  /* A wobble previewing the destructive action. The keyframes are declared -global-
     so the name still resolves from inside the :global() hover selector — Svelte only
     rewrites animation names for component-scoped rules. */
  :global(button.danger:is(:hover, :focus-visible) .icon) {
    animation: trash-shake var(--dur-state) var(--ease-out);
  }
  @keyframes -global-trash-shake {
    0%,
    100% {
      transform: rotate(0deg);
    }
    25% {
      transform: rotate(-8deg);
    }
    50% {
      transform: rotate(6deg);
    }
    75% {
      transform: rotate(-4deg);
    }
  }
  /* A grid-template-rows: 0fr -> 1fr height animation. The row's measured height
     legitimately changes on expand/collapse and the library re-measures, but nothing
     transforms, so a code line below never gets a transform-driven jump. */
  .body-wrap {
    display: grid;
    grid-template-rows: 0fr;
    transition: grid-template-rows var(--dur-state) var(--ease-out);
  }
  .card.expanded .body-wrap {
    grid-template-rows: 1fr;
  }
  .body {
    overflow: hidden;
    min-height: 0;
    padding: 0 0.6rem 0 0.75rem;
  }
  .card.expanded .body {
    /* Folds in only while open, so a collapsed card's grid row truly measures 0. */
    padding-bottom: 0.5rem;
  }

  /* The child rules are :global because the markup is injected via {@html} and
     Svelte's scoping can't see into it. */
  .comment {
    font-size: var(--text-md);
    margin: 0;
    color: var(--ink);
    line-height: var(--leading-snug);
  }
  .comment :global(> :first-child) {
    margin-top: 0;
  }
  .comment :global(> :last-child) {
    margin-bottom: 0;
  }
  .comment :global(p) {
    margin: 0 0 0.5em;
  }
  .comment :global(a) {
    color: var(--accent);
    text-decoration: underline dotted;
    text-decoration-thickness: 1px;
    text-underline-offset: 2px;
  }
  .comment :global(a:is(:hover, :focus-visible)) {
    color: var(--accent-bright);
    text-decoration-style: solid;
  }
  .comment :global(strong) {
    font-weight: 700;
  }
  .comment :global(em) {
    font-style: italic;
  }
  .comment :global(code) {
    font-family: var(--font-mono);
    font-size: var(--text-sm);
    background: var(--paper-sunk);
    padding: 0.05em 0.3em;
    border-radius: 3px;
  }
  .comment :global(pre) {
    margin: 0 0 0.5em;
    padding: 0.5rem 0.6rem;
    background: var(--paper-sunk);
    border-radius: var(--radius);
    overflow-x: auto;
  }
  .comment :global(pre code) {
    padding: 0;
    font-size: var(--text-sm);
    background: none;
  }
  .comment :global(ul),
  .comment :global(ol) {
    margin: 0 0 0.5em;
    padding-left: 1.3em;
  }
  /* Tailwind Preflight resets lists to list-style: none, dropping the markers. They
     sit in the padding-left reserved above. */
  .comment :global(ul) {
    list-style: disc;
  }
  .comment :global(ol) {
    list-style: decimal;
  }
  .comment :global(li) {
    margin: 0.1em 0;
  }
  .comment :global(blockquote) {
    margin: 0 0 0.5em;
    padding-left: 0.7em;
    border-left: 2px solid var(--rule-strong);
    color: var(--ink-soft);
  }
  /* Headings in a short comment lean on weight, not size. Tokens only — the
     type-scale test forbids raw font-size literals in component styles. */
  .comment :global(h1),
  .comment :global(h2),
  .comment :global(h3),
  .comment :global(h4),
  .comment :global(h5),
  .comment :global(h6) {
    margin: 0.3em 0 0.4em;
    font-size: var(--text-md);
    font-weight: 700;
    line-height: var(--leading-tight);
  }
  .comment :global(h1) {
    font-size: var(--text-lg);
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
