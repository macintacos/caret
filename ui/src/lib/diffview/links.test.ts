import { afterEach, describe, expect, test } from "bun:test";

import { buildFileRefLayer, mergeFileRefSpans } from "$lib/diffview/fileRefs.ts";
import { buildLinkLayer, claimResolved, openLinkInNewTab } from "$lib/diffview/links.ts";

// buildLinkLayer is the pure transform: plan source text -> display text +
// a per-line span map of clickable link ranges + a per-line map of file
// references emitted from path-shaped link targets. Line count is invariant — it
// never merges or splits lines. Columns in the span map are 0-based, half-open
// [startCol, endCol) into the *display* line.

function spansOnLine(text: string, line: number) {
  return buildLinkLayer(text).spans.get(line) ?? [];
}

describe("buildLinkLayer line parity", () => {
  test("line count is identical before and after for inline-link input", () => {
    const input = "# Title\n\nSee [the docs](https://example.com/docs) here.\n";
    const { text } = buildLinkLayer(input);
    expect(text.split("\n").length).toBe(input.split("\n").length);
  });

  // Property test: for arbitrary markdown-ish input, the transform never
  // changes the number of lines. This is the load-bearing AC guarantee.
  test("property: line count in == line count out for arbitrary input", () => {
    const fragments = [
      "# Heading",
      "",
      "plain prose with no links",
      "a [label](https://a.test) link",
      "[bad](javascript:alert(1)) scheme",
      "bare https://bare.test/path url",
      "autolink <https://auto.test> here",
      "```",
      "code [not a link](https://nope.test)",
      "```",
      "`inline [code](https://nope.test)`",
      "nested [a [b](https://b.test) c](https://outer.test)",
      "trailing",
      "",
    ];
    // Build 200 pseudo-random multi-line documents and assert line parity.
    let seed = 1234567;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let i = 0; i < 200; i++) {
      const lineCount = 1 + Math.floor(rand() * 12);
      const lines: string[] = [];
      for (let j = 0; j < lineCount; j++) {
        lines.push(fragments[Math.floor(rand() * fragments.length)] ?? "");
      }
      const input = lines.join("\n");
      const { text } = buildLinkLayer(input);
      expect(text.split("\n").length).toBe(input.split("\n").length);
    }
  });
});

describe("buildLinkLayer inline-link simplification", () => {
  test("[label](url) renders as label, with a span over the label", () => {
    const { text, spans } = buildLinkLayer("See [the docs](https://example.com) now.");
    expect(text).toBe("See the docs now.");
    const line = spans.get(1) ?? [];
    expect(line).toHaveLength(1);
    const span = line[0]!;
    expect(span.label).toBe("the docs");
    expect(span.href).toBe("https://example.com");
    // "See " is 4 chars; "the docs" spans [4, 12).
    expect(text.slice(span.startCol, span.endCol)).toBe("the docs");
    expect(span.startCol).toBe(4);
    expect(span.endCol).toBe(12);
  });

  test("multiple links on one line each get a correctly positioned span", () => {
    const { text, spans } = buildLinkLayer("[a](https://a.test) and [bb](https://b.test)");
    expect(text).toBe("a and bb");
    const line = spans.get(1) ?? [];
    expect(line).toHaveLength(2);
    expect(text.slice(line[0]!.startCol, line[0]!.endCol)).toBe("a");
    expect(line[0]!.href).toBe("https://a.test");
    expect(text.slice(line[1]!.startCol, line[1]!.endCol)).toBe("bb");
    expect(line[1]!.href).toBe("https://b.test");
  });

  test("http (not just https) is accepted", () => {
    const { text, spans } = buildLinkLayer("[x](http://plain.test)");
    expect(text).toBe("x");
    expect((spans.get(1) ?? [])[0]?.href).toBe("http://plain.test");
  });

  test("links on different lines map to their own line numbers", () => {
    const { text, spans } = buildLinkLayer("[a](https://a.test)\nmid\n[b](https://b.test)");
    expect(text).toBe("a\nmid\nb");
    expect((spans.get(1) ?? [])[0]?.label).toBe("a");
    expect(spans.get(2) ?? []).toHaveLength(0);
    expect((spans.get(3) ?? [])[0]?.label).toBe("b");
  });

  test("a URL with a balanced trailing paren keeps the whole URL", () => {
    // Wikipedia-style links carry a `)` in the path; the closing `)` of the
    // link must not be mistaken for the URL's own paren.
    const { text, spans } = buildLinkLayer("[wiki](https://en.wikipedia.org/wiki/Foo_(bar)) ok");
    expect(text).toBe("wiki ok");
    expect((spans.get(1) ?? [])[0]?.href).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
  });
});

describe("buildLinkLayer scheme filtering", () => {
  test("javascript: links are left as literal text, not links", () => {
    const input = "click [here](javascript:alert(1)) please";
    const { text, spans } = buildLinkLayer(input);
    // Display text is unchanged — the unsafe link is not simplified.
    expect(text).toBe(input);
    expect(spans.get(1) ?? []).toHaveLength(0);
  });

  test("data: links are left as literal text, not links", () => {
    const input = "[img](data:text/html,<script>1</script>)";
    const { text, spans } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(spans.get(1) ?? []).toHaveLength(0);
  });

  test("other non-http schemes (file:, vbscript:, mailto:) are not linked", () => {
    for (const url of ["file:///etc/passwd", "vbscript:msgbox", "mailto:a@b.test"]) {
      const input = `[t](${url})`;
      const { text, spans } = buildLinkLayer(input);
      expect(text).toBe(input);
      expect(spans.get(1) ?? []).toHaveLength(0);
    }
  });

  test("scheme matching is case-insensitive (JavaScript: still blocked)", () => {
    const input = "[x](JavaScript:alert(1))";
    const { text, spans } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(spans.get(1) ?? []).toHaveLength(0);
  });
});

