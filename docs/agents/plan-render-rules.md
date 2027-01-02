# Plan Render Rules

*Audience: coding agents and contributors changing how a plan is rendered —
`ui/src/lib/diffview/`, the `SourceView` / `DiffPlanView` components, and the preview
renderer `ui/src/lib/planMarkdown.ts`, its source-line map `ui/src/lib/planSourceMap.ts`,
its code-block highlight pass `ui/src/lib/previewCode.ts`, its reference-tagging pass
`ui/src/lib/previewRefs.ts`, its comment slots `ui/src/lib/previewComments.ts`, its search
`ui/src/lib/previewSearch.ts`, its mount `ui/src/components/PlanPreview.svelte`, the
source/preview surface table `ui/src/lib/planView.ts`, the outline peek's copy of either
surface `ui/src/lib/peekSnippet.ts`, and the working detail's fold
`ui/src/lib/detailFold.ts`, `ui/src/lib/foldStart.ts` and
`ui/src/components/DetailFoldControl.svelte`.*

The **source view** renders a plan as **line-numbered markdown source**. Every decoration
the reviewer sees is drawn over the characters they would copy. Everything up to § The
preview renderer is the contract the whole `ui/src/lib/diffview/` layer shares; each
module's own header carries only what is local to it. The preview is a second surface
rendered from the same stored text, not an exception to transform-in-place. The reader
switches between the two with the plan view's **Source** toggle; compare mode always shows
source.

## Transform in place (EXC-855)

**Markers stay in the text and are marked, not removed.** Emphasis markers, backticks,
task brackets, quote markers and list bullets are all still there in the DOM; the sheet
overdraws them. That is what keeps the row's gutter number, its hover comment affordance
and its cursor reachability intact, and what makes copy, `/` search, vim motions and
comment anchors all resolve against the same column space.

Three constructs are allowed out of it, and no more:

- **Link collapse** (`links.ts`) — `[label](target)` collapses to `label` and `<url>` to
  `url`. This is the only display rewrite in the layer, and therefore the only reason a
  display column ever differs from a source column.
- **Tables** (`tables.ts`) — the one construct that **restructures** rather than
  overdrawing, because a row's `|` columns do not line up with the table's columns and
  alignment has to come from layout. No character is added, removed or moved.
- **Images** (`inlineImages.ts`) — the picture is **added** to the row, never substituted
  for it. The literal `![alt](url)` stays, so copy carries the real markdown.

Reaching for a fourth exception means changing this file first.

## The pipeline

```graphviz
digraph plan_render {
    rankdir=LR;
    "plan text" [shape=note];
    "links.ts" [shape=box];
    "inlineSpans.ts" [shape=box];
    "inlineDecorate.ts" [shape=box];
    "coreStyles.ts" [shape=box];

    "plan text" -> "links.ts" [label="per line"];
    "links.ts" -> "inlineSpans.ts" [label="display text"];
    "inlineSpans.ts" -> "inlineDecorate.ts" [label="flat runs"];
    "inlineDecorate.ts" -> "coreStyles.ts" [label="tagged tokens"];
}
```

- **`links.ts`** collapses links one line at a time — the only rewrite of plan text. It
  returns display text plus five layers keyed by display line: clickable link spans, file
  references, flat inline runs, blockquote depth, and images. The runs and the depth come
  from handing every display line to `inlineSpans.ts` at once. A resolved reference is
  literal text: `claimResolved(layer, fileRefs)` drops any markup inside one, so a path
  whose characters spell emphasis (`__init__.py`) reads as the path, and a run that names
  nothing keeps its markdown. The preview matches it: `renderPlanMarkdown` lexes each
  resolved path the reference shows as one text token, so the path renders literally and
  `previewRefs.ts` finds it verbatim. A prose link label keeps its markdown.
- **`inlineSpans.ts`** lexes inline markup a paragraph at a time and emits the flat atomic
  runs per display line — one span per element-bounded stretch of identical attribute set.
  Runs are **flat by requirement**, not by style: a nested wrapper would break the token
  partition below. Abutting elements are never fused, because that boundary is where a
  pill's rounded end gets drawn. A run cut from an element that crosses a line break names
  the members that do (`continues` / `continued`), so no cap is drawn there.
- **`inlineDecorate.ts`** refines shiki's tokens until none straddles a run boundary, then
  tags each with the run covering it.
- **`coreStyles.ts`** turns each attribute into one CSS rule. The ink and chip vocabulary
  it draws from is `svelte-rules.md`'s, not this file's.

The block classifiers — `codeBlocks.ts`, `tables.ts`, `thematicBreaks.ts`, `headings.ts` —
and the reference scanner `fileRefs.ts` run alongside, each answering "which lines are
this construct" and tagging the rows the library painted. Their DOM tagging lives in the
module rather than the component so it is unit-testable against a constructed fixture. A
markdown link's label belongs to the link: `buildFileRefLayer` takes the link layer's
`spans` and `fileRefs` and never scans their columns as prose.

## Line parity

**The output always has the same line count as the input.** Lines are rejoined with `\n`,
and no pass drops or adds one. The annotation and feedback line numbers depend on it: a
pass that dropped or added a line would silently move every comment anchor below it.

**Recognition is a separate question from parity.** The line-leading markers — `>`, list
bullets, task brackets — are read one line at a time, because they only ever start a line.
The link collapse is too, so a link whose label wraps stays literal. Inline grammar is
block-scoped: `inlineSpans.ts` lexes a multi-line paragraph as one text, so a bold, italic
or code span the 90-column reflow broke still pairs, and every line it touches gets a run
clipped to that line. Headings, tables and every other block keep the one-line lex.

