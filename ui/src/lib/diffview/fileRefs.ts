// Pure detection for the source view's filename-reference layer (EXC-687).
// Takes the plan's display source text and returns a per-line map of path-shaped
// spans — the candidates the daemon then confirms against the real filesystem.
//
// Two scopes are scanned, both places a plan GUESSES at a reference: inline-code
// spans (`…`), where backticks are the author saying "this is a path", and the
// PROSE around them — a bare `src/x.py`, or the citation a plan writes beside the
// symbol it names, `Emailer.attempt_send` (spam/email.py:127-141). Prose is
// safe to scan because the resolve is the gate: a run that names nothing in the
// review's cwd draws nothing, and its markdown renders as written. prosePathCandidates
// enumerates what prose excludes; a markdown link's label is the link's, never
// prose.
//
// A markdown link's target is not a scope here at all. It is a reference that is
// KNOWN rather than guessed, so links.ts emits its span and the decoration pass
// cuts the row at its columns wherever it sits (inlineDecorate.ts).
//
// Within a scope a token qualifies on a bare plausibility floor — its last
// segment holds a letter — optionally trailed by a line reference (`:line`,
// `:line:col`, or a `:start-end` range, each also spellable with `#`/`L` as in
// `#L154-L162`). What a candidate actually IS, file or directory or nothing, is
// resolved server-side against the review's cwd (EXC-916); a candidate that
// resolves to neither gets no icon and no affordance. Only a single-token code span is
// scanned, which is what keeps `bun test` from drawing a folder glyph over a
// whole command on the strength of the word `test` (EXC-1065); in prose,
// worthAsking is what refuses `test`.
//
// mergeFileRefSpans unions the scan with the link layer's emission into the one
// candidate set the view resolves and tags.

import type { FileRefKind } from "@core/lib/types";

/** A candidate filename reference on a single display line. Columns are 0-based,
 * half-open [startCol, endCol) into the display line's text; endCol includes the
 * whole trailing line reference — the range's end line included — so a click
 * anywhere on the reference resolves. */
export interface FileRefSpan {
  startCol: number;
  endCol: number;
  /** The referenced path, without the trailing `:line`. */
  path: string;
  /** 1-based line number from a `path:line` reference, if present. For a range
   * this is its start. */
  line?: number;
  /** 1-based inclusive end of a cited range (`path:154-162`), if the reference
   * carried one. Always ≥ `line`; absent for a single-line reference. */
  endLine?: number;
  /** The link target this reference was emitted from, when the display text does
   * not already show it (a prose-labelled markdown link). Hover reveals it in the
   * link tooltip; an inline-code reference leaves it unset. */
  target?: string;
  /** What the daemon resolved this path to on disk (EXC-916). Absent on a raw
   * candidate — detection is pure and never guesses — and set by the view once
   * the resolve lands, because it decides both which glyph the token draws and
   * which surface a click opens: an excerpt preview for a file, the folder tree
   * for a directory (EXC-918). */
  kind?: FileRefKind;
}

/** Per-line spans, keyed by 1-based display line number. Lines with no
 * references are absent from the map. Each line's spans are ordered by
 * `startCol`: consumers read them left to right, and `mergeFileRefSpans` takes
 * the first overlapping span as the leftmost one. The merge re-sorts what it is
 * handed, so a new producer cannot break that. */
export type FileRefSpanMap = Map<number, FileRefSpan[]>;

// A ``` (or longer) fence toggles fenced-code mode. The same stateless detection
// buildLinkLayer uses, so both layers agree on what counts as code.
const FENCE = /^\s*(`{3,}|~{3,})/;

// An inline-code span: one or more backticks, then the shortest run closing with
// the same count (group 2 is the interior).
const INLINE_CODE = /(`+)(.*?)\1/g;

