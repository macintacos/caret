<script lang="ts">
  // The Request Changes dialog: where the reviewer composes the general comment
  // and reviews the queued inline annotations and retained scratches before
  // feedback is submitted to the agent. A controlled view — its editable state
  // (general comment, scratches) lives in App.svelte so it survives the dialog
  // unmounting on Cancel / Escape / scrim.
  import { type Annotation, isLineAnnotation, type LineAnnotation } from "@core/lib/types";
  import { Button } from "$lib/components/ui/button/index.js";
  import * as Collapsible from "$lib/components/ui/collapsible/index.js";
  import { type ComposerScratch, rangeLabel } from "$lib/diffview/commenting.ts";
  import type { ReviewContext } from "$lib/editorCompletion.ts";
  import {
    formatFeedback,
    type LineCitation,
    pendingInline,
    pendingLineCount,
    sourceLines,
  } from "$lib/feedback.ts";
  import { isSubmitChord } from "$lib/keys.ts";
  import { topmostDialogContent } from "$lib/modalStack.ts";
  import { ariaKeyshortcutsFor } from "$lib/shortcuts/index.ts";
  import { touchOnly } from "$lib/touch.ts";
  import ConfirmPopover from "@/components/ConfirmPopover.svelte";
  import Icon from "@/components/Icon.svelte";
  import MarkdownEditor from "@/components/MarkdownEditor.svelte";
  import Modal from "@/components/Modal.svelte";
  import SubmitCap from "@/components/SubmitCap.svelte";

  interface Props {
    // Controlled open — false while the dialog plays its exit.
    open: boolean;
    // The surface finished its exit and may be unmounted.
    onClosed?: () => void;
    annotations: Annotation[];
    // Lifted into App.svelte and autosaved per review; the dialog is a controlled
    // view over the parent's value.
    generalComment: string;
    // The active review's current plan text, so the preview quotes a
    // line-anchored annotation's source lines exactly as the agent will see them.
    planText: string;
    // How the preview cites those lines; must match what the resolve flow sends.
    citation: LineCitation;
    // Retained, unsubmitted composer drafts ("scratches", EXC-634). They are not
    // committed comments and are not sent unless the reviewer Saves one here.
    scratches: ComposerScratch[];
    onGeneralCommentInput: (value: string) => void;
    onSubmit: (generalComment: string) => void;
    onCancel: () => void;
    // Save graduates a scratch into a committed comment included in the feedback;
    // discard drops it for this review. Both act on the source-view controller.
    onSaveScratch: (key: string) => void;
    onDiscardScratch: (key: string) => void;
    // Discard a committed inline comment outright (with confirmation) — the same
    // delete path as the in-source annotation card (EXC-762).
    onDiscardAnnotation: (id: string) => void;
    // "Mark as unsent": demote a committed line comment into the unsent-scratch
    // section. Only line-anchored comments can demote (a scratch is line-ranged).
    onDraftAnnotation: (annotation: LineAnnotation) => void;
    // The review being sent back, forwarded to the general-comment editor so
    // reference completion resolves against it.
    reviewContext?: ReviewContext;
  }
  let {
    open,
    onClosed,
    annotations,
    generalComment,
    planText,
    citation,
    scratches,
    onGeneralCommentInput,
    onSubmit,
    onCancel,
    onSaveScratch,
    onDiscardScratch,
    onDiscardAnnotation,
    onDraftAnnotation,
    reviewContext,
  }: Props = $props();

  // Live preview of exactly what the agent will receive.
  let preview = $derived(formatFeedback(annotations, generalComment, planText, citation));
  // The committed inline comments actually reaching the agent (non-blank), each
  // listed below for a per-comment Discard or Mark as unsent.
  let inlineComments = $derived(pendingInline(annotations));
  let inlineCount = $derived(inlineComments.length);
  // Distinct source locations the pending comments anchor to; only worth showing
  // when it's smaller than the comment count (several comments share a line),
  // otherwise "N comments on N lines" just restates the count.
  let lineCount = $derived(pendingLineCount(annotations));
  // The dialog has nothing to send: no inline comments and a blank general note.
  // Shows a nudge instead of a hollow "0 comments" tally.
  let empty = $derived(inlineCount === 0 && generalComment.trim().length === 0);
  // The general comment is required only when it is the sole possible content —
  // no inline comment will be included, so a blank note leaves nothing to send.
  // When inline comments exist it is genuinely optional, and the label says so.
  let generalRequired = $derived(inlineCount === 0);
  let countSummary = $derived(
    lineCount > 0 && lineCount < inlineCount
      ? `${inlineCount} comments on ${lineCount} line${lineCount === 1 ? "" : "s"} will be included.`
      : `${inlineCount} comment${inlineCount === 1 ? "" : "s"} will be included.`,
  );
  // Scratches are never counted into the tally above (they aren't sent unless
  // Saved), which would otherwise read as a bare contradiction of the "Unsent
  // comments [N]" chip below — so say plainly they won't go unless Saved (EXC-746).
  let draftsHint = $derived(
    scratches.length === 1
      ? "1 unsent comment below won't be sent unless you Save it."
      : `${scratches.length} unsent comments below won't be sent unless you Save them.`,
  );

  function submit() {
    onSubmit(generalComment.trim());
  }
  // Escape-to-dismiss is owned by bits-ui (Modal's onDismiss → onCancel); this
  // handler carries only caret's own ⌘↵/Ctrl+Enter submit chord, on the body wrapper
  // so it fires wherever focus sits. The MarkdownEditor already intercepts the chord
  // (and preventDefault's it), so guard on !defaultPrevented against a double submit.
  function onKey(e: KeyboardEvent) {
    if (isSubmitChord(e) && !e.defaultPrevented) submit();
  }