describe("buildLinkLayer bare URLs and autolinks", () => {
  test("a bare http(s) URL stays in place and gets a span", () => {
    const { text, spans } = buildLinkLayer("visit https://bare.test/path now");
    expect(text).toBe("visit https://bare.test/path now");
    const line = spans.get(1) ?? [];
    expect(line).toHaveLength(1);
    expect(text.slice(line[0]!.startCol, line[0]!.endCol)).toBe("https://bare.test/path");
    expect(line[0]!.href).toBe("https://bare.test/path");
  });

  test("trailing sentence punctuation is not captured into a bare URL", () => {
    const { text, spans } = buildLinkLayer("see https://x.test/page. end");
    // Display text is unchanged — only the span boundary excludes the period.
    expect(text).toBe("see https://x.test/page. end");
    const line = spans.get(1) ?? [];
    expect(line).toHaveLength(1);
    expect(line[0]!.href).toBe("https://x.test/page");
    expect(text.slice(line[0]!.startCol, line[0]!.endCol)).toBe("https://x.test/page");
  });

  test("a balanced paren inside a bare URL is kept", () => {
    const { text, spans } = buildLinkLayer("ref https://en.wikipedia.org/wiki/Foo_(bar) here");
    expect(text).toBe("ref https://en.wikipedia.org/wiki/Foo_(bar) here");
    expect((spans.get(1) ?? [])[0]?.href).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
  });

  test("an autolink <url> displays the inner URL and is clickable", () => {
    const { text, spans } = buildLinkLayer("see <https://auto.test> here");
    expect(text).toBe("see https://auto.test here");
    const line = spans.get(1) ?? [];
    expect(line).toHaveLength(1);
    expect(line[0]!.href).toBe("https://auto.test");
    expect(text.slice(line[0]!.startCol, line[0]!.endCol)).toBe("https://auto.test");
  });

  test("a non-http autolink is not linked", () => {
    const input = "ping <mailto:a@b.test> ok";
    const { text, spans } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(spans.get(1) ?? []).toHaveLength(0);
  });
});

describe("buildLinkLayer code passthrough", () => {
  test("links inside a fenced code block are left untouched", () => {
    const input = "```\nconst u = [x](https://nope.test);\n```";
    const { text } = buildLinkLayer(input);
    expect(text).toBe(input);
    // No spans anywhere — the fenced region is source-faithful.
    expect(spansOnLine(input, 2)).toHaveLength(0);
  });

  test("an inline code span is left untouched", () => {
    const input = "use `[x](https://nope.test)` literally";
    const { text, spans } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(spans.get(1) ?? []).toHaveLength(0);
  });

  test("a real link outside an inline code span on the same line still simplifies", () => {
    const { text, spans } = buildLinkLayer("`code` then [go](https://go.test)");
    expect(text).toBe("`code` then go");
    const line = spans.get(1) ?? [];
    expect(line).toHaveLength(1);
    expect(line[0]!.label).toBe("go");
    expect(text.slice(line[0]!.startCol, line[0]!.endCol)).toBe("go");
  });
});

describe("buildLinkLayer degenerate inputs", () => {
  test("empty string yields empty text and no spans", () => {
    const { text, spans } = buildLinkLayer("");
    expect(text).toBe("");
    expect(spans.size).toBe(0);
  });

  test("text with no links is returned verbatim", () => {
    const input = "just\nsome\nplain text";
    const { text, spans } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(spans.size).toBe(0);
  });

  test("an unterminated link syntax (no URL) is left as literal text", () => {
    const input = "[label](unterminated no close";
    const { text, spans } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(spans.get(1) ?? []).toHaveLength(0);
  });

  test("an unterminated link still exposes any bare URL inside it as clickable", () => {
    // The `[label](…` is not a valid inline link, but the http URL embedded in
    // it is a real bare URL — it stays clickable, with the text unchanged.
    const input = "[label](https://x.test no close";
    const { text, spans } = buildLinkLayer(input);
    expect(text).toBe(input);
    const line = spans.get(1) ?? [];
    expect(line).toHaveLength(1);
    expect(line[0]!.href).toBe("https://x.test");
    expect(text.slice(line[0]!.startCol, line[0]!.endCol)).toBe("https://x.test");
  });

  test("an empty-label link simplifies to empty and records a zero-width span", () => {
    const { text, spans } = buildLinkLayer("a [](https://x.test) b");
    expect(text).toBe("a  b");
    const line = spans.get(1) ?? [];
    expect(line).toHaveLength(1);
    expect(line[0]!.startCol).toBe(2);
    expect(line[0]!.endCol).toBe(2);
    expect(line[0]!.href).toBe("https://x.test");
  });
});