// The two shapes that still wear a link target in DISPLAY text, where a safe link
// has already collapsed to its label: a whole image, whose target links.ts refuses
// to cite because a click would open a text preview over bytes (EXC-870), and the
// `](…)` of a link that did not collapse (unsafe scheme, scheme-less host).
const TARGET_SHAPE = /!\[[^\]]*\]\([^)]*\)|\]\([^)]*\)/g;

// A bare URL run — masked so a path-looking tail like ".../app.ts" inside a
// code-spanned URL is never mistaken for a file reference.
const URL_RE = /\bhttps?:\/\/\S+/gi;

/** The characters a path run is made of, as a regex character-class body
 * (`[${PATH_CHARS}]`). Every pattern that must agree on where a path ends builds
 * from this one definition. */
export const PATH_CHARS = "A-Za-z0-9._/~-";

// A maximal run of path characters, optionally trailed by a line reference:
// `:154`, `#L154`, `:154:9` (line + column), or a range `:154-162` /
// `:154,162` / `:#L154–L162`. The class admits leading `.`/`/` so a `../x.ts` or
// `/abs/x.ts` reference is captured whole (and then refused server-side) rather
// than mis-parsed from its tail. Matching the whole run — the range's end line
// included — is what puts the entire reference inside the click target.
const CANDIDATE_RE = new RegExp(`[${PATH_CHARS}]+(?:(?::L?|:?#L)\\d+(?:[-–,]L?\\d+|:\\d+)?)?`, "g");

// Splits a candidate's trailing line reference off the path: group 2 is the
// start line, group 3 the range's end when it carries one. A `:\d+` tail is a
// column and is dropped — that alternative sits after the range one, which is
// what keeps `path:154:162` unambiguous.
//
// The separator is `:`, `#L`, or the `:#L` the two collide into, and never a
// bare `#` before the digits: `#` alone introduces a URL fragment, so
// `doc/guide.md#3` is a link to a numbered anchor rather than a citation of
// line 3.
const LINE_SUFFIX = /^(.+?)(?::L?|:?#L)(\d+)(?:[-–,]L?(\d+)|:\d+)?$/;

/** Classifies a raw candidate run into a path + optional cited line or range, or
 * null when it is not plausibly a path at all. A reversed range is normalized
 * here rather than downstream, so every consumer gets `line <= endLine` by
 * construction.
 *
 * The one definition of "path-shaped" in the codebase — the scan below applies it
 * inside inline code and in prose, the link layer applies it to a
 * `[label](target)` target (EXC-954) — so keep it single. The floor is
 * deliberately low (one letter in the last segment, trailing slashes ignored)
 * because the filesystem is what knows whether a token is a file, a directory, or
 * nothing (EXC-916); what it buys is silence on `3.14`, `42`, `1.2.3`.
 *
 * A caller needing a stricter gate narrows on top, and adds its own URL exclusion
 * first: this judges a run by its last segment, and a URL's tail can read as a
 * path. */
export function classify(raw: string): { path: string; line?: number; endLine?: number } | null {
  let path = raw;
  let line: number | undefined;
  let endLine: number | undefined;
  const suffix = LINE_SUFFIX.exec(raw);
  if (suffix) {
    path = suffix[1] as string;
    line = Number(suffix[2]);
    if (suffix[3] !== undefined) {
      endLine = Number(suffix[3]);
      if (endLine < line) [line, endLine] = [endLine, line];
    }
  }
  // Trailing slashes are stripped before reading the last segment — `src/daemon/`
  // names the same thing as `src/daemon`. The path itself keeps the slash: the
  // daemon keys its response by the requested string.
  const base = path.replace(/\/+$/, "").split("/").pop() ?? "";
  if (!/[A-Za-z]/.test(base)) return null;
  return { path, line, endLine };
}

/** A half-open `[start, end)` region of a line that some other layer owns. */
interface Range {
  start: number;
  end: number;
}

/** Whether `[start, end)` touches any of `ranges`. */
function overlaps(ranges: readonly Range[], start: number, end: number): boolean {
  return ranges.some((r) => start < r.end && end > r.start);
}

/** One path-shaped run found in a piece of text: where it sits (0-based,
 * half-open, into the text it was found in) and what `classify` made of it. */
export interface PathCandidate {
  start: number;
  end: number;
  path: string;
  line?: number;
  endLine?: number;
}

/** The path-shaped runs in `text`, URLs masked out and `classify` applied.
 *
 * The tokenizer half of `classify`'s "one definition of path-shaped", shared with
 * the feedback editors' chip scan (`$lib/editorRefs.ts`), which applies it to
 * prose with code spans and fences masked out. Offsets are relative to `text`; a
 * caller scanning a fragment adds its own base. */
export function pathCandidates(text: string): PathCandidate[] {
  const urlRanges = [...text.matchAll(URL_RE)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
  }));
  const found: PathCandidate[] = [];
  for (const m of text.matchAll(CANDIDATE_RE)) {
    const raw = m[0];
    const start = m.index;
    const end = start + raw.length;
    if (overlaps(urlRanges, start, end)) continue;
    const ref = classify(raw);
    if (ref === null) continue;
    found.push({ start, end, path: ref.path, line: ref.line, endLine: ref.endLine });
  }
  return found;
}