</script>

<!-- kind="dialog": Escape + backdrop dismiss, routed to onCancel. The host mounts
     this per open (ModalPresence) and keeps it through the exit. The title is the
     heading bits-ui wires as the accessible name. -->
<Modal
  kind="dialog"
  {open}
  {onClosed}
  title="Send the plan back for revision"
  contentClass="rcd-content"
  onDismiss={onCancel}
  onOpenAutoFocus={(e) => {
    // MarkdownEditor autofocuses its own contenteditable on mount (with
    // preventScroll); prevent bits-ui's default first-focusable focus so it
    // stays on the editor rather than jumping to the first button. On touch the dialog
    // takes focus, because a keyboard would cover its keys.
    e.preventDefault();
    if (touchOnly()) topmostDialogContent()?.focus();
  }}
>
  <div class="body" role="presentation" onkeydown={onKey}>
    <div class="field">
      <span class="form-label">
        General comment{#if !generalRequired}{" "}<span class="optional">(optional)</span>{/if}
      </span>
      <MarkdownEditor
        value={generalComment}
        placeholder="Describe the overall changes you want…"
        ariaLabel="General comment"
        ariaRequired={generalRequired}
        {reviewContext}
        autofocus={!touchOnly()}
        onInput={onGeneralCommentInput}
        onSubmitChord={submit}
        onCancelChord={onCancel}
      />
    </div>

    <div class="summary" class:empty>
      {#if empty}
        No comments yet — add inline comments or a general note to send.
      {:else}
        {countSummary}
      {/if}
    </div>
    {#if scratches.length > 0}
      <p class="drafts-hint">{draftsHint}</p>
    {/if}

    <!-- Marking as unsent demotes a comment into "Unsent comments" below, where it
         drops out of the compiled preview and can be Saved back. Only line-anchored
         comments can demote; legacy selection-anchored ones (no line range) offer
         Discard only. -->
    {#if inlineComments.length > 0}
      <section class="inline-comments" aria-labelledby="inline-label">
        <span class="form-label" id="inline-label">
          Inline comments
          <span class="tally stamp metric">{inlineCount}</span>
        </span>
        <!-- A real list, so assistive tech gets a count and each row's position
             instead of a flat run of buttons (EXC-1057). Unnamed on purpose: the
             enclosing section is already a named region. -->
        <ul class="row-list">
          {#each inlineComments as a (a.id)}
            {@const context = isLineAnnotation(a)
              ? sourceLines(a.startLine, a.endLine, planText)
              : []}
            <li class="inline-row">
              <Collapsible.Root class="inline-disclosure">
                <!-- The actions ride the head, never the collapsing body, so they
                     show without expanding (the EXC-746 guard). -->
                <div class="row-head">
                  <Collapsible.Trigger class="row-trigger">
                    <Icon name="chevron-down" size={14} />
                    <span class="anchor metric">
                      {isLineAnnotation(a) ? rangeLabel(a.startLine, a.endLine) : "Comment"}
                    </span>
                    <span class="clamp-line">{a.comment}</span>
                  </Collapsible.Trigger>
                  <div class="inline-actions tray">
                    {#if isLineAnnotation(a)}
                      <Button
                        variant="secondary"
                        size="sm"
                        class="float-chip mark-draft"
                        onclick={() => onDraftAnnotation(a)}
                      >
                        Mark as unsent
                      </Button>
                    {/if}
                    {@render discard(() => onDiscardAnnotation(a.id))}
                  </div>
                </div>
                <Collapsible.Content>
                  <div class="row-body">
                    <pre class="row-text">{a.comment}</pre>
                    <!-- Collapsed by default: the source lines the comment anchors
                         to, so the reviewer can read the code it was written against
                         without leaving the dialog (EXC-762). -->
                    {#if context.length > 0}
                      <Collapsible.Root class="context-disclosure">
                        <Collapsible.Trigger class="row-trigger context-trigger">
                          <Icon name="chevron-down" size={14} />
                          <span class="context-label">Context</span>
                        </Collapsible.Trigger>
                        <Collapsible.Content>
                          <pre class="context-lines">{context.join("\n")}</pre>
                        </Collapsible.Content>
                      </Collapsible.Root>
                    {/if}
                  </div>
                </Collapsible.Content>
              </Collapsible.Root>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    <!-- Unsent composer drafts ("scratches"): text typed into a line composer but
         never submitted. Not committed comments — the count, empty state and preview
         all exclude them — so they are surfaced here for a conscious Save or Discard.
         The wording stays "unsent", never "Draft" (a created, pending annotation), so
         one never looks like a comment that was actually added. -->
    {#if scratches.length > 0}
      <section class="scratches" aria-labelledby="scratches-label">
        <span class="form-label" id="scratches-label">
          <Icon name="message-square-more" size={14} />
          Unsent comments
          <span class="tally tally-unsent stamp metric">{scratches.length}</span>
        </span>
        <p class="scratches-note">
          Comments you started but never sent. Save one to include it, or discard it.
        </p>
        <ul class="row-list">
          {#each scratches as s (s.key)}
            <li class="scratch-row">
              <Collapsible.Root class="scratch-disclosure">
                <div class="row-head">
                  <Collapsible.Trigger class="row-trigger">
                    <Icon name="chevron-down" size={14} />
                    <span class="anchor metric">{rangeLabel(s.startLine, s.endLine)}</span>
                    <span class="clamp-line">{s.text}</span>
                  </Collapsible.Trigger>
                  <div class="scratch-actions tray">
                    <Button
                      variant="secondary"
                      size="sm"
                      class="float-chip save"
                      onclick={() => onSaveScratch(s.key)}
                    >
                      Save
                    </Button>
                    {@render discard(() => onDiscardScratch(s.key))}
                  </div>
                </div>
                <Collapsible.Content>
                  <pre class="row-text">{s.text}</pre>
                </Collapsible.Content>
              </Collapsible.Root>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if preview}
      <div class="preview">
        <Collapsible.Root>
          <Collapsible.Trigger class="preview-trigger">
            <Icon name="chevron-down" size={14} />
            Compiled feedback preview
          </Collapsible.Trigger>
          <Collapsible.Content>
            <pre>{preview}</pre>
          </Collapsible.Content>
        </Collapsible.Root>
      </div>
    {/if}
  </div>

  {#snippet footer()}
    <span class="tray tray-submit">
      <Button variant="secondary" class="float-chip" onclick={onCancel}>Cancel</Button>
      <Button onclick={submit} disabled={!preview} aria-keyshortcuts={ariaKeyshortcutsFor("editor.submit")}>
        Send for revision
        <SubmitCap />
      </Button>
    </span>
  {/snippet}
</Modal>

<!-- Discarding is the destructive one, so it routes through a confirmation; Mark as
     unsent and Save do not. The bubble anchors itself to the trigger — this dialog's
     body scrolls, and bits-ui tracks the button through it. Opening a second row's
     bubble dismisses the first as an outside interaction. -->
{#snippet discard(onConfirm: () => void)}
  <ConfirmPopover question="Discard this comment?" confirmLabel="Discard" {onConfirm}>
    {#snippet trigger(props)}
      <Button {...props} variant="secondary" size="sm" class="float-chip discard">Discard</Button>
    {/snippet}
  </ConfirmPopover>
{/snippet}

<style>
  /* Widen the modal past the shadcn default. app.css scans only lib/components/ui
     for Tailwind, so a max-w utility written here would never be generated — this
     plain :global rule sets the width directly. Specificity (0,2,0) beats the
     vendored `.sm:max-w-sm` (0,1,0); min() keeps the small-screen inset. */
  :global([data-slot="dialog-content"].rcd-content) {
    /* Shared --confirm-dialog-width token (app.css) so this and the approve/reject
       guard (UnsentCommentsDialog's .guard-content) track one width. */
    max-width: min(var(--confirm-dialog-width), calc(100% - 2rem));
    /* Cap the height so a long inline-comment list can't push the modal past the
       screen. Pinning the header/footer rows to auto and the body to 1fr lets ONLY
       the body scroll, keeping the title and the Send/Cancel actions in view; dvh
       tracks the mobile URL-bar viewport. */
    max-height: calc(100dvh - 2rem);
    grid-template-rows: auto minmax(0, 1fr) auto;
  }

  /* The scroll region when the content overflows the capped height. min-height:0
     lets it actually shrink inside the grid row rather than forcing the modal taller.
     It also carries the ⌘↵ keydown (role="presentation": no semantics). */
  .body {
    display: grid;
    /* Without the explicit `0` min, grid items default to min-width:auto
       (min-content) and a long unbroken comment expands the column past the modal,
       forcing a horizontal scroll and shoving the row's action buttons off-screen. */
    grid-template-columns: minmax(0, 1fr);
    gap: 0.8rem;
    overflow-y: auto;
    min-height: 0;
  }
  .field {
    display: block;
  }
  /* The muted notes below take --ink-soft at their faintest: --ink-faint falls under
     4.5:1 on the raised sheet in several palettes. */
  .summary {
    /* Matches the .mono atom's size (--text-sm) but stays in the sans face — this
       is a count summary, not code, so it takes the size without the mono font. */
    font-size: var(--text-sm);
    color: var(--ink-soft);
  }
  /* The empty-state nudge reads as guidance, not a tally — italic to set it apart
     from the count summary without spending the accent. */
  .summary.empty {
    font-style: italic;
  }
  /* The unsent-draft clarifier: the same muted register as the count summary,
     since it qualifies that count rather than competing with it. */
  .drafts-hint {
    margin: 0;
    font-size: var(--text-sm);
    color: var(--ink-soft);
  }

  .inline-comments .form-label {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-bottom: 0.4rem;
  }
  /* Both row groups are real lists (EXC-1057). The minmax column keeps a long
     unbroken comment from widening the list past the modal. */
  .row-list {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.4rem;
    list-style: none;
    margin: 0;
    padding: 0;
  }
  /* Committed comments are raised cards, so they rest in a tray cut into the sheet,
     which gives them a ground to stand on; the unsent wells are cut straight into the
     sheet. */
  .inline-comments .row-list {
    padding: 0.4rem;
    /* The card's corner plus this padding, so the two stay concentric. */
    border-radius: calc(var(--key-radius) + 2 * var(--well-pad) + 0.4rem);
    background: var(--group-floor);
    box-shadow: var(--panel-recess);
  }
  /* A saved comment's card, as it floats over the plan. Its padding is the bezel, so
     the actions' tray nests in its corner, as in an unsent row. */
  .inline-row {
    border-radius: calc(var(--key-radius) + 2 * var(--well-pad));
    background: var(--paper-raised);
    box-shadow: var(--float-surface-low);
    padding: var(--well-pad);
  }
  .inline-comments :global(.inline-disclosure) {
    min-width: 0;
  }
  /* The row's always-visible top line: the trigger grows, the actions stay put, and
     both are vertically centered so a taller button and a one-line trigger read as
     one row rather than top-aligned and off-kilter. */
  .row-head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .inline-actions,
  .scratch-actions {
    flex: none;
  }
  /* On a phone the actions would leave the comment a letter, so they take a line of
     their own under it. */
  @media (max-width: 479px) {
    .row-head {
      flex-wrap: wrap;
      justify-content: flex-end;
    }
    .row-head > :global(.row-trigger) {
      flex: 1 0 100%;
    }
  }

  .scratches .form-label {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-bottom: 0;
  }
  .scratches .form-label :global(.icon) {
    color: color-mix(in lab, var(--attention), var(--stamp-word-toward) var(--stamp-word-mix));
  }
  /* The count beside a section label, stamped into the sheet as the outline's counts
     are; an unsent count takes the comment stamp's tint. Global because the
     approve and reject guard (UnsentCommentsDialog) wears it too. */
  :global(.tally) {
    display: inline-flex;
    align-items: center;
    height: 1.15rem;
    padding: 0 0.42rem;
    border-radius: 99px;
    font-size: var(--text-2xs);
    font-weight: 600;
    line-height: 1;
    letter-spacing: 0;
    text-transform: none;
  }
  :global(.tally.tally-unsent) {
    background: color-mix(in lab, var(--well-floor), var(--attention) var(--stamp-floor));
    color: color-mix(in lab, var(--attention), var(--stamp-word-toward) var(--stamp-word-mix));
  }
  .scratches-note {
    margin: 0.35rem 0 0.6rem;
    font-size: var(--text-sm);
    color: var(--ink-soft);
  }
  /* A committed row is a card; an unsent one is the source marker's tinted well, so it
     never reads as a comment that will be sent. */
  .scratch-row {
    border-radius: calc(var(--key-radius) + 2 * var(--well-pad));
    background: color-mix(in lab, var(--well-floor), var(--attention) var(--unsent-floor));
    box-shadow: var(--well-shade), var(--well-lip);
    padding: var(--well-pad);
  }
  :is(.inline-row, .scratch-row) :global(.row-trigger) {
    border-radius: calc(var(--key-radius) + var(--well-pad));
  }
  .scratches :global(.scratch-disclosure) {
    min-width: 0;
  }

  /* Shared row disclosure trigger (inline + scratch + nested context): a bits-ui
     Collapsible.Trigger (a <button>) reset to read as a plain summary line, with an ink
     wash on hover, which shows on the card and the tinted well alike, signalling the
     whole line toggles it. */
  :global(.row-trigger) {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex: 1 1 auto;
    min-width: 0;
    padding: 0.35rem 0.4rem;
    border: 0;
    border-radius: var(--radius);
    background: none;
    text-align: start;
    cursor: pointer;
    color: inherit;
    font: inherit;
    transition: background var(--dur-state) var(--ease-out);
  }
  :global(.row-trigger:is(:hover, :focus-visible)) {
    background: var(--ink-wash);
  }
  /* The wash takes --ink-soft under 4.5:1 on the unsent tint and the card in some
     palettes, so a hovered row's small labels step up to --ink. */
  :global(.row-trigger:is(:hover, :focus-visible)) :is(.anchor, .context-label) {
    color: var(--ink);
  }
  /* Children carry their own inset, so a scratch row (whose body has no wrapper) and
     an inline row read with the same left edge. */
  .row-body {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.35rem;
  }
  .context-label {
    font-size: var(--text-2xs);
    font-weight: 600;
    color: var(--ink-soft);
  }
  /* Every block of quoted text in the dialog — a comment's own text, the source
     lines it anchors to, the compiled preview — is source, wrapped rather than
     scrolled. Each rule below adds only its own inset and ink. */
  .context-lines,
  .row-text,
  .preview pre {
    font-family: var(--font-mono);
    font-size: var(--text-sm);
    line-height: var(--leading-snug);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  /* Read-only text sits in a cut, as the compiled preview does. It rests in the card's
     foot, one pad in from the card's corner. */
  .context-lines {
    margin: 0.15rem 0 0;
    padding: 0.4rem 0.55rem;
    border-radius: calc(var(--key-radius) + var(--well-pad));
    background: var(--group-floor);
    box-shadow: var(--panel-recess);
    color: var(--ink-soft);
  }
  /* The line-anchor label: a numeric chrome surface, so it takes the tabular metric
     face the rest of the review's line references use. */
  .anchor {
    flex: none;
    font-size: var(--text-2xs);
    font-weight: 600;
    color: var(--ink-soft);
  }
  .row-text {
    margin: 0;
    padding: 0.1rem 0.4rem 0.25rem;
    color: var(--ink);
  }

  /* On hover each cap's label takes its semantic tint — green for the keep, red for
     the drop — so the consequence reads before the click; resting stays quiet. */
  .scratch-actions :global(.save) {
    --cap-label-hover: var(--ok);
  }
  :is(.inline-actions, .scratch-actions) :global(.discard) {
    --cap-label-hover: var(--danger);
  }
  /* Committed-feedback preview: a group cut into the sheet behind a disclosure, showing
     exactly what the agent will receive after the draft/discard edits above. */
  .preview {
    border-radius: var(--radius-lg);
    background: var(--group-floor);
    box-shadow: var(--panel-recess);
  }
  /* The trigger fills the recess's top, so it takes the recess's corners rather than
     being clipped to them: a clip would also cut off a forced-colors focus outline. */
  .preview :global(.preview-trigger) {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    width: 100%;
    padding: 0.5rem 0.7rem;
    border: 0;
    border-radius: var(--radius-lg) var(--radius-lg) 0 0;
    background: none;
    text-align: start;
    cursor: pointer;
    font-size: var(--text-xs);
    color: var(--ink-soft);
    transition: background var(--dur-state) var(--ease-out);
  }
  .preview :global(.preview-trigger[data-state="closed"]) {
    border-radius: var(--radius-lg);
  }
  .preview :global(.preview-trigger:is(:hover, :focus-visible)) {
    background: var(--ink-wash);
  }
  .preview pre {
    margin: 0;
    padding: 0.5rem 0.8rem 0.8rem;
    color: var(--ink);
  }

  /* The disclosure chevron, rotated by the Collapsible's data-state — right when
     closed, down when open. Scoped under .rcd-content so the global selector can't
     reach collapsibles elsewhere. --ink-faint misses the non-text floor on the unsent
     tint in some palettes. */
  :global(.rcd-content [data-slot="collapsible-trigger"] svg) {
    flex: none;
    color: var(--ink-soft);
    transition: transform var(--dur-state) var(--ease-out);
  }
  :global(.rcd-content [data-slot="collapsible-trigger"][data-state="closed"] svg) {
    transform: rotate(-90deg);
  }

  /* Animated expand/collapse of the disclosure body, driven by bits-ui's own
     measured height var + data-state. The Collapsible's presence machine keeps the
     node mounted until animationend, so this has to be a keyframe animation rather
     than a tween. The one global reduced-motion rule in app.css neutralizes it (a
     per-component block would be dead CSS — see motion.test.ts). */
  :global(.rcd-content [data-slot="collapsible-content"]) {
    overflow: hidden;
  }
  :global(.rcd-content [data-slot="collapsible-content"][data-state="open"]) {
    animation: rcd-expand var(--dur-state) var(--ease-out);
  }
  :global(.rcd-content [data-slot="collapsible-content"][data-state="closed"]) {
    animation: rcd-collapse var(--dur-state) var(--ease-out);
  }
  @keyframes rcd-expand {
    from {
      height: 0;
    }
    to {
      height: var(--bits-collapsible-content-height);
    }
  }
  @keyframes rcd-collapse {
    from {
      height: var(--bits-collapsible-content-height);
    }
    to {
      height: 0;
    }
  }

</style>