**A hard wrap and a soft wrap are different problems.** A hard wrap is a newline in the
source, so the span spans rows and pairing it is the lex's job. A soft wrap is one row the
browser fragments — a long table cell wrapping inside its column — and needs nothing from
the lex; what it can need is CSS that paints per fragment.

## Display coordinates

**Every layer indexes the display text** — the space the reader actually sees — and line
numbers are 1-based, matching the view's per-line `data-line`. Because `links.ts` is the
only pass that rewrites, it is also the only pass that has to think about the
display/source divergence; everything downstream reads display columns and needs no
remapping of its own.

## The token partition

`rowTokens.ts` owns what "a row's tokens" means, and both halves of it are load-bearing:

- **`splitTokens` only ever refines.** Every boundary shiki drew survives a split, so
  every column a later pass looks for is still a token boundary.
- **`fuseTokens` is the one exception.** shiki's markdown grammar cuts a path at each
  delimiter it spells, so `inlineDecorate.ts` fuses a resolved reference's own tokens into
  one, never across a run boundary. No pass looks for a column inside a reference.
- **`tokenChildren` is how a row's tokens are reached** — the row's own children, or a
  table row's cells' children one level down. It exists so no pass has to know which kind
  of row it is looking at.

Every pass locates a token by walking that sequence and accumulating text length.
**No pass may introduce a nested wrapper**: it would break the partition and put an
attribute on an element spanning more than the thing it names.

## Idempotency is a hard requirement

`SourceView.svelte` drives these passes from `MutationObserver`s, so a pass that redoes
settled work loops the observer forever. The two observers have different rules and the
difference matters:

- **The repaint observer** watches `childList` over the whole subtree. Node creation and
  splitting are therefore conditional — an already-correct row is left completely
  untouched. **Attribute writes are free**, because attributes are not observed.
- **The selection observer** watches `attributeFilter: ["data-selected-line"]`. Here a
  write of an *unchanged* value still emits a MutationRecord, so `cardSelection.ts` must
  never write a value that is already there.

Library-owned rows are rewritten on every repaint, so a pass that tags them is also
replayed from the repaint pass, against a non-reactive mirror.

## marked is the grammar of record

The inline and block grammars come from `marked`, already a UI dependency. Reuse its lexer
rather than hand-rolling a scanner: it is what makes nested emphasis, emphasis inside link
labels, escaped markers, setext underlines spelled `---`, table delimiter rows, fenced
`---`, and a break interrupting a list all come out right. A hand-rolled equivalent would
be the fiddliest parser in the repo for a strictly worse answer.

**Where caret's own fence scan and marked disagree, the panel wins.** `codeBlocks.ts`
toggles on every line of three or more backticks, which CommonMark does not, so on a plan
quoting nested fences the two disagree about which rows are code. marked is right, but the
panel is what the reader sees — a rule drawn inside one would read as a bug. Classifiers
take the fenced ranges as a parameter for exactly this reason.

## Safety

`links.ts` owns the scheme gate and it is absolute: only an `http`/`https` target is ever
emitted as clickable or drawable, and no downstream module re-decides safety. A
path-shaped target collapses but records **no** clickable span — `openUrl` must never be
handed a filesystem path. Every other scheme (`javascript:`, `data:`, `mailto:`, the
protocol-relative `//host/…` form, a scheme-less host) stays literal source text, so the
reader can see what the link would actually do. The preview renderer passes every link and
image through the same gate, `isSafeUrl`.

Rendering an image makes the reviewer's browser fetch an arbitrary host when the row
scrolls into view. `referrerpolicy` and `loading` reduce what leaks; they do not close the
channel. Closing it wants an `img-src` CSP on the daemon's own response, which does not
exist today.

## The preview renderer

`renderPlanMarkdown` turns a version's stored text into a `RenderedPlan`: `html` plus one
`SourceSpan` per block.

- **Blocks.** A block is a top-level marked token that renders to something. Each is
  wrapped in a `div` carrying `data-source-start` / `data-source-end`: 1-based, inclusive,
  over the stored text comment anchors use. Blocks are flat siblings; `blocks[i]` is the
  i-th. A block ends at its last non-blank line.
- **Soft breaks** stay `\n` and render as a space.
- **Resolved references.** `renderPlanMarkdown(text, resolved)` takes the resolved
  references' display texts and masks the delimiters inside each standalone occurrence
  through marked's `emStrongMask` hook, so the path renders as its literal text and
  `previewRefs.ts` finds it verbatim. Everything else lexes as markdown.
- **Sanitizing.** Only raw-HTML tokens pass through js-xss, using `htmlWhiteList()`
  (shared with comment bodies) minus every tag that may keep a URL-bearing attribute
  (`href`, `src`, `srcset`, `poster`), plus `div` and `table`, whose unclosed forms would
  swallow later blocks. Those render as text, so the preview fetches and navigates nothing
  the source view would not. caret's own markup and attributes never pass through the
  sanitizer.
- **Links** that pass `isSafeUrl` open in a new tab with `rel="noopener noreferrer"`;
  anything else renders as its label.
- **Images** that pass `isSafeUrl` carry `IMAGE_ATTRIBUTES`, never `srcset`, `style` or
  `title`; anything else renders as its alt text.
- **`[/]`** renders as `data-task="slashed"`. `indeterminate` has no attribute form, so
  `PlanPreview.svelte` sets the property on each such input after every mount of new HTML.
- **Column.** The preview's text column is a maximum width with its inline padding, both
  in its own em, so while the plan is at least as wide, every line wraps at the same word
  at any zoom, text size or base font size. A plan narrower than the column rewraps the
  text to the plan. In a wider plan the root's end padding takes up the rest, so a row
  runs to the plan's right edge, as a source row does, for the hover, a click and a drag
  alike. What a click cites follows the current wrap; comments stay source-line spans, so
  a resize changes no feedback or approve payload. macOS's system font respaces its glyphs
  by point size, so a text-size preference, which moves the root font size alone, can
  still move a word near a line's end; page zoom does not. On a touch device the start
  padding is only 0.8em and the text keeps its widest wrap, so lines still wrap at the
  same word. On an iPhone Duo it is wider (`styles/duo.css`), because the "+" stands
  there.