// A link whose target is a path to a real file renders as a file reference, not
// as a literal `[label](path)` (EXC-954): the label collapses like any link, but
// no LinkSpan is recorded — openUrl must never be handed a filesystem path — and
// the layer emits a FileRefSpan over the label instead, which is what carries the
// glyph, the chip, and click-to-preview downstream.
describe("buildLinkLayer file-path targets", () => {
  function refsOnLine(text: string, line: number) {
    return buildLinkLayer(text).fileRefs.get(line) ?? [];
  }

  /** Asserts line 1 emits exactly one file ref, at `path`, with no clickable
   * span — the shared shape a path-target collapse and a directory collapse
   * both check before their own distinguishing assertions. */
  function expectSoleFileRef(layer: ReturnType<typeof buildLinkLayer>, path: string) {
    expect(layer.spans.get(1) ?? []).toHaveLength(0);
    const refs = layer.fileRefs.get(1) ?? [];
    expect(refs).toHaveLength(1);
    expect(refs[0]?.path).toBe(path);
    return refs[0];
  }

  /** Asserts line 1 stays completely unmarked — no clickable span, no file ref,
   * no inline run — the "nothing collapsed" shape a rejected target leaves. */
  function expectLiteral(layer: ReturnType<typeof buildLinkLayer>, input: string): void {
    expect(layer.text).toBe(input);
    expect(layer.spans.get(1) ?? []).toHaveLength(0);
    expect(layer.fileRefs.size).toBe(0);
    expect(layer.inline.get(1) ?? []).toHaveLength(0);
  }

  test("a path target collapses to the label and emits a file ref, not a link span", () => {
    const layer = buildLinkLayer("[a/b.md](a/b.md)");
    expect(layer.text).toBe("a/b.md");
    // No LinkSpan: a filesystem path must never reach openUrl, and an unresolved
    // file link must not consume the row click.
    const ref = expectSoleFileRef(layer, "a/b.md");
    expect(ref?.startCol).toBe(0);
    expect(ref?.endCol).toBe(6);
    // The label already shows the path, so hover has nothing to add.
    expect(ref?.target).toBeUndefined();
  });

  test("a bare label's cited range survives a target that names no line", () => {
    // `[a/b.md:5-9](a/b.md)`: no inline code, so the scan finds nothing and the
    // merge has no anchor to recover the citation from — this layer is the only
    // one that still sees the label. Without it the preview opens on the file's
    // head with nothing washed (EXC-1192).
    const ref = (buildLinkLayer("[a/b.md:5-9](a/b.md)").fileRefs.get(1) ?? [])[0];
    expect(ref?.path).toBe("a/b.md");
    expect(ref?.line).toBe(5);
    expect(ref?.endLine).toBe(9);
  });

  test("a label naming a different path never lends the target its line", () => {
    // `[x.ts:10](y/z.ts)`: the citation is about x.ts, so carrying it over would
    // frame line 10 of a file the label never cited — the same rule
    // mergeFileRefSpans applies to the backticked form.
    const ref = (buildLinkLayer("[x.ts:10](y/z.ts)").fileRefs.get(1) ?? [])[0];
    expect(ref?.path).toBe("y/z.ts");
    expect(ref?.line).toBeUndefined();
  });

  test("a target that cites a line keeps it over a label that disagrees", () => {
    // The label is consulted only where the target is silent, so a target saying
    // 42 still wins outright.
    const ref = (buildLinkLayer("[a/b.md:5-9](a/b.md:42)").fileRefs.get(1) ?? [])[0];
    expect(ref?.line).toBe(42);
    expect(ref?.endLine).toBeUndefined();
  });

  test("a label that merely mentions the path lends no citation", () => {
    // `[a/b.md:5-9 and friends](a/b.md)` does not read as a citation of a/b.md —
    // the label has to name the file and nothing else for its range to count.
    const ref = (buildLinkLayer("[a/b.md:5-9 and friends](a/b.md)").fileRefs.get(1) ?? [])[0];
    expect(ref?.path).toBe("a/b.md");
    expect(ref?.line).toBeUndefined();
  });

  test("a prose label keeps its text and carries the target for the hover tooltip", () => {
    const { text, fileRefs } = buildLinkLayer(
      "[the researcher agent](managed/agents/stacked_researcher.md)",
    );
    expect(text).toBe("the researcher agent");
    const ref = (fileRefs.get(1) ?? [])[0];
    expect(ref?.path).toBe("managed/agents/stacked_researcher.md");
    expect(ref?.target).toBe("managed/agents/stacked_researcher.md");
    expect(text.slice(ref?.startCol ?? 0, ref?.endCol ?? 0)).toBe("the researcher agent");
  });

  test.each([
    ["an extensionless single segment", "see [docs](guide) for more", "docs"],
    ["the same segment with a trailing slash", "see [docs](guide/) for more", "docs"],
    ["a fragment target", "see [Setup](docs/guide.md#setup) for more", "Setup"],
    ["a query target", "see [the page](docs/index?v=1) for more", "the page"],
    ["a home-relative path", "see [the notes](~/notes/plan.md) for more", "the notes"],
    [
      "a path climbing out of cwd",
      "see [the shared lib](../shared/src) for more",
      "the shared lib",
    ],
  ])(
    "a path target that is not a citable reference still collapses, under a link run (%s)",
    (_name, input, label) => {
      // Collapsing is universal for a path-shaped target; the specificity,
      // fragment/query and unresolvable narrowings decide only whether a
      // reference is emitted. What keeps a non-citation from silently losing its
      // markup is the link run, which marks the label either way.
      const { text, spans, fileRefs, inline } = buildLinkLayer(input);
      expect(text).toBe(`see ${label} for more`);
      // No clickable span: there is no http target to open.
      expect(spans.get(1) ?? []).toHaveLength(0);
      expect(fileRefs.size).toBe(0);
      const runs = inline.get(1) ?? [];
      expect(runs).toHaveLength(1);
      expect(runs[0]?.link).toBe(true);
      expect(text.slice(runs[0]?.startCol, runs[0]?.endCol)).toBe(label);
    },
  );

  test("a scheme-less URL target stays literal — it is a host, not a path", () => {
    // The one narrowing that still gates collapsing: `github.com/…` names a host,
    // and collapsing it would leave the label with its destination recorded
    // nowhere — not in the text, and not in a tooltip either.
    const input = "see [caret](github.com/macintacos/caret) for more";
    expectLiteral(buildLinkLayer(input), input);
  });

  test("a scoped-package path is still a citable file target", () => {
    // `@` is a path character here for exactly one reason: node_modules really
    // does hold `@types`. Refusing it would have narrowed a target that already
    // collapsed on its extension.
    const ref = (buildLinkLayer("[types](node_modules/@types/node/index.d.ts)").fileRefs.get(1) ??
      [])[0];
    expect(ref?.path).toBe("node_modules/@types/node/index.d.ts");
  });

  // A DIRECTORY target collapses on exactly the terms a file one does (EXC-956).
  // The trailing slash never decides anything: both spellings take the same
  // branch and emit the same span — as do `guide` and `guide/` above, which is
  // the other half of the same claim — and what the path IS comes back from the
  // daemon's resolve, which keys its answer by the requested string, so the
  // slash has to survive onto `path` verbatim.
  test.each([
    ["without a trailing slash", "see [the daemon](src/daemon) for more", "src/daemon"],
    ["with a trailing slash", "see [the daemon](src/daemon/) for more", "src/daemon/"],
  ])("a directory target collapses and emits a ref (%s)", (_name, input, path) => {
    const layer = buildLinkLayer(input);
    expect(layer.text).toBe("see the daemon for more");
    const ref = expectSoleFileRef(layer, path);
    // A prose label hides the path, so hover is the only place it can appear.
    expect(ref?.target).toBe(path);
    expect(layer.text.slice(ref?.startCol ?? 0, ref?.endCol ?? 0)).toBe("the daemon");
  });

  test("a bare-path directory label shows the path, so it carries no target", () => {
    const { text, fileRefs } = buildLinkLayer("[ui/src/lib/diffview/](ui/src/lib/diffview/)");
    expect(text).toBe("ui/src/lib/diffview/");
    const ref = (fileRefs.get(1) ?? [])[0];
    expect(ref?.path).toBe("ui/src/lib/diffview/");
    expect(ref?.target).toBeUndefined();
  });

  test("a :line suffix on the target becomes the ref's line", () => {
    const ref = refsOnLine("[x](a/b.md:42)", 1)[0];
    expect(ref?.path).toBe("a/b.md");
    expect(ref?.line).toBe(42);
    expect(ref?.endLine).toBeUndefined();
  });

  test("a :start-end range on the target survives to the emitted ref", () => {
    // The preview frames the whole cited span, so the end line has to reach it
    // from a link target exactly as it does from an inline-code reference.
    const ref = refsOnLine("[x](a/b.md:42-50)", 1)[0];
    expect(ref?.path).toBe("a/b.md");
    expect(ref?.line).toBe(42);
    expect(ref?.endLine).toBe(50);
  });

  test.each([
    ["[the bundle](ftp://host/lib.ts)", "a non-http scheme"],
    ["[click here](//evil.test/a.js)", "a protocol-relative URL"],
    ["[mail](mailto:a@b.test/x.md)", "a mailto address"],
  ])("%j stays literal — %s is a URL slot, not a path", (input) => {
    // classify reads a path's tail, so a URL ending in a known extension looks
    // path-shaped to it. The scan pairs it with a URL mask for exactly this
    // reason; the link layer rejects the scheme instead. Without the guard these
    // reach the daemon, whose basename fallback would resolve them to an
    // unrelated local file and preview it.
    expectLiteral(buildLinkLayer(input), input);
  });

  test("a :line target the label does not show gets the tooltip", () => {
    // The label reads `a/b.md` but the click lands on line 42 — hover is the only
    // place that can say so, so the target must survive the suppression rule.
    const ref = (buildLinkLayer("[a/b.md](a/b.md:42)").fileRefs.get(1) ?? [])[0];
    expect(ref?.line).toBe(42);
    expect(ref?.target).toBe("a/b.md:42");
  });

  test("an http link is unchanged — a link span, and no file ref", () => {
    const { text, spans, fileRefs } = buildLinkLayer("[docs](https://x.test/a.md)");
    expect(text).toBe("docs");
    expect((spans.get(1) ?? [])[0]?.href).toBe("https://x.test/a.md");
    expect(fileRefs.size).toBe(0);
  });

  test("a link inside an inline-code span is still left literal", () => {
    // The containment regression: the mask must keep refusing a link WRITTEN
    // inside backticks, even now that a link CONTAINING backticks collapses.
    const input = "use `inline [code](https://nope.test)` literally";
    const { text, spans, fileRefs } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(spans.get(1) ?? []).toHaveLength(0);
    expect(fileRefs.size).toBe(0);
  });

  test("line count is invariant for path-target input", () => {
    const input = "# T\n\nSee [a/b.md](a/b.md) and [c](c/d.ts:9).\n\nend\n";
    expect(buildLinkLayer(input).text.split("\n").length).toBe(input.split("\n").length);
  });
});