/** Sentence punctuation a prose run absorbs but does not own.
 *
 * `CANDIDATE_RE` admits `.`, and the editors' skill token admits `:`. A bracket
 * bounds a run wherever one exists, such as the closing backtick of a codespan.
 * Free prose has no such bound, and `fix src/a.ts.` would ask the daemon about
 * `src/a.ts.`, which resolves to nothing: a real path at the end of a sentence,
 * the most ordinary place to write one, would read as one caret cannot find. */
const TRAILING_STOP = /[.:]+$/;

/** `[from, to)` narrowed past any sentence punctuation it swallowed, with the
 * run's remaining text. Both halves move together, so the stop ends up outside
 * the span as well as outside the path. */
export function withoutTrailingStop(
  text: string,
  from: number,
  to: number,
): { run: string; to: number } {
  const run = text.slice(from, to).replace(TRAILING_STOP, "");
  return { run, to: from + run.length };
}

/** The runs in prose `text` worth asking the daemon about. Shared with the
 * feedback editors' chip scan (`$lib/editorRefs.ts`), so a path in a comment and a
 * path in the plan are found the same way.
 *
 * This is the one place prose's exclusions are enumerated:
 * - code spans, and in the plan the link layer's columns and `TARGET_SHAPE` —
 *   masked out by the caller (`scanLine`, `scanRefTokens`) before this runs;
 * - URLs — masked inside `pathCandidates`;
 * - a run touching a backslash — here: `my\_file.py` renders as one word, and
 *   `_file.py` is only the part of it after the escape;
 * - a trailing sentence stop — here, via `withoutTrailingStop`;
 * - a run with no `/` or `.` — here, via `worthAsking`. */
export function prosePathCandidates(text: string): PathCandidate[] {
  return pathCandidates(text).flatMap((c) => {
    if (text[c.start - 1] === "\\" || text[c.end] === "\\") return [];
    const { run, to } = withoutTrailingStop(text, c.start, c.end);
    const ref = classify(run);
    return ref !== null && worthAsking(ref.path) ? [{ ...ref, start: c.start, end: to }] : [];
  });
}

/** Whether a bare-prose run is discriminating enough to spend a request on.
 *
 * `classify`'s floor is one letter in the last segment, so without a separator
 * every word is a candidate and `test` wears a chip the moment a `test/` exists
 * beside it. Both prose scanners apply this — the plan's, below, and the feedback
 * editors' chip scan (`$lib/editorRefs.ts`).
 *
 * It is a floor, not a filter: an English abbreviation carries a separator too,
 * so `(e.g.)`, `(and/or)` and `(N/A)` all become candidates. They cost one
 * resolve each and are inert when it comes back empty — the filesystem is the
 * real gate (EXC-916).
 *
 * ponytail: an extensionless file at the repo root — `Makefile`, `LICENSE` —
 * is therefore only recognized inside backticks, where the author's own
 * "this is a path" signal stands in for the separator. Dropping the clause would
 * ask about every word in the plan. */