- **Type scale.** The preview multiplies each `--text-*` step by `--preview-scale`, the
  Appearance setting's base font size (15px by default, `previewFontSizePref.ts`) over
  `--text-base`. `.diff-plan` declares it, so the overlays sized to the preview's rows,
  the "+", the drag bar and the slot gap, scale with them.
- **Styling** lives in `PlanPreview.svelte`'s scoped stylesheet: every rule is rooted at
  `.plan-preview` and painted from tokens and the theme's `--markdown-*` properties, with
  the source view's fallbacks except an unstyled heading (weight 600) and quote
  (`--ink-soft`, no subdue). A resolved reference outside code, unless its label hides the
  path, also takes inline code's type, a preview-only rule `coreStyles.test.ts` pins as
  one shared declaration block. The renderer's empty `span[data-source-line]` markers sit
  inside every text leaf and before a code block's `pre`, so no rule styles a bare `span`
  or selects text-level content by position (`:first-child`, `:empty`, `:only-child`). A
  task box is matched as `input[data-task]`, and the first-heading margin reset reaches
  through the first block wrapper (`.plan-preview > :first-child > :is(h1, …, h6)`).
  `data-task` stays distinct from the source view's `data-md-checkbox`: one marks an
  `input` in the light DOM, the other a `span` in the shadow root, so no rule is shared.
  Links, reference chips and inline code wear the source view's chips, and a link whose
  label holds code, a reference or an image gives way to it, so a label mixing code and
  prose shows the code chip alone; `coreStyles.test.ts` pins each copy to the
  `coreStyles.ts` rule it mirrors. A task box wears the source view's stamped pocket and
  its pressed-in marks, and an image the source view's pad, both pinned the same way. The
  box's side is the shadow root's `--checkbox-size`, which the preview repeats by value,
  as it does `--caret-code-bar`. A table wears the source view's raised pad, pinned the
  same way:
  - a pad of `--body` standing on the plan, with its gloss, side and cast shadow, and the
    header on a lit band along its top;
  - the body cells on `--table-floor`, in a scoop on the pad's face;
  - `--table-floor-rule` between rows and no rule between columns;
  - an uppercase `--table-head-ink` header that never wraps;
  - cells aligned on their first line.

  The scoop's shade under the header and its lit lip at the foot are gradients on the
  first and last rows' cells, because a blurred shadow per cell breaks at every cell
  boundary. The header row stays at the top of the plan's view while its rows pass under
  it. `position: sticky` would pin it inside the table, which scrolls sideways, so a
  scroll-driven animation on the table's view timeline slides it down as far as the view
  scrolls. It stops on the last row at the `--pin-travel` that `PlanPreview` measures.
  Pinned, the header takes the pad's fill. At rest it stays clear, so the pad's lit band
  shows.

  A code block's `pre` wears the source view's code card (`[data-code-card]`), pinned the
  same way:
  - the transparent border that draws the pad's rim;
  - the pad's `--pad-radius` corners;
  - the backgrounds that fill the pad and the scoop, with the pad's gloss and lit band;
  - the scoop's inset shade and lip, with the pad's side and cast shadow outside it;
  - the scrollbar: its height, transparent track and thumb.

  Change the card's `--caret-code-bar` and the preview's `12px` bar height together,
  because `coreStyles.test.ts` compares them by value. The preview repeats the height as a
  literal because the diff view declares `--caret-code-bar` in its shadow root, out of the
  `pre`'s reach.

  The `pre` is the block's scroll container, so that frame stays put while a wide block
  scrolls. Its 4.5rem inline-end padding holds the copy and wrap tray off the code.
- **Code blocks.** A code block renders `<pre><code>` with its escaped text and no class.
  A fence's info string resolves through `fenceGrammar` to a bundled grammar, carried as
  `RenderedPlan.codeLanguages` keyed by the code marker's line, and never as markup; an
  indented block gets no entry. `fenceGrammar` reads the info string's leading token with
  the same character class as the source view's fence scan, so ```` ```ts:app.ts ````
  reads `ts` (so `typescript`) in both views. `previewCode.ts` then highlights the mounted
  blocks, yielding a task before every block it highlights so each mounts plain first. It
  re-runs on a theme switch or a replace of the showing custom theme, and leaves a block
  plain when its grammar is unknown, missing, or refused.

### Source-line map

The preview reflows text, so a rendered position is not a source line. `planSourceMap.ts`
maps between the two for comments, the cursor and search.

- **Markers.** The renderer puts an empty `<span data-source-line="N">` before the first
  rendered character of every source line that produces inline text: at the start of each
  leaf (paragraph, heading, list item text, table cell), after every `\n` inside inline
  text — a trailing one included, so a link, codespan or inline tag that opens a line
  counts on that line — and after any other inline token whose raw spans lines. A code
  block gets one marker before its `<pre>`, at its first code line, carrying
  `data-source-code`; an empty code block gets none. A raw-HTML block that renders
  anything gets one at its first line; one the sanitizer empties, such as an HTML comment,
  gets no marker and no block. Markers are inline elements: never wrappers, never inside a
  `<pre>`. Plan text cannot forge one, since the sanitizer allows no attributes on `span`.
