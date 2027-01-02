<script lang="ts">
  // Single-document source view: a thin Svelte shell over @pierre/diffs'
  // File class. All imperative lifecycle work lives in the controller
  // (instance.ts); this component only binds the container and feeds prop
  // changes through sync().
  import { File, type FileContents } from "@pierre/diffs";
  import { createDiffViewLifecycle } from "$lib/diffview/instance.ts";
  import { createLineDrag } from "$lib/diffview/lineDrag.ts";
  import { shouldCommentOnLineClick } from "$lib/diffview/annotationSlot.ts";
  import type { FileRefSpan, FileRefSpanMap } from "$lib/diffview/fileRefs.ts";
  import { tagFileRefTokens } from "$lib/diffview/fileRefTag.ts";
  import { type ComposedTokenHandlers, composeTokenHandlers } from "$lib/diffview/linkInteractions.ts";
  import { type ImageSpanMap, type LinkSpanMap, openLinkInNewTab } from "$lib/diffview/links.ts";
  import { syncInlineImages } from "$lib/diffview/inlineImages.ts";
  import { type SourceViewGutter, type SourceViewLibOptions, toFileOptions } from "$lib/diffview/options.ts";
  import { followCursorLine, placeCursorLine, scrollToLine } from "$lib/diffview/scroll.ts";
  import { holdUtilityWhileFocused } from "$lib/diffview/utilityFocus.ts";
  import { tagCursorRow } from "$lib/diffview/lineCursor.ts";
  import { clearSearchHighlights, paintSearchHighlights } from "$lib/diffview/searchHighlight.ts";
  import type { SearchMatch } from "$lib/diffview/planSearch.ts";
  import { type CodeBlockRange, codeBlockRanges, tagCodeBlockRows } from "$lib/diffview/codeBlocks.ts";
  import { headingLines, tagHeadingRows } from "$lib/diffview/headings.ts";
  import { decorateInlineRuns } from "$lib/diffview/inlineDecorate.ts";
  import type { InlineSpanMap } from "$lib/diffview/inlineSpans.ts";
  import {
    applyCodeBlockReflow,
    markScrollingCards,
    syncCodeBlockCards,
  } from "$lib/diffview/codeBlockScroll.ts";
  import { paintCardSelection, type SelectedLines } from "$lib/diffview/cardSelection.ts";
  import { selectionIn, selectionText } from "$lib/diffview/selectionCopy.ts";
  import { foldRowsFrom } from "$lib/foldStart.ts";
  import { tagThematicBreakRows, thematicBreakLines } from "$lib/diffview/thematicBreaks.ts";
  import { type TableRange, syncTableCards, tableRanges } from "$lib/diffview/tables.ts";
  import { attachFenceLanguages } from "$lib/diffview/languages.ts";
  import { registerCaretDiffThemes } from "$lib/diffview/theme.ts";
  import {
    libraryContents,
    type SourceDocument,
    type SourceLineAnnotation,
    type SourceViewApi,
    type SourceViewOptions,
  } from "$lib/diffview/types.ts";

  // Teach the library's highlighter caret's themes before the first render
  // selects them. Idempotent, so calling it from each wrapper is safe.
  registerCaretDiffThemes();

  interface Props {
    /** The document to render. */
    doc: SourceDocument;
    /** Content identity (e.g. review id + version). Changing it recreates
     * the underlying view instance; any other prop change updates it in
     * place, preserving scroll and DOM state. */
    contentKey: string;
    options?: SourceViewOptions;
    annotations?: SourceLineAnnotation[];
    /** Opt-in link layer: per-line clickable spans for the rendered display
     * text (from buildLinkLayer). When present, a click on a link token opens
     * its URL and hovering reveals the full URL. Omit it to render plain. */
    links?: LinkSpanMap;
    /** Opens a clicked link. Defaults to a new tab with noopener,noreferrer;
     * overridable for testing. */
    openUrl?: (href: string) => void;
    /** Opt-in filename-reference layer (EXC-687): per-line spans for the resolved
     * file references in the display text. When present, the token starting each
     * reference is tagged (data-file-ref) so the override sheet draws the file
     * icon and the hover highlight; a reference whose label hides its path also
     * reveals that path in the link tooltip on hover (EXC-954). Clicking one
     * reports up so the host can show the excerpt preview (EXC-840). */
    fileRefs?: FileRefSpanMap;
    /** A token over a file reference was clicked, with the token element to
     * anchor the preview to. */
    onFileRefClick?: (ref: FileRefSpan, tokenElement: HTMLElement) => void;
    /** Opt-in inline-markdown layer (EXC-855, EXC-867): the flat atomic runs per
     * display line. Each row's tokens are split so none straddles a run, then
     * tagged data-md so the override sheet draws the emphasis chips. Omit it to
     * leave rows as the library painted them. Compare mode never reaches this pass
     * at all — it renders SourceDiffView, a different component — since these
     * affordances are single-version only. */
    inline?: InlineSpanMap;
    /** Opt-in image layer (EXC-870): the drawable images per display line. Each
     * one is added to its row as an `<img>` that grows the row track, while the
     * `![alt](url)` that names it stays in the text beside it. Only http/https
     * targets reach here (links.ts gates them), and a load failure hides the
     * element so the row falls back to the literal markdown and its link chip.
     * Omit it to render no images at all. */
    images?: ImageSpanMap;
    /** Opt-in blockquote layer (EXC-863): the nesting depth per display line.
     * Each quoted row is tagged data-quote-depth so the override sheet subdues
     * the whole line's ink — a row property, not a run one — while the level bars
     * themselves ride the marker runs `inline` already carries. Omit it to leave
     * quoted rows undistinguished. */
    quoteDepth?: ReadonlyMap<number, number>;
    /** Fires once the view's container is bound, handing the parent an
     * imperative API (currently scroll-to-line) that closes over the container.
     * Lets callers jump the view without reaching into the library's DOM. */
    onReady?: (api: SourceViewApi) => void;
    /** Opt-in line-comment gutter: enables the built-in hover `+`, reports the
     * selected range, and renders inline annotation/composer DOM per line.
     * Omit it for a read-only view (no gutter affordance). */
    gutter?: SourceViewGutter;
    /** Opt-in row-click commenting: a plain click anywhere on a line opens a
     * comment on it. Skipped when the click lands on a link or while the reviewer
     * is selecting text. Omit it to leave lines non-interactive. */
    onLineComment?: (line: number) => void;
    /** Opt-in content-drag range commenting (EXC-639): a plain click-drag across
     * the code body selects a line span and, on release, opens a range comment for
     * it. While such a drag is active the competing native text-selection is
     * suppressed; holding Shift bows out so the browser selects text natively (the
     * copy escape-hatch). Omit it to leave content drags as plain text selection. */
    onLineRangeComment?: (startLine: number, endLine: number) => void;
    /** Reports the live drag range (ascending) on every change, or null when the
     * gesture ends, so the host can mirror it in a readout. Optional. */
    onLineRangePreview?: (range: { startLine: number; endLine: number } | null) => void;
    /** The range to keep marked in the library's own selection, which the held glass
     * covers — typically the open composer's range. null clears it.
     * The library marks its gutter/+ selection on its own, but never clears it
     * when caret's composer closes; mirroring the composer range here (and clearing
     * on close) keeps the marks tied to the composer's lifetime. */
    selectedRange?: { startLine: number; endLine: number } | null;
    /** The 1-based line the keyboard cursor sits on, tagged data-caret-cursor on
     * its shadow row, where sourceMarks.ts finds it (EXC-788). null clears it.
     * Distinct from selectedRange: the cursor is a persistent, neutral focus
     * marker, not the amber composer selection. */
    cursorLine?: number | null;
    /** The vim `/` search matches to highlight (EXC-832): 0-based-column spans over
     * the rendered source, painted via the CSS Custom Highlight API in the repaint
     * pass. Empty or omitted clears the highlights. */
    searchMatches?: SearchMatch[];
    /** Index of the current (active) match within `searchMatches` — painted with the
     * strong highlight while the others get the dim underlay. -1 (default) = none. */
    currentMatchIndex?: number;
    /** The fenced blocks the reviewer has soft-wrapped (EXC-1386), by 1-based opening
     * line. Each one's scroll card is marked so the override sheet wraps its rows;
     * omitted or empty leaves every block scrolling horizontally. */
    reflowedBlocks?: ReadonlySet<number>;
    /** Shift is held: a press selects text rather than lines, so the body shows the
     * text cursor. */
    selectText?: boolean;
    /** The keyboard moved the line last, so the "+" leaves the mouse's. */
    keysLead?: boolean;
    /** The 1-based line the closed fold hides the plan from; null or omitted hides
     * nothing. */
    foldedFrom?: number | null;
  }

  let {
    doc,
    contentKey,
    options = {},
    annotations,
    links,
    openUrl = openLinkInNewTab,
    fileRefs,
    onFileRefClick,
    inline,
    images,
    quoteDepth,
    onReady,
    gutter,
    onLineComment,
    onLineRangeComment,
    onLineRangePreview,
    selectedRange = null,
    cursorLine = null,
    searchMatches,
    currentMatchIndex = -1,
    reflowedBlocks,
    selectText = false,
    keysLead = false,
    foldedFrom = null,
  }: Props = $props();

  // The container div is component markup, so the instance must not remove
  // it on cleanUp — construct container-managed (third constructor arg).
  const lifecycle = createDiffViewLifecycle<
    SourceViewLibOptions,
    SourceLineAnnotation,
    { file: FileContents }
  >({ create: (libOptions) => new File(libOptions, undefined, true) });

  let container: HTMLElement | undefined = $state();

  // Hand the parent the scroll-to-line API + host once the container exists. The
  // container is stable for the component's life, and `notified` keeps this to a
  // single hand-off even though `onReady`'s identity can change across parent
  // re-renders (the parent passes an inline arrow).
  let notified = false;
  $effect(() => {
    if (container == null || notified) return;
    notified = true;
    const el = container;
    onReady?.({
      scrollToLine: (line) => scrollToLine(el, line),
      followCursorLine: (line) => followCursorLine(el, line),
      placeCursorLine: (line, where) => placeCursorLine(el, line, where),
      host: el,
    });
  });

  // All token-handler composition lives in composeTokenHandlers — the single
  // owner of the library's one enter/leave/click slot, the useTokenTransformer
  // flag those handlers need, and the link-click/row-click race coordination
  // (its wasLinkClick is read in handleLineClick below). The composed object
  // closes over the span map and opener, so it only changes when the link layer
  // does — a stable `links` reference keeps it referentially stable, so
  // libOptions stays change-detectable by the lifecycle.
  const token = $derived<ComposedTokenHandlers | undefined>(
    composeTokenHandlers(links, fileRefs, { openUrl, onFileRefClick }),
  );

  const handleLineClick: NonNullable<SourceViewLibOptions["onLineClick"]> = (props) => {
    // The code renders in an open shadow root; window.getSelection() can't observe
    // a selection inside it, so prefer the shadow root's own getSelection() (a
    // Chromium extension) and fall back to the document selection. In practice a
    // drag-select also suppresses the click that drives this handler, so the guard
    // is a backstop rather than the sole defense.
    const root = container?.shadowRoot as
      | (ShadowRoot & { getSelection?: () => Selection | null })
      | undefined;
    const selection = root?.getSelection?.() ?? (typeof getSelection === "function" ? getSelection() : null);
    const open = shouldCommentOnLineClick({
      numberColumn: props.numberColumn,
      linkConsumed: token?.wasLinkClick(props.event) ?? false,
      selectionCollapsed: selection == null || selection.isCollapsed,
      shiftKey: props.event.shiftKey,
    });
    if (open) onLineComment?.(props.lineNumber);
  };
  const lineClick = $derived(onLineComment == null ? undefined : handleLineClick);

  // The range currently marked selected, mirrored non-reactively so the observer and
  // the repaint pass below can re-apply the cards' share of it without re-arming on
  // every row a drag crosses — the same shape cursorMirror and searchMirror use.
  let selectionMirror: SelectedLines | null = null;

  /** Take a range the library or the composer reports, and repaint the cards' share
   * of the marks from it. Ascending: the library reports a gutter drag in gesture
   * order, so an upward drag arrives end-first. */
  function trackSelection(range: { start: number; end: number } | null): void {
    selectionMirror =
      range == null
        ? null
        : { start: Math.min(range.start, range.end), end: Math.max(range.start, range.end) };
    paintCardSelection(container?.shadowRoot ?? null, selectionMirror);
  }

  // The library's own drag callbacks, wrapped so the cards keep up with it. On its
  // FIRST frame a drag that stays inside a card mutates no attribute at all — the
  // library skips every row it crosses — so the observer below has nothing to fire on
  // and these are the only signal that the range moved. (From the second frame the
  // library's clear removes what this pass wrote, so the observer does fire.) The
  // host's own callbacks still run, unchanged.
  const trackedGutter = $derived.by(() => {
    if (gutter == null) return undefined;
    const host = gutter;
    return {
      ...host,
      onLineSelectionStart: (range: { start: number; end: number } | null) => {
        trackSelection(range);
        host.onLineSelectionStart?.(range);
      },
      onLineSelectionChange: (range: { start: number; end: number } | null) => {
        trackSelection(range);
        host.onLineSelectionChange?.(range);
      },
      onLineSelectionEnd: (range: { start: number; end: number } | null) => {
        trackSelection(range);
        host.onLineSelectionEnd?.(range);
      },
    };
  });

  const libOptions = $derived(toFileOptions(options, token, trackedGutter, lineClick));

  // Mount-once effect: reads no reactive state, returns the teardown.
  $effect(() => () => lifecycle.destroy());

  $effect(() => {
    if (container == null) return;
    lifecycle.sync({
      contentKey,
      container,
      content: { file: libraryContents(doc) },
      options: libOptions,
      annotations,
    });
  });
  // After the render above, which attaches the shadow root.
  $effect(() => {
    const root = container?.shadowRoot;
    if (root == null) return;
    return holdUtilityWhileFocused(root);
  });

  // The library highlights the doc as one "markdown" file and attaches only that
  // grammar, so without this every fenced block renders in a single un-tokenized
  // color. See languages.ts.
  $effect(() => attachFenceLanguages(doc.text, lifecycle.rehighlight));

  // Content-drag range commenting (EXC-639). The @pierre/diffs view only starts a
  // line selection from the gutter and never opens the composer, so caret owns the
  // drag across the code *body*: the pure lineDrag controller decides the range,
  // the effect below feeds it real pointer events, mirrors the live range into the
  // library's own selection highlight (lifecycle.select) so it reads identically to
  // a gutter drag, suppresses the competing native text-selection, and reports
  // preview + commit up.
  //
  // Range commenting is opt-in: a read-only view passes no onLineRangeComment. The
  // derived (not the raw prop) keeps the effect below tracking a stable boolean, so
  // it sets up once instead of re-running each time the parent re-renders and the
  // inline onLineRangeComment arrow gets a fresh identity.
  const rangeCommentingEnabled = $derived(onLineRangeComment != null);

  function lineAtPoint(clientX: number, clientY: number): number | null {
    const root = container?.shadowRoot;
    if (root == null) return null;
    const el = root.elementFromPoint(clientX, clientY);
    if (!(el instanceof Element)) return null;
    // The gutter number column is the library's own drag; the body initiates ours.
    if (el.closest("[data-column-number],[data-gutter-utility-slot]")) return null;
    const row = el.closest("[data-line]");
    const n = row == null ? Number.NaN : Number.parseInt(row.getAttribute("data-line") ?? "", 10);
    return Number.isFinite(n) ? n : null;
  }

  $effect(() => {
    const host = container;
    if (host == null || !rangeCommentingEnabled) return;
    const drag = createLineDrag({
      lineFromPoint: lineAtPoint,
      onPreview: (range) => {
        const lines = range == null ? null : { start: range.startLine, end: range.endLine };
        lifecycle.select(lines);
        // The cards' share of those marks, from the same range. setSelectedLines renders
        // synchronously and fires none of the library's selection callbacks, so this is
        // the body drag's only route into the mirror — and the body drag is caret's own
        // range gesture, not the library's.
        trackSelection(lines);
        onLineRangePreview?.(range);
      },
      onCommit: (range) => {
        // The controller already cleared the drag highlight via onPreview(null); the
        // composer that opens here re-highlights the range through `selectedRange`.
        onLineRangeComment?.(range.startLine, range.endLine);
      },
    });

    // A plain body drag must not paint the browser's native text selection over the
    // span it is range-selecting. selectstart is not a composed event, so a document
    // listener never sees selections that begin inside the library's shadow root;
    // instead user-select:none is set on the host for the drag's lifetime. user-select
    // is inherited, so it reaches the shadow content (the library only sets it on its
    // change-indicator pseudo, never the code body). Shift+drag never arms, so it
    // still selects text natively (the copy escape-hatch); suppression is cleared on
    // every terminator — pointerup, pointercancel, window blur (release outside the
    // window) — so it can never wedge on. The controller owns the arm decision.
    const onMove = (e: PointerEvent) => drag.pointermove(e);
    function suppressNativeSelect(on: boolean): void {
      // host is null-checked at the guard above and is const, but TS doesn't carry
      // that narrowing into this nested closure, so assert it here.
      for (const prop of ["user-select", "-webkit-user-select"]) {
        if (on) host!.style.setProperty(prop, "none");
        else host!.style.removeProperty(prop);
      }
    }
    function endGesture(): void {
      suppressNativeSelect(false);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onCancelGesture);
      window.removeEventListener("blur", onCancelGesture);
    }
    function onUp(e: PointerEvent): void {
      drag.pointerup(e);
      endGesture();
    }
    function onCancelGesture(): void {
      drag.cancel();
      endGesture();
    }
    const onDown = (e: PointerEvent) => {
      if (!drag.pointerdown(e)) return; // not a plain primary press on the code body
      suppressNativeSelect(true);
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onCancelGesture);
      window.addEventListener("blur", onCancelGesture);
    };

    host.addEventListener("pointerdown", onDown);
    return () => {
      host.removeEventListener("pointerdown", onDown);
      drag.cancel(); // mid-drag teardown: clear the controller + the library highlight
      endGesture();
    };
  });

  // Reflect the open composer's range (or null) into setSelectedLines. This tracks
  // only `selectedRange`, which stays a stable null throughout a gutter drag, so it
  // never clobbers the library's own in-drag highlight — it acts only as a composer
  // opens or closes.
  $effect(() => {
    const range =
      selectedRange == null
        ? null
        : { start: selectedRange.startLine, end: selectedRange.endLine };
    lifecycle.select(range);
    trackSelection(range);
  });

  // The cards' half of the marks, kept in step with the library's. renderSelection
  // reaches only [data-content]'s direct children, so a carded row goes unmarked
  // however the selection arrived; this observer is the trigger, rather than a call
  // beside each source, because the library queues that render in a rAF it registers
  // BEFORE reporting the change — painting from the callback alone would be wiped by
  // the frame that follows. Its clear is a subtree query and does reach into a card,
  // so every library write shows up here and is answered. paintCardSelection writes
  // only where the value differs, so its own writes settle in one further callback
  // instead of looping. Deliberately NOT folded into the repaint observer below: that
  // one would re-run the inline-decoration and file-reference passes on every
  // frame of a drag.
  $effect(() => {
    const root = container?.shadowRoot;
    if (root == null) return;
    const observer = new MutationObserver(() => paintCardSelection(root, selectionMirror));
    observer.observe(root, {
      attributes: true,
      subtree: true,
      attributeFilter: ["data-selected-line"],
    });
    return () => observer.disconnect();
  });

  // Fenced-code-block panel decoration (EXC-692). The library paints no per-line
  // code marker, so caret tags the shadow-DOM content rows (data-code-line / -start
  // / -end) that the panel CSS in coreStyles.ts styles.
  //
  // Memoize the ranges on the rendered text so an unchanged poll tick yields the
  // SAME array reference — the parent passes a fresh `doc` literal each render, and
  // without this the observer effect below would re-arm (disconnect + reconnect the
  // MutationObserver) every tick. Mirrors DiffPlanView's linkLayer/headings memo.
  let rangesMemo: { text: string; ranges: CodeBlockRange[] } | undefined;
  const codeRanges = $derived.by(() => {
    if (rangesMemo?.text !== doc.text) {
      rangesMemo = { text: doc.text, ranges: codeBlockRanges(doc.text) };
    }
    return rangesMemo.ranges;
  });

  // The thematic breaks (EXC-862), memoized on the same rendered text and for the same
  // reason: a fresh Set each poll tick would re-arm the observer effect below. Detection
  // is whole-document rather than per-line — what makes a `---` a rule rather than a
  // setext underline is the block structure around it. Derived from codeRanges: the
  // module's own lexer already excludes a fenced line, but caret's fence scan is wider
  // than CommonMark's, and a rule must never land on a row the panel paints as code.
  let breaksMemo: { text: string; breaks: Set<number> } | undefined;
  const thematicBreaks = $derived.by(() => {
    if (breaksMemo?.text !== doc.text) {
      breaksMemo = { text: doc.text, breaks: thematicBreakLines(doc.text, codeRanges) };
    }
    return breaksMemo.breaks;
  });

  // The heading rows, memoized like the breaks above and derived from codeRanges for the
  // same reason.
  let headingsMemo: { text: string; headings: Map<number, number> } | undefined;
  const headings = $derived.by(() => {
    if (headingsMemo?.text !== doc.text) {
      headingsMemo = { text: doc.text, headings: headingLines(doc.text, codeRanges) };
    }
    return headingsMemo.headings;
  });

  // The GFM tables (EXC-864), memoized on the same rendered text and for the same
  // reason: a fresh array each poll tick would re-arm the observer effect below.
  // Derived from codeRanges so a table written inside a fence stays code.
  let tablesMemo: { text: string; tables: TableRange[] } | undefined;
  const tableSpans = $derived.by(() => {
    if (tablesMemo?.text !== doc.text) {
      tablesMemo = { text: doc.text, tables: tableRanges(doc.text, codeRanges) };
    }
    return tablesMemo.tables;
  });

  // The keyboard cursor's line (EXC-788). Mirrored into a plain (non-reactive)
  // let so the repaint observer's tag() below re-applies the cursor tag after a
  // library row rewrite WITHOUT re-arming the observer on every cursor move —
  // reading a rune there would re-run that effect (and disconnect/reconnect the
  // MutationObserver) on each j/k.
  let cursorMirror: number | null = null;
  $effect(() => {
    cursorMirror = cursorLine;
    tagCursorRow(container?.shadowRoot ?? null, cursorLine);
  });

  // The vim `/` search highlights (EXC-832), the same non-reactive-mirror pattern as
  // the cursor above: this reactive effect paints on every match/index change, and
  // the repaint observer's tag() re-applies from the mirror after a library row
  // rewrite — without re-arming this effect (or the observer) on each keystroke.
  // paintSearchHighlights clears-then-sets internally, so this stays self-cleaning.
  let searchMirror: SearchMatch[] = [];
  let searchIndexMirror = -1;
  $effect(() => {
    searchMirror = searchMatches ?? [];
    searchIndexMirror = currentMatchIndex;
    const root = container?.shadowRoot;
    if (root != null) paintSearchHighlights(root, searchMirror, searchIndexMirror);
  });

  // The closed fold, mirrored as the cursor is above.
  let foldMirror: number | null = null;
  $effect(() => {
    foldMirror = foldedFrom;
    const root = container?.shadowRoot;
    if (root != null) foldRowsFrom(root, foldedFrom);
  });

  // Rebuild the copied text from the selection's own rows (selectionCopy.ts), because
  // Chromium's serializer reads the layout tree and a blank source line has no line box
  // for it to find — a selection spanning two paragraphs would otherwise come back with
  // them fused. The listener sits on the host because a shadow selection's copy event
  // retargets there; the RANGE has to come from the shadow root's own selection, since
  // the document-level one is retargeted to the host and would clone the whole view.
  $effect(() => {
    const host = container;
    if (host == null) return;
    const onCopy = (event: ClipboardEvent) => {
      const root = host.shadowRoot;
      if (root == null) return;
      const text = selectionText(selectionIn(root));
      if (text === null) return;
      event.clipboardData?.setData("text/plain", text);
      event.preventDefault();
    };
    host.addEventListener("copy", onCopy);
    return () => host.removeEventListener("copy", onCopy);
  });

  // Clear the document-global search highlights when this view unmounts (compare
  // toggle, review switch) so they don't linger over a torn-down shadow root.
  $effect(() => () => {
    clearSearchHighlights();
  });

  // Stable empty maps for every layer's "none of these on this plan" case, so each
  // pass still clears any prior icons, chips or pictures without allocating each
  // repaint.
  const EMPTY_FILE_REFS: FileRefSpanMap = new Map();
  const EMPTY_INLINE: InlineSpanMap = new Map();
  const EMPTY_IMAGES: ImageSpanMap = new Map();
  const EMPTY_QUOTES: Map<number, number> = new Map();
  const EMPTY_REFLOWED: ReadonlySet<number> = new Set();
  $effect(() => {
    const root = container?.shadowRoot;
    if (root == null) return;
    const ranges = codeRanges;
    // Snapshot the resolved file references so the effect re-arms when the set
    // changes (a resolve completes); the file icon is tagged onto the token that
    // starts each reference (EXC-687), re-applied on every repaint alongside the
    // code-block tagging so it survives the library's row rewrites.
    const refs = fileRefs;
    // The other layers are snapshotted the same way. Each is memoized — by the
    // parent for the ones riding the link layer, above for the ones derived from the
    // rendered text — so none of them re-arms the observer on every render.
    const inlineSpans = inline;
    const breaks = thematicBreaks;
    const headingRows = headings;
    const tables = tableSpans;
    const imageSpans = images;
    const quotes = quoteDepth;
    const reflowed = reflowedBlocks;
    let raf = 0;
    let release = 0;
    // Tag the rows, then wrap each block in its card (EXC-729). Both re-run after every
    // library repaint via the observer below; syncCodeBlockCards is idempotent (an
    // already-correct block mutates nothing), so its own wrap/unwrap settles in one extra frame
    // rather than looping the observer. Tagging runs first so the rows carry data-code-line etc.
    // before they are moved into a card.
    const tag = () => {
      raf = 0;
      tagCodeBlockRows(root, ranges);
      // Mark the rows that ARE a horizontal rule (EXC-862). Beside the code-block tagging
      // because it is the same kind of pass — one attribute per row, no nodes — and it
      // depends on nothing else here, so its position costs no frame either way.
      tagThematicBreakRows(root, breaks);
      tagHeadingRows(root, headingRows);
      syncCodeBlockCards(root, ranges);
      // Always run, so a populated→empty transition clears the marks too.
      applyCodeBlockReflow(root, reflowed ?? EMPTY_REFLOWED);
      // After the reflow marks, which change a card's width.
      markScrollingCards(root);
      // Card each table and group its rows' tokens into cells (EXC-864). BEFORE the
      // inline pass, which walks a row through tokenChildren: it has to see the
      // celled row so both passes partition the same column space. Idempotent for
      // the same reason as the card pass above.
      syncTableCards(root, tables);
      // Split each row's tokens on the inline-run and file-reference boundaries and
      // tag them (EXC-867). This MUST precede tagFileRefTokens: it produces the
      // partition that pass walks, and the cut at a reference's own columns is what
      // lets the glyph land on a token bounded by the reference rather than on a
      // coarse prose run tagTokenAt would refuse. Idempotent — a settled row mutates
      // nothing — so it costs one extra frame rather than looping the observer.
      decorateInlineRuns(
        root,
        inlineSpans ?? EMPTY_INLINE,
        refs ?? EMPTY_FILE_REFS,
        quotes ?? EMPTY_QUOTES,
      );
      // Always run — the clear-stale pass lives inside tagFileRefTokens, so a
      // populated→empty transition still drops the prior icons.
      tagFileRefTokens(root, refs ?? EMPTY_FILE_REFS);
      // Draw the plan's images onto their rows (EXC-870). Ordered last as the only
      // pass here that ADDS a node rather than tagging or splitting one; the token
      // passes above are indifferent either way, since an appended <img> holds no
      // characters at the end of the line. Idempotent, so a settled row costs one
      // comparison rather than an observer loop, and always run so a
      // populated→empty transition clears the prior images.
      syncInlineImages(root, imageSpans ?? EMPTY_IMAGES);
      // Re-apply the cursor tag after a repaint from the non-reactive mirror
      // (the reactive effect above owns applying a move).
      tagCursorRow(root, cursorMirror);
      // Re-paint the search highlights too: the CSS Custom Highlight ranges point at
      // the old rows the repaint just replaced, so rebuild them against the fresh DOM.
      paintSearchHighlights(root, searchMirror, searchIndexMirror);
      // And the cards' share of the selection's marks, last: the rows only just moved
      // into their cards above, and the library marked them while they were still
      // flat, so this is what re-states the marks a re-card could not carry.
      paintCardSelection(root, selectionMirror);
      // After the cards, since a fold that starts at one hides the whole card.
      foldRowsFrom(root, foldMirror);
      cancelAnimationFrame(release);
      release = requestAnimationFrame(() => {
        if (raf === 0) container?.style.removeProperty("overflow-anchor");
      });
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(tag);
    };
    tag();
    // Scroll anchoring stays off from a repaint until the pass above has re-carded it: in
    // between, every card above the view is flat rows, and an anchor taken then shifts the
    // plan by the cards' whole height difference. The fold can't wait for that pass: the
    // repainted rows would show for a frame.
    const hold = () => {
      foldRowsFrom(root, foldMirror);
      container?.style.setProperty("overflow-anchor", "none");
      schedule();
    };
    const observer = new MutationObserver(hold);
    observer.observe(root, { childList: true, subtree: true });
    // A resize can move a block across the fit/overflow line — its card is capped, but
    // shrinks below its cap on a narrow viewport — and fires no DOM mutation the observer
    // above would catch.
    const resize = new ResizeObserver(schedule);
    if (container != null) resize.observe(container);
    return () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(release);
      container?.style.removeProperty("overflow-anchor");
      observer.disconnect();
      resize.disconnect();
    };
  });
</script>

<div
  bind:this={container}
  class="diffview"
  data-select-text={selectText ? "" : undefined}
  data-keys-lead={keysLead ? "" : undefined}></div>