function worthAsking(path: string): boolean {
  return path.includes("/") || path.includes(".");
}

/** Orders one line's spans left to right, in place. `mergeFileRefSpans` picks its
 * anchor with `find`, so "leftmost" is a property of the array rather than of the
 * search. */
function byStartCol(spans: FileRefSpan[]): FileRefSpan[] {
  return spans.sort((a, b) => a.startCol - b.startCol);
}

/** A candidate's span in the display line, given the column its fragment starts
 * at — the "add your own base" half of `pathCandidates`' offset contract. */
function spanAt(base: number, c: PathCandidate): FileRefSpan {
  return {
    startCol: base + c.start,
    endCol: base + c.end,
    path: c.path,
    line: c.line,
    endLine: c.endLine,
  };
}

/** What a masked-out region is replaced with. NUL rather than a space, because
 * blanking must not MANUFACTURE a boundary: masked with spaces,
 * `` `foo.ts`/deploy `` reads as a whitespace-preceded `/deploy` and offers a
 * skill at a boundary the reviewer never typed. NUL is in no token class, so it
 * still bounds a run the way whitespace would without shifting a column. */
const MASK_CHAR = "\u0000";

/** `text` with `ranges` blanked out, offsets preserved, so a later scan cannot
 * see them. Shared with the feedback editors' scan (`$lib/editorRefs.ts`). */
export function mask(text: string, ranges: readonly Range[]): string {
  let masked = text;
  for (const r of ranges) {
    masked = masked.slice(0, r.start) + MASK_CHAR.repeat(r.end - r.start) + masked.slice(r.end);
  }
  return masked;
}

/** A `[startCol, endCol)` column range of a display line. */
interface Columns {
  startCol: number;
  endCol: number;
}

function scanLine(source: string, owned: readonly Columns[]): FileRefSpan[] {
  const spans: FileRefSpan[] = [];
  // Every code span's outer range, collected before the whitespace test below so
  // the SPACEY ones are in it too: a path inside `sed -n '1,5p' a/b.ts` belongs to
  // the command, and the prose scan would otherwise pick the command apart in
  // exactly the way EXC-1065 refused.
  const claimed: Range[] = [];
  for (const code of source.matchAll(INLINE_CODE)) {
    claimed.push({ start: code.index, end: code.index + code[0].length });
    const interior = code[2] ?? "";
    // Whitespace is a property of the SPAN and never of a candidate, since
    // CANDIDATE_RE cannot match across one — so this aborts the whole interior
    // rather than masking a range out of it the way pathCandidates' URL
    // exclusion does. Trimmed first: CommonMark strips a code span's one padding
    // space either side, so ` foo.ts ` is a single token (EXC-1065).
    if (/\s/.test(interior.trim())) continue;
    // Column of the interior's first character in the display line (past the
    // opening backticks), so span columns are absolute.
    const base = code.index + (code[1]?.length ?? 0);
    for (const c of pathCandidates(interior)) spans.push(spanAt(base, c));
  }
  // Prose is what the code spans, the link layer's columns and TARGET_SHAPE
  // leave; prosePathCandidates lists its other exclusions. A link's label belongs
  // to the link, so the scan never claims a column the link layer owns.
  for (const shape of source.matchAll(TARGET_SHAPE)) {
    claimed.push({ start: shape.index, end: shape.index + shape[0].length });
  }
  const proseClaimed = [...claimed, ...owned.map((o) => ({ start: o.startCol, end: o.endCol }))];
  for (const c of prosePathCandidates(mask(source, proseClaimed))) spans.push(spanAt(0, c));
  // mergeFileRefSpans anchors an emitted span on the FIRST scanned span it
  // overlaps, and one loop is sorted by construction where two are not: a label
  // covering both a prose citation and a code reference would otherwise anchor on
  // the wrong one and drop the label's cited range (EXC-1192). refHint.ts reads a
  // line's spans in array order without merging first, so it depends on this too.
  return byStartCol(spans);
}