- **The map.** `createPlanSourceMap(root)` takes the element whose content is exactly the
  rendered HTML and walks it once per version, storing runs of text offset → line. After a
  `data-source-code` marker, each `\n` in the next element's text that more code follows
  starts the next line's run. Besides the runs, it indexes the root's text nodes at build,
  each with the offset its text ends at. No lookup reads layout. `DiffPlanView` builds it
  in an effect, after the preview's `{@html}` commits: a render-phase build, such as one
  the search count pulls, would walk the previous version's DOM.
- **Lookups.** `lineAt` gives the line of the character at a DOM point, the last
  character's at the end of the text, and null outside the root or for an empty preview.
  `linesOf` gives the lines of a range's first and last non-whitespace characters (its
  first and last characters when it covers only whitespace), so a triple-click selection
  that ends at the next block's start reports the previous block's line. `rangeOf` gives
  the rendered text a line produced, or null for a line that produced none: blank outside
  code, link definition, fence, table delimiter row, `hr`, out of range. `lineAtOffset` is
  `lineAt` for a caller that counted the root's text itself. `offsetOfLine` gives where a
  line's text starts, the origin a TextPoint column counts from, at the same first run
  `rangeOf` starts at. Offsets and DOM points resolve through the text-node index, the
  runs are binary-searched, and each line maps to its first run. `domPoint`,
  `clampedPoint` and `textPoint` are the TextPoint ↔ DOM conversions the cursor and search
  use: `domPoint` resolves a line's origin plus a column that may run past the line's
  text, `clampedPoint` clamps the column to the line's characters, and `textPoint` is its
  inverse.
- **Edges.**
  - A soft break's `\n` belongs to the line it ends.
  - The structural `\n` marked emits between tags belongs to the preceding run (before the
    first run, to the first). `lineAt` at a boundary ahead of one, such as `(tr, 0)`,
    reports the preceding line; `linesOf` skips whitespace and does not.
  - An image is atomic: a safe one renders no text, an unsafe one renders its alt with no
    marker inside. A codespan or image alt that straddles a break maps wholly to its first
    line, and the text after it starts on the right line.
  - An entity such as `&#10;` renders a `\n` but starts no line; markers come from source
    raws, not rendered text.
  - A raw-HTML block's text, a `<pre>` inside it included, maps to its first line.
  - Accepted: a line inside a leaf whose only content renders no text (a link's closing
    `](…)`, a lone inline `</b>` or `<br>`) still starts a run; with nothing after it in
    the block, the run holds only the structural whitespace, which `rangeOf` returns and
    `lineAt` reports as that line.
- **Highlighting.** Offsets resolve against the live text, so replacing a code block's
  markup, even its whole `<pre>`, with spans of the same text leaves the map valid,
  whether it was built before or after. The preview relies on this: `previewCode.ts` swaps
  a block's `code` children for token spans built through `textContent`, only when their
  text is identical, with the trailing `\n` kept. `previewRefs.ts` relies on the same
  property when it wraps a reference's text in place. The text-node index survives these
  swaps because a lookup checks that every indexed node it reads, a node the caller passes
  in included, is still under the root at its indexed length, and re-indexes once when one
  is not, so the map never hands back a detached node. This rests on a precondition: a
  mutation may replace, split, merge or wrap text nodes, keeping the root's text in order;
  it never edits an indexed node's `data` in place or reorders nodes.
- **Comment highlight.** The preview's comment highlight reads `rangeOf` and paints a CSS
  Custom Highlight, so it inserts nothing into the root. The painted ranges are live,
  though: a later swap of the text nodes they sit in, such as `previewCode.ts`'s
  `replaceChildren`, collapses them. So while a span is active the paint is rebuilt on
  each `previewLayoutRev` bump, of which a text mutation under the root is one.

## Surfaces

`SURFACE_BEHAVIORS` in `ui/src/lib/planView.ts` is the one place a source-view behavior
declares the surfaces it runs on: `source`, `preview`, or `compare`. `DiffPlanView` gates
each behavior through `runsOn`.

The gates exist because `SourceView` hands `DiffPlanView` an `api` and its `host`, and
nothing clears them when `SourceView` unmounts. An effect, shortcut, or surface outside
`SourceView`'s branch that reads them keeps acting on a detached shadow root unless it
gates through `runsOn`. So a row covers each effect, shortcut `enabled` guard, and
plan-header or lane surface in `DiffPlanView` outside that branch. Anything inside the
branch unmounts with it and needs no gate.

Adding `"preview"` to a row switches on the source implementation, which still reads the
stale `api` and `host`. A port gives the behavior a preview implementation first, then
adds `"preview"` to its row.

Everything placed or painted over the preview re-runs on `previewLayoutRev`: the code
chrome, the comment slots and highlight, the glass and its "+", and search. The signal is
one rAF-throttled bump from a `ResizeObserver` on the root and on each slot, a text
`MutationObserver` on the root, and the theme paint on `<html>`. Attributes under the root
stay unobserved, because the slot gaps write their heights there and the root's resize
reports each. A pane resize rewraps the text and reaches the overlays through the root's
`ResizeObserver`. Only the rewrap hold (§ Keeping the place through a rewrap) observes the
root itself, because it must park in the resize's own frame. A new preview overlay reads
the signal rather than observing the root. The slot sync, the one effect that moves text,
is declared ahead of every overlay that measures it; a reader declared before it measures
a frame late, so declare a new overlay after it.

`codeChrome` is the first ported behavior. `codeChrome.ts` gives it a light-DOM geometry
over the preview's `pre`s, keyed by the opening fence line (the code marker's line minus
one), and it shares the wrap set, keyed by that line, with the source view. Its copy
button copies the preview block's own text, what the reader sees (a fence nested in a list
is de-indented there), because marked and the source view's stateless fence scan can
disagree on a block's extent. A preview block gets chrome only where the source view has a
block at the same opening line, so a block with no source-view counterpart gets no chrome:
an indented or empty block, or a fence the source view's stateless scan does not see.