// The backticked-path label — [`foo/bar.ts`](foo/bar.ts) — is the citation shape
// this repo's own plans and docs are written in, and the one where BOTH decoration
// paths fire on the same text: the link layer emits over the whole label, and
// buildFileRefLayer's scan finds the path inside the surviving backticks. These
// pin that it decorates, and that it decorates exactly once.
describe("buildLinkLayer backticked-path labels", () => {
  test("the label collapses to its backticked path, with no link span", () => {
    const { text, spans, fileRefs } = buildLinkLayer("[`foo/bar.ts`](foo/bar.ts)");
    // Brackets and parens gone; the backticks (and their inline-code styling) stay.
    expect(text).toBe("`foo/bar.ts`");
    expect(spans.get(1) ?? []).toHaveLength(0);
    const ref = (fileRefs.get(1) ?? [])[0];
    expect(ref?.path).toBe("foo/bar.ts");
    // The emitted span covers the whole label, backticks included.
    expect(ref?.startCol).toBe(0);
    expect(ref?.endCol).toBe(12);
  });

  test("surrounding prose survives byte-for-byte mid-sentence", () => {
    const { text } = buildLinkLayer("edit [`foo/bar.ts`](foo/bar.ts) before merging");
    expect(text).toBe("edit `foo/bar.ts` before merging");
  });

  test("the emitted path is the link target, never the label", () => {
    const ref = (buildLinkLayer("[`a.ts`](b/c.ts)").fileRefs.get(1) ?? [])[0];
    expect(ref?.path).toBe("b/c.ts");
  });

  test("a range cited in inline code among prose is recovered by the merge", () => {
    // `[see `a.ts:5-9` here](a.ts)`. The label as a whole is not a citation, so
    // the emission layer lends nothing here — the inline-code scan finds the
    // range and the merge takes it off that anchor. This is the shape that keeps
    // BOTH mechanisms load-bearing: labelCitation covers a bare label the scan
    // cannot see, the merge covers a citation buried in prose the emission layer
    // will not read.
    const layer = buildLinkLayer("[see `a.ts:5-9` here](a.ts)");
    expect((layer.fileRefs.get(1) ?? [])[0]?.line).toBeUndefined();
    const ref = (mergeFileRefSpans(buildFileRefLayer(layer.text), layer.fileRefs).get(1) ?? [])[0];
    expect(ref?.path).toBe("a.ts");
    expect(ref?.line).toBe(5);
    expect(ref?.endLine).toBe(9);
  });

  test("a path label under an external link stays the link's", () => {
    const layer = buildLinkLayer("See [src/a.ts](https://github.com/o/r/blob/main/src/a.ts) now.");
    const owned = [layer.spans, layer.fileRefs];
    expect(mergeFileRefSpans(buildFileRefLayer(layer.text, owned), layer.fileRefs).size).toBe(0);
  });

  test("a label citing a path in prose is one reference over the whole label", () => {
    const layer = buildLinkLayer("[the a/b.ts helper](a/b.ts)");
    const owned = [layer.spans, layer.fileRefs];
    const refs = mergeFileRefSpans(buildFileRefLayer(layer.text, owned), layer.fileRefs).get(1);
    expect(refs).toMatchObject([{ startCol: 0, endCol: 17, path: "a/b.ts" }]);
  });

  // The double-glyph regression guard. This is the exact composition DiffPlanView
  // performs, so it holds the collision rule green from the view's perspective.
  test.each([
    ["[`foo/bar.ts`](foo/bar.ts)", "foo/bar.ts", "foo/bar.ts"],
    ["[`a.ts`](b/c.ts)", "b/c.ts", "a.ts"],
  ])(
    "merging %j yields exactly one span, on the path inside the backticks",
    (input, path, covered) => {
      const layer = buildLinkLayer(input);
      const merged = mergeFileRefSpans(buildFileRefLayer(layer.text), layer.fileRefs);
      const refs = merged.get(1) ?? [];
      expect(refs).toHaveLength(1);
      expect(refs[0]?.path).toBe(path);
      // Positioned on the label's path itself, inside the backticks — not over
      // them — while the span's own path stays the link's target.
      expect(layer.text.slice(refs[0]?.startCol, refs[0]?.endCol)).toBe(covered);
    },
  );
});