/** Scans plan display text into per-line filename-reference spans. Fenced code
 * blocks are skipped; each remaining line is scanned for references inside its
 * inline-code spans and in the prose around them. `owned` are the link layer's
 * per-line maps (`spans`, `fileRefs`): their columns are never scanned as prose.
 * Each line's spans come back sorted by `startCol`. */
export function buildFileRefLayer(
  text: string,
  owned: readonly ReadonlyMap<number, readonly Columns[]>[] = [],
): FileRefSpanMap {
  const lines = text.split("\n");
  const map: FileRefSpanMap = new Map();
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const source = lines[i] ?? "";
    const isFence = FENCE.test(source);
    if (inCode || isFence) {
      if (isFence) inCode = !inCode;
      continue;
    }
    const spans = scanLine(
      source,
      owned.flatMap((m) => m.get(i + 1) ?? []),
    );
    if (spans.length > 0) map.set(i + 1, spans);
  }
  return map;
}

/** Unions the scanned and emitted reference maps into one candidate set. Where a
 * pair overlaps — a markdown link whose label is itself an inline-code path — the
 * leftmost SCANNED span's columns win (inline code is where a path gets its own
 * shiki token, so they place the glyph tight against the filename) and the
 * EMITTED span's path, target and cited lines win, with one narrowing: where it
 * names NO line and both spans name the SAME path, the label is the only half
 * citing one, so `` [`a.ts:5-9`](a.ts) `` still frames 5–9 rather than opening on
 * the file's head. Every span an emitted one covers collapses into that single
 * survivor, so a label citing two paths draws one glyph pointing at the link's
 * target rather than two, one of them at a file the link never named. Each line's
 * spans are sorted by startCol.
 *
 * Both maps and their spans are treated as immutable: the result carries emitted
 * spans by reference rather than copying them. */
export function mergeFileRefSpans(
  scanned: FileRefSpanMap,
  emitted: FileRefSpanMap,
): FileRefSpanMap {
  const merged: FileRefSpanMap = new Map();
  // Sorted on the way in, because the anchor pick below is `find` — "leftmost"
  // only if the array is. Holding that here rather than leaning on
  // buildFileRefLayer's own sort is what keeps a third producer from breaking it.
  for (const [line, spans] of scanned) merged.set(line, byStartCol([...spans]));
  for (const [line, spans] of emitted) {
    let into = merged.get(line) ?? [];
    for (const span of spans) {
      const hits = (s: FileRefSpan) => span.startCol < s.endCol && span.endCol > s.startCol;
      const anchor = into.find(hits);
      if (anchor === undefined) into.push(span);
      else {
        into = into.filter((s) => !hits(s));
        // The target names the file; the label may be the only thing that names the
        // line. A path mismatch keeps the anchor's line out — `` [`x.ts:10`](y.ts) ``
        // must not cite line 10 in y.ts — and fires on cosmetic differences like a
        // `./` prefix too, where dropping the citation beats guessing at one. Line and
        // end line are picked as a unit: an `a.ts:42` target under an `a.ts:10-20`
        // label would otherwise yield the reversed 42–20, bypassing classify's
        // normalization.
        const cited = span.line !== undefined || span.path !== anchor.path ? span : anchor;
        into.push({
          startCol: anchor.startCol,
          endCol: anchor.endCol,
          path: span.path,
          line: cited.line,
          endLine: cited.endLine,
          target: span.target,
        });
      }
    }
    merged.set(line, into);
  }
  for (const spans of merged.values()) byStartCol(spans);
  return merged;
}