`headingTracking` reads the preview's reading line through `previewTopLine`. A picker jump
animates the heading's block to the jump offset with `scrollRowIntoView`, the source
view's tween. The first preview mount restores `?heading=` with an instant, held landing
through `keepPlace`. Both surfaces share `toc.ts`'s slugs and `state/headingLink.ts`.

`fileReferences` gates the lane and folder card a reference opens; the hint badges are a
separate, source-only row, `referenceHints`. `previewRefs.ts` wraps each resolved
reference's text in a `span[data-file-ref]`, finding it within its source line's rendered
range by its display text and occurrence. It changes no text, so the source map holds, and
it never fetches: the preview reuses the view's resolved map and `openFileRef`. The badges
stay source-only, under `referenceHints`.

`commentThreads` is ported through `ui/src/lib/previewComments.ts`; the slots and the
highlight run only where the `commentThreads` row runs.

- **Placement.** Threads, the open composer and draft markers render in overlay slots, one
  per line they end on, positioned beside the preview root rather than inside it. A slot
  sits under the last visual row its comments hold, the row their glass ends on, so a
  composer opens right under the rows a click, drag, `c` or `V` held, and the thread it
  sends stays there. `heldRows` gives those rows: the ones their text is laid out on, less
  an end row that also holds another line's text. A click cites every line on its row, and
  the last of them usually runs on into the next row, which holds the line after it too,
  so the comment holds the clicked row alone. When every row is shared that way, it holds
  them all. `lineAfter` finds where the next row starts within that block, past the rest
  of a table row; on a block's last row the slot follows that block, and for lines that
  render no text the block `commentSlotIndex` gives, which takes a gap line to the block
  before it and a line above every block to the first, where `blockIndexForLine` sends a
  gap line forward. Anchors stay source line ranges; nothing is re-anchored to rendered
  positions. A slot spans the root, padded in to its block's sides, so the space beside a
  comment is the comment's, as an annotation row is in the source view, and no row's. An
  unmeasured slot hides with `opacity: 0` and `pointer-events: none`, never
  `visibility: hidden`, so a composer mounting there can take focus.
- **Gaps.** `createSlotGaps` holds each slot's height open with an empty
  `span[data-preview-gap]` in the text, a block row of its own (a table row in a table),
  and the slot sits at its top. A gap opens before the next row's first character,
  splitting its text node there, moved out of each element that character opens, so a list
  item's gap opens between the items, never under the next one's bullet, and before the
  source-line markers leading it, so a code block's marker stays directly before its `pre`
  for `previewCodeBlocks`, the code chrome and the pad's `[data-source-code] + pre` rules.
  A gap in a table opens before the next table row, never between its cells. A block's
  last row's gap opens after all of its content. Gaps hold no text and splitting keeps the
  text in order, so the source map, search and the visual lines read past them, and the
  root is otherwise the rendered HTML the map and `planPlace` index. The gaps live as long
  as the preview root and `set` writes only what moved, so a re-sync over settled layout
  writes nothing and never closes a gap for a frame. The overlay state (slot boxes, the
  pointer and focus spans) resets on a version switch or a flip, as the code chrome's
  boxes do. A slot item's removal re-reads the two spans: a removed item fires no
  pointerleave, nor in WebKit a focusout, so a discarded composer's lines would otherwise
  stay highlighted.
- **Highlight precedence.** The pointer's comment, else the focused comment in a slot,
  else the open composer, else the focused stop's comment, is highlighted as
  `caret-comment-span` over the `rangeOf` ranges of its lines.
- **Accepted trade-off.** A block's bottom includes its slots' gaps, so `previewTopLine`
  can report a block whose text has scrolled past the reading zone while a slot is still
  in view, and a flip to source lands on that block's start.
- **Reveals.** A scroll flight holds scroll anchoring off while it runs: a slot above the
  anchor growing, as a card's does when a reveal expands it, would otherwise move the view
  in one step, which the flight reads as the reader taking over.