// The inline-markdown layer (EXC-866): the flat atomic runs the decoration pass
// turns into sibling elements. The one-line run math lives in inlineSpans.test.ts;
// these pin how buildLinkLayer composes it — which columns count as a link, which
// lines are skipped, that nothing about the display text moved — and the
// paragraph-scoped cases, since the fence and table guards come from its per-line
// state.
describe("buildLinkLayer inline runs", () => {
  function runsOnLine(text: string, line: number) {
    return buildLinkLayer(text).inline.get(line) ?? [];
  }

  test("a collapsed http label is marked as a link", () => {
    const { text, inline } = buildLinkLayer("See [the docs](https://example.com) now.");
    const runs = inline.get(1) ?? [];
    expect(runs).toEqual([{ startCol: 4, endCol: 12, link: true }]);
    expect(text.slice(4, 12)).toBe("the docs");
  });

  test.each([
    ["a bare URL", "see https://bare.test/x now", "https://bare.test/x"],
    ["an autolink", "see <https://auto.test> now", "https://auto.test"],
  ])("%s is marked as a link too", (_name, input, shown) => {
    const layer = buildLinkLayer(input);
    const runs = layer.inline.get(1) ?? [];
    expect(runs).toHaveLength(1);
    expect(runs[0]?.link).toBe(true);
    expect(layer.text.slice(runs[0]?.startCol, runs[0]?.endCol)).toBe(shown);
  });

  test("an unsafe-scheme link is left literal and carries no link run", () => {
    // The safety property, held at the emission layer: nothing marks a target
    // caret would refuse to open, so no chip can imply it is followable.
    expect(runsOnLine("do not trust [this](javascript:alert(1)) here", 1)).toEqual([]);
  });

  test("a bare URL inside a collapsing label is part of the label, not its own link", () => {
    // The label is consumed by the collapse, so the bare-URL pass never sees it:
    // the whole label is one link run and the URL inside it is not separately
    // clickable. Pinned because a visually identical URL elsewhere on the line
    // still is, and that asymmetry should be chosen rather than discovered.
    const { text, spans, inline } = buildLinkLayer("[see https://x.test/a](guide)");
    expect(text).toBe("see https://x.test/a");
    expect(spans.get(1) ?? []).toHaveLength(0);
    expect(inline.get(1)).toEqual([{ startCol: 0, endCol: 20, link: true }]);
  });

  test("a citable path label is a reference, not a link", () => {
    // EXC-859: only non-path links take the link chip; a path-shaped target
    // renders as a file reference instead.
    const { fileRefs, inline } = buildLinkLayer("[a/b.md](a/b.md)");
    expect(fileRefs.get(1) ?? []).toHaveLength(1);
    expect(inline.get(1) ?? []).toEqual([]);
  });

  test("a reference whose path spells emphasis is not cut by it", () => {
    // EXC-1066: `__init__` is a valid CommonMark strong run, so the inline pass
    // used to split the reference into three tokens and draw the middle one bold.
    // A path IS the markup — the reference wins over the emphasis it spells.
    const path = "jobs/shared/zeus/__init__.py";
    const { text, fileRefs, inline } = buildLinkLayer(`[${path}](${path})`);
    expect(text).toBe(path);
    expect(fileRefs.get(1) ?? []).toMatchObject([{ startCol: 0, endCol: path.length }]);
    expect(inline.get(1) ?? []).toEqual([]);
  });

  test("a resolved prose reference wins over the emphasis its path spells", () => {
    const text = "edit (a/__init__.py) first";
    const resolved = new Map([
      [1, [{ startCol: 6, endCol: 19, path: "a/__init__.py", kind: "file" as const }]],
    ]);
    expect(claimResolved(buildLinkLayer(text), resolved).get(1) ?? []).toEqual([]);
  });

  test("claiming nothing new keeps the layer's own runs", () => {
    const layer = buildLinkLayer("x **b** y");
    expect(claimResolved(layer, new Map()) === layer.inline).toBe(true);
  });

  test("a prose path that resolves to nothing keeps its markdown", () => {
    expect(runsOnLine("edit (a/__init__.py) first", 1)).toEqual([
      { startCol: 8, endCol: 16, bold: true },
    ]);
  });

  test("emphasis and inline code are marked in ordinary prose", () => {
    expect(runsOnLine("a **bold** and `code`", 1)).toEqual([
      { startCol: 2, endCol: 10, bold: true },
      { startCol: 15, endCol: 21, code: true },
    ]);
  });

  test("a fenced-code interior carries no runs and no depth", () => {
    const layer = buildLinkLayer("```\n> **not marked**\n```\n");
    expect(layer.inline.size).toBe(0);
    expect(layer.quoteDepth.size).toBe(0);
  });

  test("quote depth is reported per line, unquoted lines absent", () => {
    const layer = buildLinkLayer("plain\n> one\n> > two\nplain again");
    expect([...layer.quoteDepth]).toEqual([
      [2, 1],
      [3, 2],
    ]);
  });

  test("display text is byte-identical to the source when nothing collapses", () => {
    // The load-bearing column guarantee: with no link collapse on a line, display
    // columns ARE source columns, so every run's columns index the plan text.
    const input = [
      "# Heading with **bold**",
      "",
      "- [ ] a task with `code` and *emphasis*",
      "> a quote with __strong__ text",
      "> > deeper `**not bold**`",
      "an escaped \\*marker\\* and a bare https://bare.test/x",
      "```",
      "> fenced **passthrough**",
      "```",
      "trailing prose",
    ].join("\n");
    const layer = buildLinkLayer(input);
    expect(layer.text).toBe(input);
    expect(layer.text.split("\n").length).toBe(input.split("\n").length);
    expect(layer.inline.size).toBeGreaterThan(0);
  });

  // The formatter reflows at 90 columns and breaks inside a span too long for one
  // line; these fixtures are its real output.
  test("a bold span the formatter wrapped takes a run on both lines", () => {
    const text = [
      "Some intro words and **a bold clause that is far too long to ever fit on a single line of",
      "ninety columns so the formatter has to break it** after.",
    ].join("\n");
    expect(runsOnLine(text, 1)).toEqual([
      { startCol: 21, endCol: 89, bold: true, continues: ["bold"] },
    ]);
    expect(runsOnLine(text, 2)).toEqual([
      { startCol: 0, endCol: 49, bold: true, continued: ["bold"] },
    ]);
  });

  test("a wrapped italic list item resumes past the hanging indent", () => {
    const text = [
      "- An item that goes *italic for a very long stretch of words that keeps going well past",
      "  the ninety column limit of the reflow* and ends.",
    ].join("\n");
    expect(runsOnLine(text, 1)).toEqual([
      { startCol: 0, endCol: 1, listMarker: "bullet" },
      { startCol: 20, endCol: 87, italic: true, continues: ["italic"] },
    ]);
    expect(runsOnLine(text, 2)).toEqual([
      { startCol: 2, endCol: 40, italic: true, continued: ["italic"] },
    ]);
  });

  test("a wrapped bold clause in a blockquote resumes past the quote prefix", () => {
    const text = [
      "> Quoted words and **a bold clause that is far too long to ever fit on a single line of",
      "> ninety columns so it must break** done.",
    ].join("\n");
    expect(runsOnLine(text, 1)).toEqual([
      { startCol: 0, endCol: 1, quoteMarker: 1 },
      { startCol: 19, endCol: 87, bold: true, continues: ["bold"] },
    ]);
    expect(runsOnLine(text, 2)).toEqual([
      { startCol: 0, endCol: 1, quoteMarker: 1 },
      { startCol: 2, endCol: 35, bold: true, continued: ["bold"] },
    ]);
  });

  test("a code span hard-wrapped in unformatted source is code on both lines", () => {
    const text = "a `code that\nwraps` b";
    expect(runsOnLine(text, 1)).toEqual([
      { startCol: 2, endCol: 12, code: true, continues: ["code"] },
    ]);
    expect(runsOnLine(text, 2)).toEqual([
      { startCol: 0, endCol: 6, code: true, continued: ["code"] },
    ]);
  });

  test("only the member that crosses the break is marked as running on", () => {
    // Bold wraps, but the code span nested in it closes before the break.
    const text = "**a `c`\nd**";
    expect(runsOnLine(text, 1)).toEqual([
      { startCol: 0, endCol: 4, bold: true },
      { startCol: 4, endCol: 7, bold: true, code: true, continues: ["bold"] },
    ]);
    expect(runsOnLine(text, 2)).toEqual([
      { startCol: 0, endCol: 3, bold: true, continued: ["bold"] },
    ]);
  });

  test.each([
    ["two list items", "- **a\n- b**"],
    ["two paragraphs", "**a\n\nb**"],
    ["a heading and the paragraph under it", "# **a\nb**"],
    ["two table rows", "| h | h |\n| - | - |\n| a | **b |\n| c | d** |"],
    // tables.ts reads the pipe inside the code span as cell text and draws a table;
    // marked splits on it, finds a cell-count mismatch and lexes one paragraph.
    [
      "the rows of a table marked reads as prose",
      "| `a|b` | c |\n| - | - |\n| x | **y |\n| z | w** |",
    ],
    // A backtick in the info string voids the fence for marked, not for the scan.
    ["a fence whose info string holds a backtick", "x **a\n```js `y`\nb**"],
    // A lone CR is a line break to marked's block lex and not to the split on `\n`.
    ["a line holding a lone carriage return", "x\r**b\n# c**"],
  ])("emphasis does not pair across %s", (_name, text) => {
    const runs = [...buildLinkLayer(text).inline.values()].flat();
    expect(runs.filter((run) => run.bold)).toEqual([]);
  });

  test("a wrapped emphasis with a piece inside a reference is dropped whole", () => {
    // `__` in the path opens a strong run the next line closes; the reference wins.
    expect([...buildLinkLayer("see [foo/__x.py](foo/__x.py)\nbar__ baz").inline]).toEqual([]);
  });

  test.each([
    [
      "a nested list item",
      "- a\n  - **b\n    c**",
      [
        [2, 4, 7],
        [3, 4, 7],
      ],
    ],
    [
      "a loose list item",
      "- a\n\n- **b\n  c**",
      [
        [3, 2, 5],
        [4, 2, 5],
      ],
    ],
    [
      "a list inside a quote",
      "> - **a\n>   b**",
      [
        [1, 4, 7],
        [2, 4, 7],
      ],
    ],
    [
      "a task item",
      "- [ ] **a\n  b**",
      [
        [1, 6, 9],
        [2, 2, 5],
      ],
    ],
    [
      "a paragraph after a list",
      "- a\n- b\n\n**c\nd**",
      [
        [4, 0, 3],
        [5, 0, 3],
      ],
    ],
    [
      "a paragraph after a table",
      "| h |\n| - |\n| x |\n\n**c\nd**",
      [
        [5, 0, 3],
        [6, 0, 3],
      ],
    ],
  ])("a bold span wrapped in %s takes a run on both lines", (_name, text, expected) => {
    const bold = [...buildLinkLayer(text).inline].flatMap(([line, runs]) =>
      runs.filter((run) => run.bold).map((run) => [line, run.startCol, run.endCol]),
    );
    expect(bold).toEqual(expected);
  });
});

// The image layer (EXC-870). An image is the one shape in this file that keeps
// its markup verbatim: nothing collapses, so display columns are source columns
// and what the reader copies is the real `![alt](url)`. The exclamation mark is
// what distinguishes it from a link, and getting that wrong is what left it
// orphaned outside a collapsed label before this layer existed.
describe("buildLinkLayer images", () => {
  test("an http image keeps its markup and emits an image span", () => {
    const input = "before ![a chart](https://cdn.test/chart.png) after";
    const { text, images, spans } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(images.get(1)).toEqual([{ url: "https://cdn.test/chart.png", alt: "a chart" }]);
    // Nothing on an image row is clickable: the picture is the affordance, and
    // the URL inside the parens must not become a bare-URL span of its own.
    expect(spans.get(1) ?? []).toHaveLength(0);
    expect(text.slice(7, 45)).toBe("![a chart](https://cdn.test/chart.png)");
  });

  test("an image takes one link run over its whole shape", () => {
    // EXC-859's chip means "this was link syntax", which an image is. It doubles
    // as the failed-load rung: an image that never draws still reads as a chip.
    const { inline } = buildLinkLayer("![a chart](https://cdn.test/chart.png)");
    expect(inline.get(1)).toEqual([{ startCol: 0, endCol: 38, link: true }]);
  });

  test("an unsafe-scheme image draws nothing but stays literal and chipped", () => {
    const input = "![inline](data:image/png;base64,AAAA)";
    const { text, images, inline, spans } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(images.size).toBe(0);
    expect(spans.get(1) ?? []).toHaveLength(0);
    expect(inline.get(1)).toEqual([{ startCol: 0, endCol: 37, link: true }]);
  });

  test("a path-target image emits no image and no file reference", () => {
    // A real behaviour change, and a deliberate one: this shape used to collapse
    // to `!the diagram` and take the reference glyph, so a click opened the
    // excerpt preview — a surface that renders text, and so could only ever show
    // an image file as bytes. What replaces the glyph is the path itself, now
    // visible in the row instead of hidden behind a label.
    const input = "![the diagram](docs/diagram.png)";
    const { text, images, fileRefs } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(images.size).toBe(0);
    expect(fileRefs.size).toBe(0);
  });

  test("an empty alt is carried through as an empty accessible name", () => {
    expect(buildLinkLayer("![](https://cdn.test/x.png)").images.get(1)).toEqual([
      { url: "https://cdn.test/x.png", alt: "" },
    ]);
  });

  test("a bare image filename in prose is never an image", () => {
    // The `![]()` syntax is the whole trigger. A filename mentioned in a sentence
    // stays prose — or a file reference when it resolves, which is fileRefs.ts's
    // call and not this layer's — because drawing a picture where the author only
    // named one would be a rewrite rather than a decoration.
    const input = "see diagram.png and docs/arch.svg for the shape";
    const { text, images } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(images.size).toBe(0);
  });

  test("an escaped exclamation mark still draws an image", () => {
    // Pinned as current behaviour rather than endorsed. CommonMark reads
    // `\![a](url)` as an escaped bang followed by a link; INLINE_LINK is blind to
    // backslash escapes throughout (it honours `\[` no better), so the lookbehind
    // inherits that blindness rather than introducing it. Recorded here so the
    // next reader knows the case was considered, not missed.
    expect(buildLinkLayer("\\![alt](https://cdn.test/x.png)").images.size).toBe(1);
  });

  test("a titled image matches nothing and stays wholly literal", () => {
    // The link grammar allows no space inside a target, so `![a](url "t")` never
    // reaches the image branch. Pinned as current behaviour rather than a wish:
    // widening the target grammar would move every link the layer sees.
    const input = '![a chart](https://cdn.test/chart.png "Hover title")';
    const { text, images, inline } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(images.size).toBe(0);
    // Only the bare URL inside it is marked, exactly as in any other prose row.
    expect(inline.get(1)).toEqual([{ startCol: 11, endCol: 37, link: true }]);
  });

  test("an image inside inline code is left literal and draws nothing", () => {
    const input = "write `![alt](https://cdn.test/x.png)` to embed one";
    const { text, images } = buildLinkLayer(input);
    expect(text).toBe(input);
    expect(images.size).toBe(0);
  });

  test("an image inside a fenced block draws nothing", () => {
    expect(buildLinkLayer("```\n![alt](https://cdn.test/x.png)\n```\n").images.size).toBe(0);
  });

  test("an ordinary link on the same line still collapses", () => {
    // The regression the exclamation-mark lookbehind could introduce: a link is
    // still a link when an image shares its row.
    const { text, images, spans } = buildLinkLayer(
      "![p](https://cdn.test/p.png) and [the docs](https://docs.test/x)",
    );
    expect(text).toBe("![p](https://cdn.test/p.png) and the docs");
    expect(images.get(1)).toHaveLength(1);
    expect(spans.get(1)).toEqual([
      { startCol: 33, endCol: 41, href: "https://docs.test/x", label: "the docs" },
    ]);
  });

  test("markup inside an alt is marked, nested inside the image's one link run", () => {
    // marked descends into an image's alt, so a codespan there emits its own run —
    // and every run on the shape also carries `link`. That is what the decoration
    // pass needs to draw ONE link pill across the whole image (consecutive link
    // runs, abutting, differing attribute sets) with the code chip (EXC-868) square
    // inside it, since a member nested in another never takes the rounded cap.
    expect(buildLinkLayer("![a `id` chart](https://cdn.test/c.png)").inline.get(1)).toEqual([
      { startCol: 0, endCol: 4, link: true },
      { startCol: 4, endCol: 8, code: true, link: true },
      { startCol: 8, endCol: 39, link: true },
    ]);
  });

  test("two images on one line are emitted in source order", () => {
    const images = buildLinkLayer("![a](https://c.test/a.png)![b](https://c.test/b.png)").images;
    expect((images.get(1) ?? []).map((i) => i.alt)).toEqual(["a", "b"]);
  });
});