`keyboardCursor` is ported too. The preview cursor is `cursorLine` plus `cursorPoint`, a
column into the text that line renders, so a resize, theme switch or inserted card reflows
the text without moving the cursor off it; a `cursorPoint` on any other line than
`cursorLine` reads as the start of that line, or of the next one that renders text.
`ui/src/lib/previewLines.ts` measures visual lines per block from text-node rects, reading
only the blocks a step crosses, never the whole document. Its glass and bar (§ The glass
over the plan's lines) are overlay siblings of `.plan-preview`, so the source map's text
order is untouched. The cursor can also rest on a comment stop, a thread or a Resume
marker, held as `focusedStop`; `enterStop` puts it there and `placeOnStop` also scrolls to
it. Preview stops sit where their card's gap opens in the text, often mid-paragraph:
`slotRanks` in `previewComments.ts` orders the gaps top to bottom with the text, and a
`j`/`k` step that would pass a gap stops on that gap's first comment instead.

`search` is ported through `ui/src/lib/previewSearch.ts`, which matches the text as
rendered, segmented once per map, on the first query, by `createPreviewSearch`. A block,
raw-HTML ones such as `dd`, `summary` and `section` included, bounds a match. Prose
whitespace collapses as CSS does, so a phrase wrapped across source lines matches; code is
literal, line by line. A preview match is a plain `SearchMatch` whose `line` is the source
line it starts on and whose columns are TextPoint columns from that line's `offsetOfLine`,
so it may run past the line's own text. The keyboard takes its match space and its landing
as deps; a preview landing opens every collapsed `<details>` around the match, as
find-in-page does, and places the cursor at the match's TextPoint. The highlights are
`caret-preview-search` and `caret-preview-search-current`, apart from SourceView's
`caret-search*` so a flip's unmount clear and mount paint never race over one registry
key. Matches hold a line and columns, not `Range`s, since the code highlighter's text-node
swap collapses ranges; the paint rebuilds them on each `previewLayoutRev` bump. A flip
swaps the match space under the live index, so an effect re-seats it at the cursor with
`retrackToNearest`.

`keyboardComments` (`c`, `V`) is ported as well; Esc runs wherever `search` or
`keyboardComments` does. The preview anchor is `visualAnchor` plus `visualAnchorPoint`,
read as the cursor's point is. `visualLineRange` gives the text from the anchor's visual
line through the cursor's, or the cursor's line alone for `c`, and `commentOnPreview`
(`linesOf`, then `openRange`) opens the composer on it, so a keyboard comment anchors
where a click or drag over the same visual lines does. Visual mode holds its rows as a
drag does, under one pane from the anchor's row through the cursor's, with the "+" on the
cursor's row; that "+" comments on the selection as `c` does. An open composer's rows take
the pane instead. A flip ends visual mode, because the two surfaces select different
units: whole source lines against visual lines.

`textComments` opens the composer from the preview on rows, the preview's visual lines: a
click or drag cites every source line with text on the rows it covers, as `c` and `V` do.
A row spans the root, so `rowAt` reads the one under the pointer from its height alone:
the line holding it in the first block whose bottom passes it, else the nearest, with a
block that renders no text giving way to the next block with text, else the previous. A
plain press selects rows, never text, as a source row's press selects lines: it holds
native selection off while it runs and drops one standing in the root, and the root shows
the pointer cursor, as a source row does. `PlanPreview` reports a release on the press's
row as a click on it, both ends that row, and one on another row as a drag from the
press's row through the release's; the drag reports its press row once the pointer leaves
it. Shift selects text instead and comments on nothing, in both views, and while it is
held both show the text cursor. Links and form controls keep their own clicks, a wide
table's or code block's scrollbar its scroll, and a file reference its click, though a
drag may start on one. A drag no longer autoscrolls past the plan's edge, as the source
view's body drag never has. A release over a slot or the code chrome cites the nearest row
of the block under it, the code chrome's nearest code row. A `pointercancel`, a window
blur, a new press or an unmount ends the gesture unreported. A Shift press drops a
selection anchored outside the root, so the native drag starts at the press rather than
extending a closed composer's caret. `visualLineRange` gives the rows' text, in either
order, `linesOf` its lines, and `openRange`, the source view's opener, opens the composer
there, so the feedback matches a source-view comment's; the open composer's highlight
marks those lines' text, which can run past the rows. A pinned table header is chrome, as
the source view's pinned file header is: `rowAt` reads no row on it, and the visual lines
read its text where the row sits in its table, so they keep their order and place however
far the view scrolls.

The row under the pointer is read rAF-throttled, re-read under a still pointer on a scroll
and on each `previewLayoutRev` bump, and cleared when the pointer leaves the plan. A "+"
in the root's left padding opens the composer on what a click on that row cites, and
during a drag it rides on the pointer's row. A touch device shows no "+". A drag holds the
rows from its press through the pointer's, with the margins and slots between them. Once
the composer opens, the rows its lines hold stay held while it drafts, as the source
view's `selectedRange` holds its lines, and the text highlight a focused comment gets
gives way to the glass. `lineComments` stays source-only: its drag readout, gutter drag
and drag hint chip belong to the source view's gutter, and the preview's drag and "+" are
`textComments`' own.

The preview renders a version once. `memoLast` keys on the text and the set of resolved
paths the render holds literal, so a toggle flip or a same-version poll tick reuses it.
That set counts only shown paths that spell `_` or `~` and changes by value, so a resolve
renders again only when it adds such a path. The 2s poll re-delivers the same version
every tick; without the memo each tick would re-lex and re-sanitize the whole plan.

`outlinePeek` copies the live render rather than rendering again. `peekSnippet.ts` takes a
section's lines from `sectionLines` (`tocSections.ts`) and copies what the surface already
drew, so the peek matches the plan in every theme. A heading with no text of its own takes
its subsections, up to the next heading of its level or higher. The copy holds only
because neither surface virtualizes: the source view is the library's `File`, never
`VirtualizedFile`, and the preview mounts every block.

- If the source view ever draws only some rows, `sourceSnippet` returns null unless the
  section's rows run unbroken through its last line. The peek then shows nothing, never a
  section cut short.
- `test/e2e/outline-peek.e2e.ts` pins that the source view draws every row of the plan, so
  a library bump that starts virtualizing fails there first.
- **Source.** The copy takes `[data-gutter]` and `[data-content]` children index for
  index, from the heading's row through the section's last line of text, so a code or
  table card (`[data-code-card]`, `[data-table-card]`) is copied whole. It leaves out
  comment rows (`[data-line-annotation]`), whose comment cards are slotted from the light
  DOM, and strips the rows' transient state: `data-hovered`, `data-selected-line` and
  `data-caret-cursor`. When you add a row-state attribute, add it to that list
  (`ROW_STATE`). Each card and each column is re-spanned over the grid rows it keeps, so
  the gutter stays level with its rows. The copy stands in a shadow root that adopts the
  live root's sheets and clones its theme `<style>`.
- **Preview.** The copy takes the blocks whose source span meets the section, inside a
  shallow copy of the root, so the root's scoped rules reach them. It closes the comment
  slots' gaps (`[data-preview-gap]`), carries `--preview-scale` from the live root, and
  sets `indeterminate` on each `[/]` task box, which no clone carries.
- **Both.** A clone keeps no event listener, so each copied `<img>` gets the live views'
  handler that hides an image when it fails to load, and a source copy's `<img>` the one
  that marks it loaded, which is what gives a source-view image room in its row. Neither
  copy shows the search's marks. Those are CSS Custom Highlight ranges on the live nodes,
  and a clone doesn't carry them.

`DiffPlanView` keeps one copy per heading in a `peekSnippet` function. It makes a new
function whenever any of these change: the surface, the version, the theme, the
soft-wrapped code blocks (`reflowedBlocks`), `previewLayoutRev`, or Preview's code
highlight (`PlanPreview`'s `onHighlight`). An open peek copies again from each new
function, so it follows a flip and the highlight landing after the text. If the view has
not drawn the section within three frames, the peek closes. A theme change closes it,
because the view takes longer than that to draw the section in the new theme. A section
the surface has not drawn yet is not kept, so the next ask copies it afresh. `OutlinePeek`
lets go of its copy once it has faded out, so the page holds each surface once, and no
locator matches a closed peek.

The copy reads `host` from `DiffPlanView` rather than from inside `SourceView`'s branch,
so its `SURFACE_BEHAVIORS` row is what keeps it off `host` in compare. There `host` still
names the source view that compare unmounted.

### The working detail's fold

`detailFold` hides the lines after a plan's mark on both surfaces, behind one control
(`DetailFoldControl.svelte`). `ui/src/lib/detailFold.ts` finds the mark with marked's
lexer, in the stored, reflowed plan. A mark does not count where the source view's fence
scan (`codeBlockRanges`) draws code, because a closed fold would hide that whole code
card, the mark included. `docs/how-to/review-tool.md` § Mark the working detail states the
same rule for people who write plans, so change both together.

- **Folded lines are hidden, never left out of the render.** `foldStart.ts` tags the first
  folded block, and the first folded row in both of the source view's columns, with
  `data-fold-start`. CSS hides that element and every sibling after it. The source map,
  search, and the outline peek still read the whole plan, and opening the fold does not
  render it again.
- **Code that copies rows or blocks removes `data-fold-start` from the copy,** as
  `peekSnippet.ts` does. Otherwise the copy is hidden too.
- **Hidden text has no geometry.** Code that measures blocks or rows stops at the fold:
  `shownCount` (`foldStart.ts`) for a walk over elements, and `lastShownLine`
  (`DiffPlanView.svelte`) for one over lines, which the two cursor modules receive as
  `lastLine`. An unbounded walk reads the zero-height boxes as standing at the top of the
  viewport. A walk over text rects may pass the fold, because hidden text has none.
- **Go to a line through `jumpTo`, or call `unfoldNow` first.** Both are in
  `DiffPlanView.svelte`. On a Duo, put the line cursor on the line first, because `jumpTo`
  goes to the cursor there. `unfoldNow` opens the fold when the line is inside it, and
  flushes, so an event handler measures the line where it now stands. An effect, or code
  that measures after `tick()`, calls `unfold`, which opens it without the flush. An
  effect that can act more than once calls it inside `untrack`: `unfold` reads the fold,
  so the effect would otherwise run again when the plan changes.
- **The control stands with the mark's last line.** In the preview it takes an overlay
  slot of its own at `markLine + 0.5`, after any comment on that line. In the source view
  it is the last item in that line's annotation row.

### Keeping the place across a flip

A flip between source and preview keeps the reader's place, block by block. Both surfaces
read and park at the source view's reading zone and parking offset, so the block one flip
parks is the block the next flip reads back. `ui/src/lib/planPlace.ts` holds the logic;
`setPlanView` captures the place before it swaps the surface.

- **Source to preview.** The source view's top visible line goes through
  `blockIndexForLine` over `RenderedPlan.blocks`. It is a binary search over the block
  spans and measures nothing; the result indexes the preview's children.
- **Preview to source.** `previewTopLine` binary-searches the preview's children for the
  first block whose bottom passes the reading zone, then returns that block's first source
  line. A linear scan would read layout from every block above the fold, which a long plan
  makes slow. `onSourceReady` parks the source row for that line once the new `SourceView`
  mounts.
- **The landing is instant.** A flip swaps the view rather than travelling, so a smooth
  scroll would slide through unrelated text.
- **`holdPlace` re-parks** the target on every resize of the new surface's content, as
  images load and rows highlight. It releases on the reader's first wheel, touch, pointer
  press or key press, when the target or its surface is gone, on the next flip, and on a
  version change or unmount. It ignores `scroll` events, since native scroll anchoring
  moves `scrollTop` too. Each park writes an absolute `scrollTop`, never a delta, so it
  composes with native `overflow-anchor` where a browser has it and still holds in Safari
  26 and earlier, which has none.
- **A carried place beats the URL.** A resolved `?heading=` lands on the first mount of
  either surface. After that the URL holds the live mirror, so a place carried by a flip
  wins over it.
- **The keyboard cursor rides along** through `cursorLine`, with no flip code of its own;
  the next motion scrolls to it. Place-keeping does not follow the cursor.

Place-keeping is not a `SURFACE_BEHAVIORS` row. It runs at the flip itself, not on a
surface.

### Keeping the place through a rewrap

A change in the preview root's width keeps the reader's visual line at the reading zone.
`holdThroughRewrap` in `ui/src/lib/planPlace.ts` keeps a `TextPoint` plus its visual
line's offset below the scroller's top. A reader's scroll drops it, and it is re-taken
once scrolling has settled for 100ms; a resize before then parks nothing, and native
scroll anchoring holds it. It is not a `SURFACE_BEHAVIORS` row because it reads only the
preview's own root.

- **It re-parks in the ResizeObserver callback** when the preview root's width changes, so
  the re-park paints in the rewrap's own frame. Later resizes re-park too while the hold
  lasts. Each park writes an absolute `scrollTop`, so Safari, which has no
  `overflow-anchor`, holds as well.
- **The reader's scroll ends it.** A scroll within `SCROLL_TAKEOVER_SLOP` of the parked
  top is the park's own and is ignored. Any other scroll drops the place until it settles.
- **Its lifecycle differs from `holdPlace`'s** because a drawer drag starts with a pointer
  press, which would release `holdPlace`. It also keeps a line rather than a block: a
  rewrap inside a long paragraph moves the line being read within its block.

### The glass over the plan's lines

The `glass` behavior marks the plan's lines in both views, and nothing else does: a
stylesheet never tints a row for the mouse, the cursor or a selection.
[`design/patterns.md` § Plan surface](../../design/patterns.md#plan-surface) says what it
looks like.

- **Each view says where its marked lines lie, as `Marks`** (`ui/src/lib/glass.ts`): the
  held lines, the mouse's line and the keyboard's. The preview measures its text. The
  source view measures the rows that carry `data-selected-line`, `data-hovered` and
  `data-caret-cursor` (`ui/src/lib/diffview/sourceMarks.ts`), so keep those attributes
  even though they change no row's colour.
- **One set of rules turns `Marks` into panes.** `panesOver` picks them and `glassEdges`
  gives their sides. `PlanGlass.svelte` draws them, and the bar on the keyboard's line, in
  the light DOM over either view. `Glass.svelte` is the pane itself, which
  `ReadingLine.svelte` draws too.
- **The last input leads.** `keysLead` turns on when a key moves the cursor and off when
  the mouse moves. `SourceView` puts it on its host as `data-keys-lead`, which hides the
  library's "+", except beside a selected line.
- **The source view's "+" and comments show through holes in the pane.** They are in the
  library's own layers, under the glass, so the pane's fill leaves out the "+" and each
  saved comment, thread, unsent draft and edited card (`--cuts`, from `clipAround`). On a
  Duo, `ReadingLine` places the holes again each time it draws the pane. In the preview
  the comments lie over the pane, and on a Duo under the current line's "+".
- **In `PlanGlass`, a pane glides only for a move of the mouse or a key,** and only
  between lines at most two apart, once it has rested for `--dur-state`. Everything else
  lands it at once: a quick sweep or a held key, the pointer entering the plan, a scroll,
  a press, a release, a layout change and a longer jump. The pane on an iPhone Duo has its
  own glides (next section). In the preview `withinLines` counts visual lines, not pixels,
  so a heading's margins never turn its neighbour into a jump.
- **The source view's open composer lies over the plan, not in its rows,** because a code
  card would clip it and the sticky line numbers would cover it. A blank as tall holds its
  room in the rows.
- **The diff between two versions has no glass,** and no mark on the line under the mouse.

### The current line on an iPhone Duo

`ReadingLine.svelte` draws the line cursor for a finger, over either surface, and stands
in for the click, drag, hover and place-keeping rules above. `DiffPlanView` mounts it only
on a Duo and turns each of those off there. Every other device runs them unchanged.

`createCurrentLine` (`ui/src/lib/currentLine.ts`) holds what it does: the settling, the
glides, and what each of `watchPlanTouch`'s gestures means. It takes the component's
props, which it reads live, two calls that draw, and its clock, so `currentLine.test.ts`
tests its timing with no wait. The component keeps the markup and the effects.

- **It knows a surface only as `PlanLines`** (`ui/src/lib/planLines.ts`): the line at a
  height, the line of a `TextPoint`, and the count between two. `previewPlanLines` answers
  from the visual lines and `sourcePlanLines` from the rows, which are whole source lines.
  Each measures a line at most once per layout: the rows all at once, a preview block's
  lines when one of them is first asked for, which can be while the plan scrolls.
- **It stops above a closed fold.** Both leave out the lines the fold hides, so a move
  made right after the fold opens needs them measured again first. `unfoldNow` does that
  through `ReadingLine`'s `measure`. After `unfold`, the new layout brings the line to the
  cursor.
- **The line cursor hears only of a line at rest.** While the plan moves, `ReadingLine`
  writes to its own elements, because a store write per frame would re-run everything that
  reads the cursor. Only the count in the selection's bar is state then.
- **While lines are selected, the script places only the glass's far end during a swipe.**
  The browser moves the end at the current line, because a script would trail the finger.
  The glass stands beside the band, not in it, so that the band's easing never carries the
  far end off its line.
- **Nothing writes `scrollTop` during a swipe.** It would fight the finger. The line
  settles on `scrollend`, by moving the band and not the plan. Safari also fires
  `scrollend` after every scripted write, so a glide ignores it.
- **Only a finger, or a scroll that something else made, picks a new line.**
  `currentLine.ts` remembers where it last scrolled the plan to and ignores the event for
  it, so a card or a picture that changes the height above just then doesn't move the
  line.
- **A swipe's last creep is cut short.** Safari's coast moves a few pixels in its last
  second and swallows every tap until it ends. Writing `scrollTop` doesn't stop it, so
  `currentLine.ts` takes the plan's `overflow` away for two frames, then settles the line.
- **A jump stops a coast before it moves the plan.** Safari's coast writes over any
  scroll, so `currentLine.ts` ends it the same way first. A scroll to a comment doesn't
  move the line cursor, so it goes through `scrollStill`. An outline or search pick calls
  `jump`, because it can be of the line the cursor is still on.
- **The cursor's `follow`, `place` and `jump` scroll nothing on a Duo.** A key, a search
  or an outline pick moves the cursor, and `currentLine.ts` brings that line to the band.
- **Its band sits in a zero-height sticky rail,** and a scroll-driven animation lowers it
  from the first line to the reading position, in step with the browser's own scroll.