// The opener is the only window-touching effect of the link layer. Together
// with the scheme filtering above (only http/https hrefs ever reach a span, so
// only those can be opened) it is the link layer's navigation-safety contract:
// every opened tab is severed from the opener (no window.opener handle back)
// and sends no Referer. These are the guarantees the source view relies on for
// safe outbound links.
describe("openLinkInNewTab", () => {
  const realOpen = globalThis.window?.open;
  afterEach(() => {
    if (globalThis.window) globalThis.window.open = realOpen!;
  });

  test("opens in a new tab with noopener,noreferrer", () => {
    const calls: { url?: string | URL; target?: string; features?: string }[] = [];
    // happy-dom is not loaded in this suite; stub a minimal window for the call.
    globalThis.window ??= {} as Window & typeof globalThis;
    globalThis.window.open = ((url?: string | URL, target?: string, features?: string) => {
      calls.push({ url, target, features });
      return null;
    }) as typeof window.open;

    openLinkInNewTab("https://example.test/page");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://example.test/page");
    expect(calls[0]!.target).toBe("_blank");
    // Both flags must be present so the opened page can neither reach back
    // through window.opener nor leak the referrer.
    expect(calls[0]!.features).toContain("noopener");
    expect(calls[0]!.features).toContain("noreferrer");
  });
});
