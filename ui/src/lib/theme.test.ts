import "@ui/support/setup.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { BUILTIN_THEME_IDS } from "@core/theme/builtin-ids.ts";
import { HEADING_LEVELS, ROLE_SCOPES } from "@core/theme/role-scopes.ts";
import type { MarkdownElement, RoleStyle, SyntaxRole } from "@core/theme/schema.ts";
import { customThemeFile, readThemeFile, themeFileColors } from "@ui/support/theme-file.ts";
import { readAppCss } from "$lib/appCss.ts";
import { shikiThemeName } from "$lib/caret-theme.ts";
import { QUOTE_SUBDUE } from "$lib/diffview/coreStyles.ts";
import {
  addTheme,
  type BuiltinThemeId,
  type ColorToken,
  isBuiltinThemeId,
  isCustomThemeId,
  paintPalette,
  paintTheme,
  type RuntimeTheme,
  replaceTheme,
  type Scheme,
  THEME_IDS,
  THEMES,
  type ThemeId,
  themeFor,
  themesForScheme,
} from "$lib/theme.ts";
import { GLASS_TINT } from "$lib/themes/recipe.ts";

afterEach(() => {
  // Strip any inline vars/attrs a prior paintTheme wrote onto the root.
  document.documentElement.removeAttribute("style");
  document.documentElement.removeAttribute("data-theme");
});

/** A color's three channels as 0–1 sRGB. One parse for every measurement below, so
 * they cannot disagree about what a malformed value is. An alpha suffix is ignored:
 * a wash and the hue it rides differ only in alpha, so a derived token measures the
 * same as the color it was mixed from. */
function channels(hex: string): [number, number, number] {
  const rgb = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex);
  if (rgb === null) throw new Error(`expected #rrggbb, got ${hex}`);
  return rgb.slice(1, 4).map((pair) => Number.parseInt(pair, 16) / 255) as [number, number, number];
}

// WCAG relative luminance, so "is this palette legible" is arithmetic rather than
// a judgement call.
function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** A color's HSL hue angle in degrees, so "are these two chips the same color" is
 * arithmetic too. An achromatic input has no angle and answers 0. */
function hue(hex: string): number {
  const [r, g, b] = channels(hex);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  if (delta === 0) return 0;
  const sextant =
    max === r ? (g - b) / delta : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta;
  return (((sextant * 60) % 360) + 360) % 360;
}

/** A color's HSL saturation, 0–1. What tells a HUED token from a NEUTRAL one, which the
 * angle above cannot: a NEAR-neutral's angle is whatever faint cast its gray happens to
 * carry, so two grays can read as identical while measuring 200 degrees apart. (A truly
 * achromatic color has no angle at all and answers 0, as hue() documents.) */
function saturation(hex: string): number {
  const [r, g, b] = channels(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  return (max - min) / (1 - Math.abs(max + min - 1));
}

/** The WCAG contrast ratio between two solid colors, lighter over darker. */
function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** `bg` mixed with `pct` (0–1) of `ink`: a tint laid over a surface, or a
 * `color-mix(in lab, bg, ink N%)`.
 *
 * Mixed in sRGB rather than in lab: the two differ by well under the headroom these
 * floors are measured with, and matching the browser's space exactly would mean
 * carrying a lab implementation to pin ratios that clear by more than a point. */
function banded(bg: string, ink: string, pct: number): string {
  const [br, bg_, bb] = channels(bg);
  const [ir, ig, ib] = channels(ink);
  const mix = (b: number, i: number) => b * (1 - pct) + i * pct;
  return `#${[mix(br, ir), mix(bg_, ig), mix(bb, ib)]
    .map((c) =>
      Math.round(c * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** The declarations a scheme resolves across the flat sheet, in cascade order: the
 * derived tier's `:root, [data-theme]` block, which carries dark's recipe, and the
 * blocks keyed on the scheme's own `[data-theme="…"]`. */
function schemeDecls(scheme: Scheme): Record<string, string> {
  const selector = `[data-theme="${scheme}"]`;
  const decls: Record<string, string> = {};
  for (const block of readAppCss()
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("}")) {
    const [head = "", body] = block.split("{");
    // Whole selectors only: a rule scoped below the scheme, such as the light chrome's
    // re-cut well, re-derives a token for its own subtree and not for the scheme.
    const selectors = head.split(",").map((s) => s.trim());
    if (
      body === undefined ||
      !(selectors.includes(selector) || selectors.at(-1) === "[data-theme]")
    ) {
      continue;
    }
    for (const declaration of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
      decls[declaration[1]!] = declaration[2]!.trim();
    }
  }
  return decls;
}

/** A saved comment's state stamp (SourceAnnotationCard.svelte), per scheme, read from
 * the sheet: its floor is the well floor (styles/derived.css) tinted --stamp-floor
 * toward the state's hue, and its word is that hue mixed --stamp-word-mix toward
 * --stamp-word-toward (styles/tokens.css). An unsent comment's marker
 * (SourceScratchMarker.svelte) inks its word the same way on a well tinted --unsent-floor
 * toward --attention. */
function stampRecipe(scheme: Scheme) {
  const decls = schemeDecls(scheme);
  const wellMix = /color-mix\(in lab, var\(--paper-raised\), (black|var\(--ink\)) (\d+)%\)/.exec(
    decls["--well-floor"] ?? "",
  );
  const toward = (c: string) =>
    c === "black" ? "#000000" : c.replace(/^var\((--[\w-]+)\)$/, "$1");
  const pct = (v: string | undefined) => Number.parseFloat(v ?? "NaN") / 100;
  return {
    wellToward: toward(wellMix?.[1] ?? ""),
    well: pct(wellMix?.[2]),
    floor: pct(decls["--stamp-floor"]),
    inkToward: toward(decls["--stamp-word-toward"] ?? ""),
    ink: pct(decls["--stamp-word-mix"]),
    unsent: pct(decls["--unsent-floor"]),
  };
}

type Lab = [number, number, number];
/** CSS lab's D50 white, the space color-mix(in lab) mixes in; lab() below measures in D65,
 * as the e2e specs do. */
const D50: Lab = [0.3457 / 0.3585, 1, 0.2958 / 0.3585];

function hexToLab50(hex: string): Lab {
  const [r, g, b] = channels(hex).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  ) as Lab;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
  const fx = f((0.4360747 * r + 0.3850649 * g + 0.1430804 * b) / D50[0]);
  const fy = f(0.2225045 * r + 0.7168786 * g + 0.0606169 * b);
  const fz = f((0.0139322 * r + 0.0971045 * g + 0.7141733 * b) / D50[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function lab50ToHex([L, A, B]: Lab): string {
  const fy = (L + 16) / 116;
  const inv = (t: number) => (t ** 3 > 216 / 24389 ? t ** 3 : (116 * t - 16) / (24389 / 27));
  const [x, y, z] = [inv(fy + A / 500) * D50[0], inv(fy), inv(fy - B / 200) * D50[2]];
  return `#${[
    3.1338561 * x - 1.6168667 * y - 0.4906146 * z,
    -0.9787684 * x + 1.9161415 * y + 0.033454 * z,
    0.0719453 * x - 0.2289914 * y + 1.4052427 * z,
  ]
    .map((c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
    .map((c) =>
      Math.round(Math.min(1, Math.max(0, c)) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** The plan header bed's floor over the plan's `floor`: that floor stepped toward
 * --bed-floor by --header-bed-mix (styles/tokens.css), mixed in lab as the sheet mixes it. */
function headerBedFloor(
  floor: "--paper" | "--paper-sunk",
  theme: (typeof THEMES)[BuiltinThemeId],
): string {
  const pct = Number(/--header-bed-mix:\s*(\d+)%/.exec(readAppCss())?.[1]) / 100;
  const [p, q] = [hexToLab50(theme.tokens[floor]), hexToLab50(derived("--bed-floor", theme))];
  return lab50ToHex(p.map((v, i) => v * (1 - pct) + q[i]! * pct) as Lab);
}

/** A colour as the sheet derives it for a theme's scheme: a palette token, or a
 * derived-tier color-mix(in lab, A, B N%) whose inputs are palette tokens, black or other
 * derived tokens, resolved through each other. Mixed in lab and rounded once, as the browser
 * paints it, rather than in banded()'s sRGB: a hover step sits close to its floor, and sRGB
 * misreads a dark step by up to a third. */
function derived(name: string, theme: (typeof THEMES)[BuiltinThemeId]): string {
  const decls = schemeDecls(theme.scheme);
  const tokens = theme.tokens as Record<string, string>;
  const resolve = (ref: string): Lab => {
    if (ref === "black") return [0, 0, 0];
    if (ref === "white") return [100, 0, 0];
    const token = /^var\((--[\w-]+)\)$/.exec(ref)?.[1] ?? ref;
    if (tokens[token] !== undefined) return hexToLab50(tokens[token]);
    const value = decls[token] ?? "";
    const mix = /^color-mix\(in lab, (.+), (\S+) (\d+)%\)$/.exec(value);
    if (mix !== null) {
      const [p, q, pct] = [resolve(mix[1]!), resolve(mix[2]!), Number(mix[3]) / 100];
      return p.map((v, i) => v * (1 - pct) + q[i]! * pct) as Lab;
    }
    if (value.startsWith("var(")) return resolve(value);
    throw new Error(`can't resolve ${token}: ${value || "undeclared"}`);
  };
  return lab50ToHex(resolve(name));
}

const themeEntries = () =>
  Object.entries(THEMES) as [BuiltinThemeId, (typeof THEMES)[BuiltinThemeId]][];

/** A color's CIELAB coordinates (D65), so "can a reader tell these two apart" weighs
 * lightness alongside hue, as the eye does. */
function lab(hex: string): [number, number, number] {
  const linear = channels(hex).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  const [r, g, b] = linear as [number, number, number];
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
  const fx = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
  const fy = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const fz = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** The CIE76 distance between two colors. */
function deltaE(a: string, b: string): number {
  const [p, q] = [lab(a), lab(b)];
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

/** The shorter way round the hue circle between two colors, in degrees. */
function hueGap(a: string, b: string): number {
  const gap = Math.abs(hue(a) - hue(b));
  return Math.min(gap, 360 - gap);
}

/** A translucent token composited over `ground`, as the browser paints it. */
function over(fg: string, ground: string): string {
  const alpha = /^#[0-9a-f]{6}([0-9a-f]{2})$/i.exec(fg)?.[1];
  return banded(ground, fg.slice(0, 7), alpha === undefined ? 1 : Number.parseInt(alpha, 16) / 255);
}

type Theme = (typeof THEMES)[BuiltinThemeId];

/** What the plan's text lies on: paper, and a code or table card's floor. */
const planFloors = (theme: Theme) => [
  theme.tokens["--paper"],
  theme.tokens["--paper-sunk"],
  derived("--table-floor", theme),
];

/** The rows a search match lies on: each floor, bare and under each chip. */
function matchRows(theme: Theme): string[] {
  const chips = [
    "--chip-bold",
    "--chip-italic",
    "--chip-code",
    "--chip-link",
    "--chip-ref",
  ] as const;
  return planFloors(theme).flatMap((row) => [
    row,
    ...chips.map((chip) => over(theme.tokens[chip], row)),
  ]);
}

type GlassState = readonly [name: string, glass: (color: string) => string];

/** How much `--ink` the clear glass lays over the plan, 0–1, from the sheet's --glass-tint. */
function glassTint(scheme: Scheme): number {
  const tint = /var\(--ink\) (\d+)%, transparent/.exec(schemeDecls(scheme)["--glass-tint"] ?? "");
  return Number(tint?.[1]) / 100;
}

/** How a colour reads under the glass over the plan's lines, which tints the text and its
 * ground alike: nowhere near it, under the clear pane, and under the held one. */
function glassStates(
  theme: Theme,
): readonly [bare: GlassState, clear: GlassState, held: GlassState] {
  const pct = glassTint(theme.scheme);
  return [
    ["bare", (color) => color],
    ["clear", (color) => banded(color, theme.tokens["--ink"], pct)],
    ["held", (color) => over(theme.tokens["--accent-wash"], color)],
  ];
}

/** A neutral key's label: --ink-soft stepped toward --ink by app.css's --cap-label. */
function capLabelInk(tokens: Record<string, string>): string {
  const step = /--cap-label:\s*color-mix\(in lab, var\(--ink-soft\), var\(--ink\) (\d+)%\)/.exec(
    readAppCss(),
  )?.[1];
  if (step === undefined) throw new Error("--cap-label's step not found in app.css");
  return banded(tokens["--ink-soft"] ?? "", tokens["--ink"] ?? "", Number(step) / 100);
}

/** Holds each `[name, ink, ground]` at AA with the --chip-code tint laid over its ground. */
function expectAaUnderCodeChip(
  id: string,
  chip: string,
  pairs: [name: string, ink: string, ground: string][],
): void {
  for (const [name, ink, ground] of pairs) {
    expect(
      contrast(ink, over(chip, ground)),
      `${id} ${name} under --chip-code`,
    ).toBeGreaterThanOrEqual(4.5);
  }
}

describe("THEMES", () => {
  test("THEME_IDS lists caret's palettes first, then each vendor family", () => {
    expect(THEME_IDS).toEqual([
      "caret-dark",
      "caret-light",
      "catppuccin-latte",
      "catppuccin-frappe",
      "catppuccin-macchiato",
      "catppuccin-mocha",
      "dracula",
      "github-light",
      "github-dark",
      "dawnfox",
      "duskfox",
    ]);
  });

  test("the daemon's built-in id list matches THEME_IDS", () => {
    expect(new Set(BUILTIN_THEME_IDS)).toEqual(new Set(THEME_IDS));
    expect(BUILTIN_THEME_IDS.length).toBe(THEME_IDS.length);
  });

  test("every theme carries a human label and a scheme matching its id", () => {
    expect(THEMES["caret-dark"].label).toBe("caret dark");
    expect(THEMES["caret-dark"].scheme).toBe("dark");
    expect(THEMES["caret-light"].label).toBe("caret light");
    expect(THEMES["caret-light"].scheme).toBe("light");
  });

  test("both themes define an identical token key set", () => {
    const dark = Object.keys(THEMES["caret-dark"].tokens).sort();
    const light = Object.keys(THEMES["caret-light"].tokens).sort();
    expect(light).toEqual(dark);
  });

  test("light and dark do not collapse to the same values", () => {
    expect(THEMES["caret-light"].tokens["--paper"]).not.toBe(
      THEMES["caret-dark"].tokens["--paper"],
    );
  });

  // EXC-776: the light theme's neutral surfaces, ink, and rules must lean warm
  // (brown-ish), a sibling to caret-dark, rather than a cool pure grey. A pure grey
  // has R === B; warm means R > B. Only the neutral tokens are held to this — the
  // accent and semantic hues carry their own color on purpose. The alpha rule/mark
  // tokens are `#rrggbbaa`, so the alpha tail is optional.
  test("caret-light neutral greys lean warm (red channel exceeds blue)", () => {
    const NEUTRALS: ColorToken[] = [
      "--paper",
      "--paper-raised",
      "--paper-sunk",
      "--ink",
      "--ink-soft",
      "--ink-faint",
      "--rule",
      "--rule-strong",
      "--mark-orphan",
      "--chip-bold",
      "--chip-italic",
      "--chip-code",
    ];
    const tokens = THEMES["caret-light"].tokens;
    for (const token of NEUTRALS) {
      const hex = tokens[token];
      const rgb = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i.exec(hex);
      expect(rgb, `${token} should be #rrggbb or #rrggbbaa, got ${hex}`).not.toBeNull();
      const [, r, , b] = rgb!;
      expect(
        Number.parseInt(r!, 16),
        `${token} (${hex}) red channel must exceed blue (warm, not cool)`,
      ).toBeGreaterThan(Number.parseInt(b!, 16));
    }
  });

  // Neither caret palette has a CSS mirror — app.css's first-paint block is emitted
  // from this record — so each pins its whole token set directly, and nothing else
  // in the repo pins their decided colors. The eleven derived values come out of the
  // recipe's hue fallbacks; the thirteen decided ones are read from the palette in
  // themes/caret-{dark,light}.json, so this pin is what catches a slip in the file or the
  // recipe. The three hue overrides are subsumed: each rides a hue that is NOT the
  // token it would otherwise default to — the rules ride bone in dark and a warmer
  // umber than the ink in light, the accent wash an ember that is not --accent, the
  // marks a lighter amber than the wash's — so a dropped or mis-cascaded override
  // surfaces as a changed byte rather than a subtly-off hairline.
  test("caret-dark's full token set", () => {
    expect(THEMES["caret-dark"].tokens).toEqual({
      "--paper": "#0a0806",
      "--paper-raised": "#15110d",
      "--paper-sunk": "#100d0a",
      "--ink": "#f7f2ea",
      "--ink-soft": "#bcb0a1",
      "--ink-faint": "#918576",
      "--rule": "#f2e7d51a",
      "--rule-strong": "#f2e7d529",
      "--accent": "#ff8f3d",
      "--accent-bright": "#ffb277",
      "--accent-wash": "#f2842f29",
      "--accent-ink": "#0a0806",
      "--mark": "#ffa64d2e",
      "--mark-match": "#ffa64d5c",
      "--mark-match-ink": "#fcfaf7",
      "--mark-active": "#ffa64d",
      "--mark-active-ink": "#0a0806",
      "--mark-orphan": "#9a8c7e29",
      "--chip-bold": "#f7f2ea24",
      "--chip-italic": "#bcb0a124",
      "--chip-code": "#9a8c7e24",
      "--chip-link": "#f56f8e24",
      "--chip-ref": "#4ed05624",
      "--chip-skill": "#6ec4e424",
      "--ok": "#4ed056",
      "--danger": "#f65a6f",
      "--attention": "#3fbda9",
      "--shadow-card": "0 1px 2px #00000066, 0 10px 30px #00000080",
    });
  });

  test("caret-light's full token set", () => {
    expect(THEMES["caret-light"].tokens).toEqual({
      "--paper": "#fefcf8",
      "--paper-raised": "#fffefc",
      "--paper-sunk": "#faf6ec",
      "--ink": "#191310",
      "--ink-soft": "#544b43",
      "--ink-faint": "#786f65",
      "--rule": "#2a20181a",
      "--rule-strong": "#2a201829",
      "--accent": "#c2490d",
      "--accent-bright": "#9f3c0b",
      "--accent-wash": "#e07a2e1f",
      "--accent-ink": "#fff6ec",
      "--mark": "#e8882e24",
      "--mark-match": "#e8882e5c",
      "--mark-match-ink": "#191310",
      "--mark-active": "#e8882e",
      "--mark-active-ink": "#191310",
      "--mark-orphan": "#7a6f6329",
      "--chip-bold": "#1913101c",
      "--chip-italic": "#544b431c",
      "--chip-code": "#7a6f631c",
      "--chip-link": "#ab1f431c",
      "--chip-ref": "#1d802a1c",
      "--chip-skill": "#145d8f1c",
      "--ok": "#1d802a",
      "--danger": "#c11f30",
      "--attention": "#0a5f57",
      "--shadow-card": "0 1px 2px #0000000f, 0 8px 24px #00000014",
    });
  });
});

// caret's own theme files' colors — the palette the thirteen decided tokens
// are read from, and the syntax roles caret's shiki themes spend. The token colors
// are already covered by the two full-token pins above and by the registry-wide
// invariants below; what those cannot reach is the syntax half, which never becomes a
// ColorToken and so never renders on a surface the other tests measure.
const CARET_RECORDS = [
  ["caret-dark", await themeFileColors("caret-dark.json")],
  ["caret-light", await themeFileColors("caret-light.json")],
] as const;
const SYNTAX_ROLES = Object.keys(ROLE_SCOPES) as SyntaxRole[];

describe("caret's theme file colors", () => {
  // The syntax hues render on --paper-sunk (the code body and the diff surface), which
  // is neither of the two chrome surfaces the ink-ramp floors are measured against — in
  // caret-dark it sits between them, in caret-light below both. So they get their own
  // floor on their own surface: WCAG AA, except the hues that recede on purpose, held to
  // the large-text floor instead. The exception list is named here rather than inferred,
  // so widening it is a visible decision.
  const RECESSIVE: SyntaxRole[] = ["comment"];

  test("clears caret's contrast floors for every syntax role, on --paper-sunk", () => {
    for (const [id, record] of CARET_RECORDS) {
      for (const role of SYNTAX_ROLES) {
        const ratio = contrast(record[role], record.sunk);
        if (RECESSIVE.includes(role)) {
          expect(ratio, `${id} ${role} on sunk (recessive)`).toBeGreaterThan(3);
        } else {
          expect(ratio, `${id} ${role} on sunk`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  // The registry-wide ink-ramp test holds --ink-faint to 3:1 so a vendor palette's own
  // metadata grey ships as drawn. caret's two palettes hold every text colour to 4.5:1,
  // and the bright accent too: it colours link hovers and code, and the primary action's
  // label sits on it on hover.
  test("clears the text floor for faint ink and both accents, on every surface", () => {
    for (const [id] of CARET_RECORDS) {
      const tokens = THEMES[id].tokens;
      for (const surface of ["--paper", "--paper-raised", "--paper-sunk"] as const) {
        for (const fg of ["--ink-faint", "--accent", "--accent-bright"] as const) {
          expect(
            contrast(tokens[fg], tokens[surface]),
            `${id} ${fg} on ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(
        contrast(tokens["--accent-ink"], tokens["--accent-bright"]),
        `${id} --accent-ink on --accent-bright`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// Registry-wide invariants: these run over every palette rather than the two named
// ones, so a theme added later is held to caret's structure — surface ordering, a
// legible ink ramp, and the shape the shiki resolver needs — the moment it lands.
describe("every theme", () => {
  test("keys itself by its own id and carries a label", () => {
    for (const [id, theme] of themeEntries()) {
      expect(theme.id, id).toBe(id);
      expect(theme.label.length, id).toBeGreaterThan(0);
    }
  });

  test("derives each palette's match colours under the clear glass the sheet paints", () => {
    for (const scheme of ["dark", "light"] as const) {
      expect(GLASS_TINT[scheme], scheme).toBe(glassTint(scheme));
    }
  });

  test("holds body text to 4.5:1 under the glass, clear and held, on each floor of the plan", () => {
    for (const [id, theme] of themeEntries()) {
      for (const floor of planFloors(theme)) {
        for (const [state, glass] of glassStates(theme)) {
          expect(
            contrast(glass(theme.tokens["--ink"]), glass(floor)),
            `${id} ${state} on ${floor}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  test("holds the current search match's text to 4.5:1 under the glass", () => {
    for (const [id, theme] of themeEntries()) {
      const { "--mark-active": mark, "--mark-active-ink": ink } = theme.tokens;
      for (const [state, glass] of glassStates(theme)) {
        expect(contrast(glass(ink), glass(mark)), `${id} ${state}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  // The source view sets a match's text over the match's wash on any floor of the plan, under
  // any chip, or on a table header's lit pad, strongest at its top.
  test("holds every other search match's text to 4.5:1 wherever the source view sets it, and under the clear glass", () => {
    for (const [id, theme] of themeEntries()) {
      const { "--mark-match-ink": ink, "--mark-match": match } = theme.tokens;
      const [bare, clear] = glassStates(theme);
      const headers = [derived("--body", theme), derived("--pad-top", theme)];
      for (const [[state, glass], grounds] of [
        [bare, [...matchRows(theme), ...headers]],
        [clear, matchRows(theme)],
      ] as const) {
        for (const ground of grounds) {
          expect(
            contrast(glass(ink), glass(over(match, ground))),
            `${id} ${state} on ${ground}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  // White text can go no further, and a wash dark enough for it would sink into its line.
  test("holds every other search match's text to 4.5:1 under held glass, or near it on a chip in white", () => {
    for (const [id, theme] of themeEntries()) {
      const { "--mark-match-ink": ink, "--mark-match": match } = theme.tokens;
      const [, , [, held]] = glassStates(theme);
      const floors: string[] = planFloors(theme);
      for (const ground of matchRows(theme)) {
        const onChip = !floors.includes(ground);
        expect(
          contrast(held(ink), held(over(match, ground))),
          `${id} on ${ground}`,
        ).toBeGreaterThanOrEqual(onChip && ink === "#ffffff" ? 4.25 : 4.5);
      }
    }
  });

  test("covers caret-dark's full token set", () => {
    const reference = Object.keys(THEMES["caret-dark"].tokens).sort();
    for (const [id, theme] of themeEntries()) {
      expect(Object.keys(theme.tokens).sort(), id).toEqual(reference);
    }
  });

  test("paints surfaces its declared scheme agrees with", () => {
    for (const [id, theme] of themeEntries()) {
      const paper = luminance(theme.tokens["--paper"]);
      const ink = luminance(theme.tokens["--ink"]);
      if (theme.scheme === "dark") expect(paper, id).toBeLessThan(ink);
      else expect(paper, id).toBeGreaterThan(ink);
    }
  });

  // --paper-raised is what lifts off the page: cards, dialogs, dropdowns, the plan
  // pane. It is the lightest of the three surfaces in either scheme. Where --paper
  // and --paper-sunk sit relative to each other is the palette's own call — caret-dark
  // lifts its sunk surface above the page because the page is nearly black, while
  // GitHub Dark recesses it below — so only the raised relation is pinned.
  test("keeps --paper-raised as the lightest surface", () => {
    for (const [id, theme] of themeEntries()) {
      const raised = luminance(theme.tokens["--paper-raised"]);
      expect(raised, `${id} --paper-raised vs --paper`).toBeGreaterThan(
        luminance(theme.tokens["--paper"]),
      );
      expect(raised, `${id} --paper-raised vs --paper-sunk`).toBeGreaterThan(
        luminance(theme.tokens["--paper-sunk"]),
      );
    }
  });

  // The ink ramp is body copy, secondary copy, and metadata — WCAG AA for the first
  // two, the large-text floor for the faintest. It is held to those floors on BOTH
  // chrome surfaces it actually renders on: the page and the raised surface every
  // dialog, dropdown, and card sits on (--card / --popover / --secondary all bridge
  // to --paper-raised). Measuring the page alone flatters a dark palette, whose page
  // is its darkest surface — and lets a flavor ship sub-AA settings rows.
  test("clears caret's contrast floors for the ink ramp, on every surface it renders on", () => {
    for (const [id, theme] of themeEntries()) {
      for (const surface of ["--paper", "--paper-raised"] as const) {
        const bg = theme.tokens[surface];
        expect(
          contrast(theme.tokens["--ink"], bg),
          `${id} --ink on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(theme.tokens["--ink-soft"], bg),
          `${id} --ink-soft on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(theme.tokens["--ink-faint"], bg),
          `${id} --ink-faint on ${surface}`,
        ).toBeGreaterThan(3);
      }
    }
  });

  // The plan header lies in a bed whose floor is the plan's own, --paper over the preview
  // and --paper-sunk over the source view and the compare diff, stepped toward --bed-floor.
  // Its quiet text — the closed search hint, the find row's count and key hints — is
  // --ink-soft there.
  test("keeps the plan header's quiet text at AA on its bed's floor over both of the plan's", () => {
    for (const [id, theme] of themeEntries()) {
      for (const floor of ["--paper", "--paper-sunk"] as const) {
        expect(
          contrast(theme.tokens["--ink-soft"], headerBedFloor(floor, theme)),
          `${id} --ink-soft on the bed over ${floor}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  // The outline column lies in a bed on the window's body, floored with --bed-floor. Its
  // quiet text — the Outline key, the deeper levels, and while comparing the sections that
  // did not change — takes a neutral key's label ink, --ink-soft stepped toward --ink
  // (PlanToc.svelte).
  test("keeps the outline's quiet text at AA on its bed's floor", () => {
    const step = /--toc-quiet:\s*color-mix\(in lab, var\(--ink-soft\), var\(--ink\) (\d+)%\)/.exec(
      readFileSync(join(import.meta.dir, "../components/PlanToc.svelte"), "utf8"),
    )?.[1];
    expect(step).toBeDefined();
    for (const [id, theme] of themeEntries()) {
      const quiet = banded(theme.tokens["--ink-soft"], theme.tokens["--ink"], Number(step) / 100);
      expect(
        contrast(quiet, derived("--bed-floor", theme)),
        `${id} quiet outline ink on --bed-floor`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  // The file preview's close circle (EXC-1067) is a graphical object required to
  // understand the content in WCAG 1.4.11's own sense: it is a disc with its glyph
  // held back until hover, so its SHAPE and its fill are the whole control and 3:1
  // is the floor that binds. It renders on the preview panel's --paper, and it is
  // the one place the chrome spends --danger on something that is not a semantic
  // (docs/agents/svelte-rules.md § CSS-token discipline records the carve-out). A
  // palette whose red goes muddy against its page fails here rather than shipping a
  // close control a reader cannot find.
  test("keeps the preview's close circle findable on every palette", () => {
    for (const [id, theme] of themeEntries()) {
      expect(
        contrast(theme.tokens["--danger"], theme.tokens["--paper"]),
        `${id} --danger on --paper`,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  // EXC-863 subdues a quoted line by fading its tokens with `opacity`, which no other
  // assertion in this file can see: opacity composites at paint time, so the ramp above
  // still measures the same solid tokens while what the reader gets is lighter. Quoted
  // prose is body copy — it is the plan text a reviewer is reading — so it is held to the
  // same AA floor as `--ink` itself, on the surface it actually renders on (the diff
  // surface binds --diffs-bg to --paper-sunk, styles/diffview.css).
  //
  // This is the constraint that sets QUOTE_SUBDUE, and it binds unevenly: `--ink` on sunk
  // has least headroom on catppuccin-latte (docs/agents/svelte-rules.md § CSS-token
  // discipline), so the fade a roomy palette could carry would push latte under. Adding a palette
  // with a compressed ink ramp fails HERE, which is the point — the alternative is
  // discovering it as unreadable quoted text in that flavor.
  test("keeps a subdued blockquote's ink at AA on every palette", () => {
    // What `opacity: QUOTE_SUBDUE` on a token composites to: the ink mixed toward the
    // surface behind it, in sRGB, which is how the browser composites an opacity group.
    const faded = (fg: string, bg: string): string => {
      const [fr, fg_, fb] = channels(fg);
      const [br, bg_, bb] = channels(bg);
      const mix = (f: number, b: number) => f * QUOTE_SUBDUE + b * (1 - QUOTE_SUBDUE);
      return `#${[mix(fr, br), mix(fg_, bg_), mix(fb, bb)]
        .map((c) =>
          Math.round(c * 255)
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")}`;
    };
    for (const [id, theme] of themeEntries()) {
      const sunk = theme.tokens["--paper-sunk"];
      expect(
        contrast(faded(theme.tokens["--ink"], sunk), sunk),
        `${id} quoted --ink on --paper-sunk`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  // The plan view's REPLACEMENT markers: every decoration that takes its source character
  // to transparent and draws in the column it vacated. Nothing legible survives beside one,
  // so each is the only thing carrying what its marker used to say — which is precisely
  // WCAG 1.4.11's test for a graphical object required to understand the content, and puts
  // all three under its 3:1 floor. The ink-ramp case above cannot speak to them: it measures
  // --paper and --paper-raised, the two CHROME surfaces, while a marker renders on the diff
  // surface (--diffs-bg is --paper-sunk, styles/diffview.css), bare or under the glass.
  //
  // That gap is why every member spends --ink-soft and not the --ink-faint markers take
  // generally. Falsifiable, and it really does bite: swap MARKER_INK to "--ink-faint" and
  // this reds with no glass over it, catppuccin-latte at 2.99.
  // docs/agents/svelte-rules.md § CSS-token discipline carries the full ranges.
  //
  // The membership is closed by a rule rather than by inspection: a marker whose glyph
  // SURVIVES is supplementary and stays on --ink-faint (the fence markers, the ** / _
  // emphasis markers, an ordered item's number), and only a replaced marker appears here.
  // Two of the family are measured separately, one test down each, because neither paints
  // its token neat: the thematic break's can carry an alpha suffix that has to composite
  // first, and a table's rules soften theirs toward the surface, so measuring the token
  // would measure a color the sheet never paints.
  //
  // One assertion rather than one per member: all three draw in the same token. Which
  // SELECTORS spend it is coreStyles.test.ts's job. Neither file can catch a SEVENTH
  // replacement marker shipped on --ink-faint; that gap is real and named here rather
  // than papered over.
  /** Assert `paintOn(theme, ground)` clears the 3:1 non-text floor against the diff
   * surface, bare and under the glass, on every palette. */
  function expectAboveNonTextFloor(
    paintOn: (theme: (typeof THEMES)[BuiltinThemeId], ground: string) => string,
    label: string,
  ): void {
    for (const [id, theme] of themeEntries()) {
      const sunk = theme.tokens["--paper-sunk"];
      for (const [state, glass] of glassStates(theme)) {
        expect(
          contrast(glass(paintOn(theme, sunk)), glass(sunk)),
          `${id} ${label} on --paper-sunk, ${state}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  }

  test("keeps every replacement marker above the non-text floor on every palette", () => {
    const MARKER_INK = "--ink-soft" as const;
    expectAboveNonTextFloor(
      (theme) => theme.tokens[MARKER_INK],
      `replacement marker ${MARKER_INK}`,
    );
  });

  // EXC-862 draws a thematic break as a full-width hairline and takes the source glyphs
  // to transparent, so the LINE is the only thing carrying "a section break sits here" —
  // no legible marker survives beside it to argue the decoration is ornamental. That is
  // what puts it under the same 3:1 non-text floor as the replacement family above rather
  // than among the faint supplementary markers, and on the same surface: the diff body is
  // --paper-sunk (styles/diffview.css), bare or under the glass.
  //
  // Both tokens a divider suggests first fail there, which is the whole reason this case
  // exists. --rule and --rule-strong are 10% and 16% ink; composited over these grounds
  // they sit barely above the 1.05 this epic treats as indistinguishable, so the line
  // renders as nothing at all. --ink-faint, the marker ink, misses the floor on the
  // lightest palettes (docs/agents/svelte-rules.md § CSS-token discipline). Swap RULE_INK
  // to any of the three and this reds naming the palette.
  test("keeps the thematic-break rule above the non-text floor on every palette", () => {
    const RULE_INK = "--ink-soft" as const;
    // What the line PAINTS, not what its token names. channels() drops an alpha suffix
    // on purpose — a wash and its hue are one color for the angle tests — but a
    // translucent paint's contrast is the contrast of what lands on the ground, so it is
    // composited first. An opaque token passes through unchanged, which is why the
    // assertion can be written once for any candidate.
    expectAboveNonTextFloor(
      (theme, ground) => over(theme.tokens[RULE_INK], ground),
      `thematic-break rule ${RULE_INK}`,
    );
  });

  // A table's body rows sit in a pane sunk into a bezel of the window's --body, and the
  // header labels ride the bezel's top rail. Both are text, so both hold AA.
  test("keeps table body text at AA on the sunk pane's floor", () => {
    for (const [id, theme] of themeEntries()) {
      const floor = derived("--table-floor", theme);
      expect(
        contrast(theme.tokens["--ink"], floor),
        `${id} table --ink on --table-floor`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("keeps a table header at AA on the bezel's rail", () => {
    for (const [id, theme] of themeEntries()) {
      expect(
        contrast(derived("--table-head-ink", theme), derived("--body", theme)),
        `${id} table header --table-head-ink on --body`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  // A neutral key's label is --ink-soft stepped toward --ink (styles/atoms.css), on the
  // neutral face; hovered or pressed, it is --ink on that state's face, as is a crumb's or a
  // latched row's under the cursor.
  test("keeps a neutral key's label at AA on its face, hovered and pressed", () => {
    for (const [id, theme] of themeEntries()) {
      const tokens = theme.tokens;
      const label = capLabelInk(tokens);
      expect(
        contrast(label, derived("--neutral-face", theme)),
        `${id} key label on --neutral-face`,
      ).toBeGreaterThanOrEqual(4.5);
      for (const face of [
        "--neutral-face-hover",
        "--neutral-face-down",
        "--neutral-face-bed-down",
        "--crumb-face-hover",
        "--neutral-face-latched-hover",
      ]) {
        expect(
          contrast(tokens["--ink"], derived(face, theme)),
          `${id} --ink on ${face}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  // The review switcher lays a --chip-code tint under a title's code span, on every ground
  // the title sits on: the trigger key resting and hovered, the single-review label on the
  // page, and a dropdown row resting and highlighted.
  test("keeps a code span in the review title at AA under the code chip", () => {
    for (const [id, theme] of themeEntries()) {
      const tokens = theme.tokens;
      expectAaUnderCodeChip(id, tokens["--chip-code"], [
        ["trigger label on --neutral-face", capLabelInk(tokens), derived("--neutral-face", theme)],
        ["--ink on --neutral-face-hover", tokens["--ink"], derived("--neutral-face-hover", theme)],
        ["--ink on --paper", tokens["--ink"], tokens["--paper"]],
        ["--ink on --paper-raised", tokens["--ink"], tokens["--paper-raised"]],
      ]);
    }
  });

  // The plan's breadcrumbs lay the same chip under a heading's code span.
  test("keeps a code span in a breadcrumb or its menu rows at AA under the code chip", () => {
    for (const [id, theme] of themeEntries()) {
      const tokens = theme.tokens;
      const pairs: [string, string, string][] = [];
      for (const floor of ["--paper", "--paper-sunk"] as const) {
        const bed = headerBedFloor(floor, theme);
        pairs.push([`a resting crumb over ${floor}`, tokens["--ink-soft"], bed]);
        pairs.push([`the current crumb over ${floor}`, tokens["--ink"], bed]);
      }
      pairs.push(
        ["a resting row", tokens["--ink"], tokens["--paper-raised"]],
        ["a risen row", tokens["--ink"], derived("--neutral-face-hover", theme)],
        ["a latched row", tokens["--ink"], derived("--neutral-face-down", theme)],
      );
      expectAaUnderCodeChip(id, tokens["--chip-code"], pairs);
    }
  });

  // A palette listed here misses AA and is held at its measured figure instead, so a
  // regression still reds; once it reaches 4.5 the entry is stale and reds too.
  const RISEN_CRUMB_FLOORS: Partial<Record<BuiltinThemeId, number>> = { "catppuccin-frappe": 4.2 };
  test("keeps a code span in a risen crumb at its floor under the code chip", () => {
    for (const [id, theme] of themeEntries()) {
      const tokens = theme.tokens;
      const ratio = contrast(
        tokens["--ink"],
        over(tokens["--chip-code"], derived("--crumb-face-hover", theme)),
      );
      const floor = RISEN_CRUMB_FLOORS[id];
      expect(ratio, `${id} a risen crumb under --chip-code`).toBeGreaterThanOrEqual(floor ?? 4.5);
      if (floor !== undefined) expect(ratio, `${id} exemption is stale`).toBeLessThan(4.5);
    }
  });

  // Focus draws no ring and looks exactly like hover, so a hover face is the only place a
  // keyboard user sees where focus went. Each has to read apart from the face or ground it
  // leaves by FOUND in CIE76, about twice the step a reader can just tell apart. GLANCE
  // would be the target, but in the lowest-contrast palettes the --ink label falls under
  // 4.5:1 on any face that far off.
  const FOUND = 4.5;
  const HOVER_STEPS: [string, string, string][] = [
    ["a neutral key or segment", "--neutral-face", "--neutral-face-hover"],
    ["a chosen key, segment or row", "--neutral-face-down", "--neutral-face-hover"],
    ["a chosen key or segment on a floored bed", "--neutral-face-bed-down", "--neutral-face-hover"],
    ["a latched row or toggle", "--neutral-face-latched", "--neutral-face-latched-hover"],
    ["a row in a menu, listbox or panel", "--paper-raised", "--neutral-face-hover"],
    ["a row in the settings nav", "--group-floor", "--neutral-face-hover"],
    ["a row in the outline column's bed", "--bed-floor", "--neutral-face-hover"],
    ["an accent key or the gutter +", "--accent", "--accent-face-hover"],
    ["a danger key", "--danger-face", "--danger-face-hover"],
    ["the preview's close key", "--danger", "--danger-face-hover"],
    ["a switch's knob", "--knob-face", "--knob-face-hover"],
  ];
  test("moves every hover face a findable step off its rest", () => {
    for (const [id, theme] of themeEntries()) {
      for (const [what, rest, hover] of HOVER_STEPS) {
        expect(
          deltaE(derived(rest, theme), derived(hover, theme)),
          `${id} ${what}`,
        ).toBeGreaterThanOrEqual(FOUND);
      }
    }
  });
  test("moves a crumb's hover face a findable step off the plan header's bed", () => {
    for (const [id, theme] of themeEntries()) {
      for (const floor of ["--paper", "--paper-sunk"] as const) {
        expect(
          deltaE(headerBedFloor(floor, theme), derived("--crumb-face-hover", theme)),
          `${id} a crumb over ${floor}`,
        ).toBeGreaterThanOrEqual(FOUND);
      }
    }
  });
  // A key standing on a floored bed (the plan header's, the outline column's head) has no
  // floor of its own round it. A dark key lifts toward ink, so a chosen one must read lighter
  // than the brightest of those floors, --bed-floor, or it reads as a hole.
  test("keeps a dark key chosen on a floored bed lighter than the bed's floor", () => {
    for (const [id, theme] of themeEntries().filter(([, t]) => t.scheme === "dark")) {
      const [face, floor] = [
        derived("--neutral-face-bed-down", theme),
        derived("--bed-floor", theme),
      ];
      expect(lab(face)[0], id).toBeGreaterThan(lab(floor)[0]);
    }
  });
  // The plan header's Search entry lies in a text field's cut, and its hover is the ghost
  // controls': the field's floor under --ink-wash, a tint of ink the browser composites.
  test("moves the Search entry's washed hover a findable step off its field's floor", () => {
    for (const [id, theme] of themeEntries()) {
      const pct = Number(/(\d+)%/.exec(schemeDecls(theme.scheme)["--ink-wash"] ?? "")?.[1]);
      const floor = derived("--field-floor", theme);
      expect(
        deltaE(floor, banded(floor, theme.tokens["--ink"], pct / 100)),
        id,
      ).toBeGreaterThanOrEqual(FOUND);
    }
  });
  // On light paper a hover face darkens, so a step past what FOUND needs reads as a stain
  // rather than a key rising under the finger. Each light recipe is held at its tightest
  // palette; the neutral one's is a chosen key under the cursor.
  const LIGHT_RECIPES: [string, string, string][] = [
    ["the neutral hover", "--neutral-face-down", "--neutral-face-hover"],
    ["the latched hover", "--neutral-face-latched", "--neutral-face-latched-hover"],
    ["the accent hover", "--accent", "--accent-face-hover"],
    ["the danger hover", "--danger-face", "--danger-face-hover"],
    ["the knob's hover", "--knob-face", "--knob-face-hover"],
  ];
  test("steps each light hover face no further than FOUND needs", () => {
    const light = themeEntries().filter(([, theme]) => theme.scheme === "light");
    for (const [what, rest, hover] of LIGHT_RECIPES) {
      const tightest = Math.min(
        ...light.map(([, theme]) => deltaE(derived(rest, theme), derived(hover, theme))),
      );
      expect(tightest, what).toBeLessThan(FOUND + 1);
    }
  });
  // A press sinks the key it comes from. On light paper the hover face is the darker, so a
  // press that fell back to a lighter face would lighten the key under the finger.
  const PRESSES: [string, string, string][] = [
    ["a neutral key or row", "--neutral-face-hover", "--neutral-face-press"],
    ["an accent key", "--accent-face-hover", "--accent-face-press"],
    ["a danger key", "--danger-face-hover", "--danger-face-press"],
    ["a switch's knob", "--knob-face-hover", "--knob-face-down"],
  ];
  test("never lightens a light key as it is pressed", () => {
    for (const [id, theme] of themeEntries().filter(([, t]) => t.scheme === "light")) {
      for (const [what, hover, press] of PRESSES) {
        expect(luminance(derived(press, theme)), `${id} ${what}`).toBeLessThanOrEqual(
          luminance(derived(hover, theme)),
        );
      }
    }
  });
  /** The `--cap-*` declarations of the cap rule (styles/atoms.css) whose selector opens with
   * `cls` and which sets a label: the rule that paints that kind of key. */
  function capRule(cls: string): Record<string, string> {
    for (const block of readAppCss()
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("}")) {
      const [head = "", body = ""] = block.split("{");
      if (!new RegExp(`^\\${cls}(?![\\w-])`).test(head.trim()) || !body.includes("--cap-label")) {
        continue;
      }
      return Object.fromEntries(
        [...body.matchAll(/(--cap-[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]),
      );
    }
    throw new Error(`no cap rule for ${cls}`);
  }
  // A coloured key's label rides every face the key wears: at rest, under the pointer or the
  // keys, and pressed. Reject is a neutral key that wears a danger face only from its hover.
  test("keeps every coloured key's label at AA on each face it wears", () => {
    const WORN: [string, string][] = [
      ["--cap-label", "--cap-face"],
      ["--cap-label-hover", "--cap-face-hover"],
      ["--cap-label-hover", "--cap-face-down"],
      ["--cap-label-hover", "--cap-face-press"],
    ];
    for (const cls of [".cap-accent", ".cap-danger", ".cap-danger-hover"]) {
      const rule = capRule(cls);
      const pairs = WORN.filter(([label, face]) => rule[label] && rule[face]);
      expect(pairs.length, cls).toBeGreaterThan(2);
      for (const [id, theme] of themeEntries()) {
        for (const [label, face] of pairs) {
          expect(
            contrast(derived(rule[label]!, theme), derived(rule[face]!, theme)),
            `${id} ${cls} ${rule[label]} on ${rule[face]}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  // The hairline between body rows is a deliberately faint step off the pane floor: the
  // rows also read from their own spacing. What is pinned is that it stays visible and
  // lands at about the same weight on every palette.
  test("keeps a table's row hairline a faint, evenly-spread step off the pane floor", () => {
    const seen: number[] = [];
    for (const [id, theme] of themeEntries()) {
      const ratio = contrast(derived("--table-floor-rule", theme), derived("--table-floor", theme));
      seen.push(ratio);
      expect(ratio, `${id} --table-floor-rule on --table-floor`).toBeGreaterThan(1.03);
    }
    expect(Math.max(...seen)).toBeLessThan(1.45);
  });

  test("keeps every comment stamp's word at AA on its stamp", () => {
    for (const [id, theme] of themeEntries()) {
      const recipe = stampRecipe(theme.scheme);
      const tokens = theme.tokens as Record<string, string>;
      const toward = (c: string) => tokens[c] ?? c;
      const well = banded(tokens["--paper-raised"]!, toward(recipe.wellToward), recipe.well);
      // Accepted is settled, so its floor tints half as far.
      for (const [hue, settle] of [
        ["--attention", 1],
        ["--danger", 1],
        ["--ok", 0.5],
      ] as const) {
        const stamp = banded(well, tokens[hue]!, recipe.floor * settle);
        const word = banded(tokens[hue]!, toward(recipe.inkToward), recipe.ink);
        expect(contrast(word, stamp), `${id} ${hue}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(tokens["--ink-soft"]!, well), `${id} expired`).toBeGreaterThanOrEqual(4.5);
    }
  });

  // The waiting screen's key is lit from behind: its legend's amber and, in dark, its
  // hotter core are what show the ^ on the key's face, at rest, hovered and pressed. A
  // display-size glyph and a graphic both owe 3:1. Offline the key is disabled, which
  // 1.4.11 exempts, so its unlit legend is not held here.
  test("keeps the waiting key's lit legend above the non-text floor on each face it wears", () => {
    for (const [id, theme] of themeEntries()) {
      for (const face of ["--neutral-face", "--neutral-face-hover", "--neutral-face-press"]) {
        const ground = derived(face, theme);
        expect(
          contrast(theme.tokens["--accent"], ground),
          `${id} --accent on ${face}`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrast(derived("--lit-core", theme), ground),
          `${id} --lit-core on ${face}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  // The waiting screen's listening stamp sits in a pocket on the pane, whose floor is the
  // plain --well-floor (the bars' re-cut floor is not under it). Its word is text. Its LED
  // is a graphic carrying the connection state: a lens lit in its state's colour and
  // darkened at its rim (the .led atom), which stands off its pocket by whichever of the
  // two is further off it, the body on dark paper and the rim on light.
  test("keeps the waiting screen's listening stamp legible in its pocket", () => {
    const rimMix = Number(
      /\.led\s*\{[^}]*color-mix\(in lab, var\(--led\), black (\d+)%\)/.exec(readAppCss())?.[1],
    );
    expect(rimMix).toBeGreaterThan(0);
    const lens = (led: string, well: string) =>
      Math.max(
        contrast(led, well),
        contrast(lab50ToHex(hexToLab50(led).map((v) => v * (1 - rimMix / 100)) as Lab), well),
      );
    for (const [id, theme] of themeEntries()) {
      const recipe = stampRecipe(theme.scheme);
      const tokens = theme.tokens as Record<string, string>;
      const toward = (c: string) => tokens[c] ?? c;
      const well = derived("--well-floor", theme);
      const offline = banded(tokens["--danger"]!, toward(recipe.inkToward), recipe.ink);
      expect(contrast(tokens["--ink-soft"]!, well), `${id} listening`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(offline, well), `${id} offline`).toBeGreaterThanOrEqual(4.5);
      expect(lens(tokens["--ok"]!, well), `${id} live LED`).toBeGreaterThanOrEqual(3);
      expect(lens(tokens["--danger"]!, well), `${id} offline LED`).toBeGreaterThanOrEqual(3);
    }
  });

  test("tints an unsent comment's well and keeps its word and text at AA on it", () => {
    for (const [id, theme] of themeEntries()) {
      const recipe = stampRecipe(theme.scheme);
      expect(recipe.unsent, `${theme.scheme} --unsent-floor`).toBeGreaterThan(0);
      const tokens = theme.tokens as Record<string, string>;
      const toward = (c: string) => tokens[c] ?? c;
      const well = banded(tokens["--paper-raised"]!, toward(recipe.wellToward), recipe.well);
      const floor = banded(well, tokens["--attention"]!, recipe.unsent);
      const word = banded(tokens["--attention"]!, toward(recipe.inkToward), recipe.ink);
      expect(contrast(word, floor), `${id} word`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens["--ink-soft"]!, floor), `${id} text`).toBeGreaterThanOrEqual(4.5);
    }
  });

  // The plan header's Search entry and the find field's match count are --ink-soft on a
  // text field's floor.
  test("keeps quiet text at AA on a text field's floor", () => {
    for (const [id, theme] of themeEntries()) {
      const floor = derived("--field-floor", theme);
      expect(contrast(theme.tokens["--ink-soft"], floor), id).toBeGreaterThanOrEqual(4.5);
    }
  });

  // Settings recesses each section's rows into a group on --group-floor, so every row's
  // description sits on it.
  test("keeps a settings row's description at AA on its group", () => {
    for (const [id, theme] of themeEntries()) {
      const group = derived("--group-floor", theme);
      expect(contrast(theme.tokens["--ink-soft"], group), id).toBeGreaterThanOrEqual(4.5);
    }
  });

  // A text field draws no focus ring, so the edge it firms to on focus is its focus
  // indicator and has to stand off the field's floor.
  test("keeps a focused text field's edge above the non-text floor on its floor", () => {
    for (const [id, theme] of themeEntries()) {
      const edge = derived("--field-edge-focus", theme);
      expect(contrast(edge, derived("--field-floor", theme)), id).toBeGreaterThanOrEqual(3);
    }
  });

  // A switch's state is where its knob sits, so the knob has to stand off the channel it
  // rides in, off and on. Dark's knob is a light face. Light's is the raised paper, which
  // can't stand off a pale well, so its edge does the work and has to clear the face too.
  test("keeps a switch's knob above the non-text floor in its channel, off and on", () => {
    for (const [id, theme] of themeEntries()) {
      const face = derived("--knob-face", theme);
      const mark = theme.scheme === "dark" ? face : derived("--knob-edge", theme);
      for (const channel of ["--well-floor", "--switch-on"]) {
        expect(contrast(mark, derived(channel, theme)), `${id} ${channel}`).toBeGreaterThanOrEqual(
          3,
        );
      }
      if (theme.scheme === "light") {
        expect(contrast(mark, face), `${id} edge on face`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  // A splitter's grip (Splitter.svelte) is the switch's knob standing in the bare body
  // between two panes, risen under the pointer and pressed while held, so it has to stand
  // off the body in both states.
  test("keeps a splitter's grip above the non-text floor on the body, risen and held", () => {
    for (const [id, theme] of themeEntries()) {
      const body = derived("--body", theme);
      for (const face of ["--knob-face", "--knob-face-down"]) {
        const mark = theme.scheme === "dark" ? derived(face, theme) : derived("--knob-edge", theme);
        expect(contrast(mark, body), `${id} ${face}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  // The volume meter lights its pips in --ink-soft up to the level, so the lit run is the
  // value and has to stand off the unlit pips beside it.
  test("keeps the meter's lit pips above the non-text floor against its unlit ones", () => {
    for (const [id, theme] of themeEntries()) {
      const off = derived("--meter-off", theme);
      expect(contrast(theme.tokens["--ink-soft"], off), id).toBeGreaterThanOrEqual(3);
    }
  });

  test("keeps --accent-ink readable on --accent", () => {
    for (const [id, theme] of themeEntries()) {
      expect(
        contrast(theme.tokens["--accent-ink"], theme.tokens["--accent"]),
        `${id} --accent-ink on --accent`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  // shiki resolves token colors at highlight time and takes plain 6-digit hex; an
  // alpha suffix on any of these would reach the highlighter as an invalid color.
  // Only the tokens caret-theme.ts's appended markdown rules read reach shiki through
  // the tokens: every built-in's syntax and chrome colors come from its theme file,
  // which theme-file.test.ts validates as 6-digit hex.
  test("supplies alpha-free hex for the tokens shiki reads", () => {
    const shikiTokens: ColorToken[] = ["--ink-faint", "--ink-soft", "--accent"];
    for (const [id, theme] of themeEntries()) {
      for (const token of shikiTokens) {
        expect(theme.tokens[token], `${id} ${token}`).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
  });

  // The two chip tints that carry hue have to stay apart in EVERY palette, not just
  // caret's — a link and a resolved reference are the pair a reader tells apart by
  // color alone, and EXC-880 rests on that. Picking the source hues by eye is what
  // this catches: Catppuccin draws --chip-link's `lavender` and --attention's `blue`
  // eleven degrees apart, so the obvious "link rides accentBright, ref rides
  // attention" mapping collapses into one chip across four flavors while every
  // key-set and contrast test above still passes. 60 degrees is a wide floor
  // deliberately — among palettes that keep the default `chipRefHue`, the surviving
  // `accentBright` x `ok` pairing clears 76 in the tightest (github-light), so this
  // fires on a mapping mistake, not on a palette's taste. `accentBright` x `ok` is not
  // the only pairing that would clear it — `accent` x `ok` bottoms at 75 and `danger` x
  // `ok` at 97 — it is the one left once `accent` stays reserved for selection and
  // `danger` for semantics. Dawnfox's green sits 47 degrees from its link blue, one
  // reason it overrides `chipRefHue`.
  //
  // Only the hued pair is pinned. The three neutral chips are a lightness ramp, and
  // a vendor's own ink-to-inkSoft step decides how wide it is: bold and italic
  // composite within a 1.05 contrast ratio in most palettes. A floor
  // there would fail on those palettes' taste rather than on a mistake, and the
  // tint is not what separates those three anyway — EXC-867's weight, slant, and
  // mono family are.
  test("keeps the two hued chip tints at least 60 degrees apart", () => {
    for (const [id, theme] of themeEntries()) {
      const separation = Math.abs(
        hue(theme.tokens["--chip-link"]) - hue(theme.tokens["--chip-ref"]),
      );
      expect(
        Math.min(separation, 360 - separation),
        `${id} --chip-link vs --chip-ref`,
      ).toBeGreaterThanOrEqual(60);
    }
  });

  // The composer's own pair (EXC-1186). A feedback comment routinely carries both a
  // file chip and a skill chip in one sentence, and telling them apart at a glance is
  // the whole reason the second tint exists — so this is the same floor and the same
  // reasoning as the pin above, on the pairing that actually shares a surface.
  //
  // The recipe's default hue for --chip-skill is `attention`, which clears this in every
  // vendor palette (66 degrees at the tightest, dawnfox's yellow attention against its
  // pink chip-ref). caret's own two do NOT clear it that way — verdigris is about 46
  // degrees off carrot-top — so caret-{dark,light}.json set `chipSkillHue` to woad instead, and they land near
  // 72. Without that override this is the test that fails.
  //
  // caret's skill chip rides its syntax `type` hue; the theme files spell the two
  // separately, so this holds them together.
  test("gives caret's skill chip its syntax type hue", async () => {
    for (const name of ["caret-dark.json", "caret-light.json"]) {
      const file = await readThemeFile(name);
      expect(file.palette.chipSkillHue, name).toBe(file.syntax.type.color);
    }
  });

  // NOT pinned: --chip-skill against --chip-link. Catppuccin draws those about 15
  // degrees apart, and no surface renders both — a link chip is the rendered plan's,
  // a skill chip is the composer's.
  test("keeps the skill chip at least 60 degrees from the file chip", () => {
    for (const [id, theme] of themeEntries()) {
      const separation = Math.abs(
        hue(theme.tokens["--chip-skill"]) - hue(theme.tokens["--chip-ref"]),
      );
      expect(
        Math.min(separation, 360 - separation),
        `${id} --chip-skill vs --chip-ref`,
      ).toBeGreaterThanOrEqual(60);
    }
  });

  // The reference chip's OTHER load-bearing pair (EXC-880). A resolved reference rests in
  // --chip-ref and takes --accent-wash on hover, so "hover is a visible step up" depends
  // on those two being told apart. The step is carried almost entirely by hue: the alphas
  // are two percentage points apart
  // (ALPHA.chip vs ALPHA.wash in recipe.ts), so a palette whose accent drifted toward
  // --chip-ref's green would quietly reduce hover to that alpha nudge. Only the e2e's two
  // palettes are ever rendered in a browser; every other is held here or nowhere.
  // Same 60-degree floor and same reasoning as the pin above; github-light is tightest at
  // roughly 75 degrees, so this fires on a palette mistake rather than on a palette's taste.
  test("keeps the resting reference chip at least 60 degrees from its hover wash", () => {
    for (const [id, theme] of themeEntries()) {
      const separation = Math.abs(
        hue(theme.tokens["--accent-wash"]) - hue(theme.tokens["--chip-ref"]),
      );
      expect(
        Math.min(separation, 360 - separation),
        `${id} --accent-wash vs --chip-ref`,
      ).toBeGreaterThanOrEqual(60);
    }
  });

  // The reference chip's THIRD pair (EXC-880, EXC-868). --chip-ref and --chip-code sit in
  // the same paragraph — `package.json` draws both at once — so "a resolved path is
  // distinct from ordinary inline code" needs holding rather than being true by
  // construction.
  //
  // Measured as SATURATION rather than as the hue distance the two pins above use, because
  // --chip-code rides `neutral` and a neutral's hue angle is noise: caret's sits at 30
  // degrees and Catppuccin's at 228, with no design intent in the gap. A hue floor would
  // pass on a desaturated `ok` that had genuinely collapsed into the neutral, and fail on a
  // green-cast gray that still read fine. What actually separates the two roles is chroma —
  // one is a wash of the palette's gray, the other of its green. The floor sits between the
  // measured extremes with headroom on both sides: --chip-ref bottoms at 0.44
  // (catppuccin-frappe) and --chip-code tops out at 0.27 (dracula), so this fires on a
  // palette naming a hued token for `chipCodeHue` (or a flat one for `chipRefHue`) rather
  // than on a palette's taste. One named floor rather than the number twice: the two
  // assertions separate the chips only because they share it, and relaxing one alone
  // would sever that silently.
  const CHROMA_FLOOR = 0.35;
  test("keeps the reference chip hued and the inline-code chip neutral", () => {
    for (const [id, theme] of themeEntries()) {
      expect(saturation(theme.tokens["--chip-ref"]), `${id} --chip-ref`).toBeGreaterThan(
        CHROMA_FLOOR,
      );
      expect(saturation(theme.tokens["--chip-code"]), `${id} --chip-code`).toBeLessThan(
        CHROMA_FLOOR,
      );
    }
  });

  // A theme file's markdown styles color the plan's body copy, so each is text held to
  // WCAG AA on the plan surface, as the syntax roles are. An element drawn on a chip is
  // measured on the chip's tint as well: a link chip riding the link's own hue moves the
  // ground toward the text. Which palettes the floor pushes back onto their ink ramp is
  // in docs/agents/svelte-rules.md § CSS-token discipline.
  const MARKDOWN_CHIPS: Partial<Record<MarkdownElement, ColorToken>> = {
    code: "--chip-code",
    link: "--chip-link",
    bold: "--chip-bold",
    italic: "--chip-italic",
  };
  test("keeps every markdown text style at AA on the ground it renders on", () => {
    for (const [id, theme] of themeEntries()) {
      const sunk = theme.tokens["--paper-sunk"];
      for (const [element, style] of Object.entries(theme.markdown)) {
        if (element === "listMarker") continue;
        const chip = MARKDOWN_CHIPS[element as MarkdownElement];
        for (const ground of chip ? [sunk, over(theme.tokens[chip], sunk)] : [sunk]) {
          expect(
            contrast(style.color, ground),
            `${id} ${element} on ${ground}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  // The bullet replaces its dash, so a list-marker style joins the replacement family
  // above and owes the same non-text floor on the same grounds.
  test("keeps a list-marker style above the non-text floor on every palette", () => {
    expectAboveNonTextFloor(
      (theme) => theme.markdown.listMarker?.color ?? theme.tokens["--ink-soft"],
      "list marker",
    );
  });

  // The hue rules below exempt a style that spends the palette's own ink ramp: those
  // colors carry no hue to confuse, and the weight, slant, chip and underline tell the
  // elements apart as they did before a theme could style them.
  const onInkRamp = (theme: (typeof THEMES)[BuiltinThemeId], color: string) =>
    [theme.tokens["--ink"], theme.tokens["--ink-soft"], theme.tokens["--ink-faint"]].includes(
      color,
    );

  // A hue caret reserves for one meaning, which a style this near reads as.
  const RESERVED_HUE_GAP = 15;

  // The accent marks the current selection, so a markdown element in its hue reads as
  // selected. A theme without a heading style paints every heading outside markdown in the
  // accent. Falsifiable: Dracula's headings in its purple accent red here.
  test("keeps every hued markdown style off the accent's hue", () => {
    for (const [id, theme] of themeEntries()) {
      const styles = { heading: { color: theme.tokens["--accent"] }, ...theme.markdown };
      for (const [element, style] of Object.entries(styles)) {
        if (onInkRamp(theme, style.color)) continue;
        expect(
          hueGap(style.color, theme.tokens["--accent"]),
          `${id} ${element}`,
        ).toBeGreaterThanOrEqual(RESERVED_HUE_GAP);
      }
    }
  });

  const HEADING_STYLES: MarkdownElement[] = [
    "heading",
    ...HEADING_LEVELS.map((level) => `heading${level}` as const),
  ];

  // A version diff paints a deletion in --danger, and the Reject control and the error
  // states wear it, so a heading near its hue reads as one of them, the plan's title worst
  // of all. Falsifiable: Catppuccin Frappé's title in its maroon.
  test("keeps every hued heading style off the danger hue", () => {
    for (const [id, theme] of themeEntries()) {
      for (const element of HEADING_STYLES) {
        const style = theme.markdown[element];
        if (style === undefined || onInkRamp(theme, style.color)) continue;
        expect(
          hueGap(style.color, theme.tokens["--danger"]),
          `${id} ${element}`,
        ).toBeGreaterThanOrEqual(RESERVED_HUE_GAP);
      }
    }
  });

  // Every plan row is one size, so a heading set regular and upright near the body's ink
  // reads as a paragraph, its markers the only sign. 15 sits between the subtext levels that
  // read as body by eye and Frappé's sapphire, which reads as blue. Falsifiable: Latte's
  // fourth level regular in its subtext.
  const BODY_GAP = 15;
  test("sets every heading style apart from body text by weight, slant or color", () => {
    for (const [id, theme] of themeEntries()) {
      for (const element of HEADING_STYLES) {
        const style = theme.markdown[element];
        if (style === undefined || style.fontStyle?.some((f) => f === "bold" || f === "italic")) {
          continue;
        }
        expect(
          deltaE(style.color, theme.tokens["--ink"]),
          `${id} ${element}`,
        ).toBeGreaterThanOrEqual(BODY_GAP);
      }
    }
  });

  // A resolved reference shares its sentence with the inline elements, and a skill chip
  // shares the comment editor's with a link, so neither may borrow its hue. 30 degrees,
  // half the chip pins' floor, because a text color is a smaller patch than a tint.
  // Falsifiable: caret-dark italics in its string green sit 23 degrees from --chip-ref.
  test("keeps inline markdown styles off the reference chip's hue, and a link off the skill chip's", () => {
    for (const [id, theme] of themeEntries()) {
      for (const element of ["code", "link", "bold", "italic"] as const) {
        const style = theme.markdown[element];
        if (style === undefined || onInkRamp(theme, style.color)) continue;
        const near = [
          "--chip-ref",
          ...(element === "link" ? (["--chip-skill"] as const) : []),
        ] as const;
        for (const chip of near) {
          expect(
            hueGap(style.color, theme.tokens[chip]),
            `${id} ${element} vs ${chip}`,
          ).toBeGreaterThanOrEqual(30);
        }
      }
    }
  });

  // The elements that share a line have to read as different colors where both spend a
  // hue: the four inline ones among themselves, a quote against everything nested in it,
  // and a list marker against what starts its item. A heading is absent: what sits inline
  // in it has a floor of its own below, and it shares a line with nothing else. 20 is a
  // large step on the CIE76 scale — a glance, not a comparison. Falsifiable: Dracula's link
  // in its italic yellow.
  const GLANCE = 20;
  const SHARE_A_LINE: [MarkdownElement, MarkdownElement][] = [
    ["code", "link"],
    ["code", "bold"],
    ["code", "italic"],
    ["link", "bold"],
    ["link", "italic"],
    ["bold", "italic"],
    ...(["code", "link", "bold", "italic", "listMarker"] as const).map(
      (e): [MarkdownElement, MarkdownElement] => ["quote", e],
    ),
    ...(["code", "link", "bold", "italic"] as const).map(
      (e): [MarkdownElement, MarkdownElement] => ["listMarker", e],
    ),
  ];
  test("keeps the hued markdown styles that share a line apart", () => {
    for (const [id, theme] of themeEntries()) {
      for (const [a, b] of SHARE_A_LINE) {
        const [ca, cb] = [theme.markdown[a]?.color, theme.markdown[b]?.color];
        if (ca === undefined || cb === undefined) continue;
        if (onInkRamp(theme, ca) || onInkRamp(theme, cb)) continue;
        expect(deltaE(ca, cb), `${id} ${a} vs ${b}`).toBeGreaterThanOrEqual(GLANCE);
      }
    }
  });

  /** Each heading level's style, a level the theme leaves unstyled as caret's accent bold. */
  const levelStyles = (theme: (typeof THEMES)[BuiltinThemeId]): RoleStyle[] =>
    HEADING_LEVELS.map(
      (level) =>
        theme.markdown[`heading${level}`] ?? {
          color: theme.tokens["--accent"],
          fontStyle: ["bold"],
        },
    );

  /** Whether two of the theme file's colors that clear a heading's floors above sit GLANCE
   * apart, so its heading levels can step by color. docs/agents/svelte-rules.md
   * § CSS-token discipline names the palettes that cannot. */
  async function headingsStepByColor(id: BuiltinThemeId, theme: (typeof THEMES)[BuiltinThemeId]) {
    const clearsHeadingFloors = (color: string) =>
      contrast(color, theme.tokens["--paper-sunk"]) >= 4.5 &&
      (onInkRamp(theme, color) ||
        (hueGap(color, theme.tokens["--accent"]) >= RESERVED_HUE_GAP &&
          hueGap(color, theme.tokens["--danger"]) >= RESERVED_HUE_GAP));
    const colors = Object.values(await themeFileColors(`${id}.json`)).filter(
      (color) => color !== undefined && clearsHeadingFloors(color),
    );
    return colors.some((a) => colors.some((b) => deltaE(a, b) >= GLANCE));
  }

  // Bold, italic and a link inside a heading share its line, so where one's color is within
  // GLANCE of the level's, it has to differ in what it adds, as it inherits the rest of its
  // font from the heading: bold its weight, italic its slant, and a link a decoration its
  // style names, since the excerpt preview draws a link no underline of its own. Code is
  // exempt: the plan view and the comment editor draw it a pill. So is a palette whose
  // levels cannot step by color, its inline text in the same ink. Falsifiable: Dracula's
  // second level bold in its bold orange.
  const INLINE_ADDS = { bold: ["bold"], italic: ["italic"], link: [] } as const;
  test("keeps bold, italic and links apart from a heading level near their color", async () => {
    for (const [id, theme] of themeEntries()) {
      if (!(await headingsStepByColor(id, theme))) continue;
      for (const [i, heading] of levelStyles(theme).entries()) {
        for (const [element, marks] of Object.entries(INLINE_ADDS)) {
          const style = theme.markdown[element as keyof typeof INLINE_ADDS];
          if (style === undefined || deltaE(style.color, heading.color) >= GLANCE) continue;
          const adds = [...marks, ...(style.fontStyle ?? [])];
          expect(
            adds.some((f) => !heading.fontStyle?.includes(f)),
            `${id} heading${i + 1} vs ${element}`,
          ).toBe(true);
        }
      }
    }
  });

  // Every plan row is one size, so a heading's level shows in its color first, and the
  // outline reads only if adjacent levels differ at a glance: by GLANCE in CIE76. Only a
  // palette whose levels cannot step by color may step by weight or slant instead.
  // Falsifiable: caret-dark's first two levels both in its function gold.
  test("keeps adjacent heading levels a glance apart in color, where the palette allows", async () => {
    const font = (style: RoleStyle) =>
      (["bold", "italic"] as const).filter((f) => style.fontStyle?.includes(f)).join(" ");
    for (const [id, theme] of themeEntries()) {
      const byColor = await headingsStepByColor(id, theme);
      const levels = levelStyles(theme);
      for (const [i, lower] of levels.entries()) {
        const upper = levels[i - 1];
        if (upper === undefined || (!byColor && font(upper) !== font(lower))) continue;
        expect(
          deltaE(upper.color, lower.color),
          `${id} heading${i} vs heading${i + 1}`,
        ).toBeGreaterThanOrEqual(GLANCE);
      }
    }
  });

  // A version diff paints a deletion in --danger, and an error wears it too, so inline code
  // or bold in that red reads as one of them. --ok is left open on purpose: green code is
  // Dracula's and Catppuccin's own convention, and reads as that before it reads as an
  // added line. Falsifiable: duskfox's code in its love red.
  test("keeps every markdown style off --danger", () => {
    for (const [id, theme] of themeEntries()) {
      for (const [element, style] of Object.entries(theme.markdown)) {
        expect(style.color.toLowerCase(), `${id} ${element}`).not.toBe(
          theme.tokens["--danger"].toLowerCase(),
        );
      }
    }
  });

  // --accent is the scarce mark caret spends on the current selection; --attention is
  // the separate "look here" hue (the notification dot, the version-count badge).
  // Collapsing them into one color erases that distinction.
  test("keeps --attention distinct from --accent", () => {
    for (const [id, theme] of themeEntries()) {
      expect(theme.tokens["--attention"], id).not.toBe(theme.tokens["--accent"]);
    }
  });
});

// Every appearance slot is keyed by scheme, so a scheme with no themes would
// render an empty picker — and the light/dark defaults would have nothing to
// point at. Adding a palette to THEMES keeps both slots populated for free.
describe("themesForScheme", () => {
  test("every scheme offers at least one theme", () => {
    const schemes: Scheme[] = ["light", "dark"];
    for (const scheme of schemes) {
      expect(themesForScheme(scheme).length, scheme).toBeGreaterThan(0);
    }
  });

  test("returns only that scheme's themes, in THEME_IDS order", () => {
    for (const theme of themesForScheme("light")) expect(theme.scheme).toBe("light");
    for (const theme of themesForScheme("dark")) expect(theme.scheme).toBe("dark");
    const ordered = themesForScheme("dark").map((t) => t.id);
    expect(ordered).toEqual(THEME_IDS.filter((id) => THEMES[id].scheme === "dark"));
  });

  test("partitions THEMES exactly — every theme lands in one scheme's list", () => {
    const partitioned = [...themesForScheme("light"), ...themesForScheme("dark")].map((t) => t.id);
    expect(partitioned.sort()).toEqual([...THEME_IDS].sort());
  });
});

describe("paintPalette", () => {
  test("paints a palette's tokens, color-scheme and data-theme onto a target", () => {
    const node = document.createElement("div");
    const tokens = { ...THEMES["caret-light"].tokens, "--accent": "#ff00aa" };
    paintPalette({ scheme: "light", tokens }, node);
    for (const [name, value] of Object.entries(tokens)) {
      expect(node.style.getPropertyValue(name), name).toBe(value);
    }
    expect(node.style.getPropertyValue("color-scheme")).toBe("light");
    expect(node.dataset.theme).toBe("light");
  });

  // The plan view and the feedback editor read these; shiki carries the same styles to
  // the highlighted code. Each surface falls back to its own look where one is unset.
  test("paints each markdown style as the element's custom properties", () => {
    const node = document.createElement("div");
    const { tokens } = THEMES["caret-dark"];
    paintPalette(
      {
        scheme: "dark",
        tokens,
        markdown: {
          heading: { color: "#50fa7b", fontStyle: ["italic"] },
          heading2: { color: "#bd93f9", fontStyle: ["bold", "underline"] },
          link: { color: "#ff79c6", fontStyle: ["strikethrough"] },
          listMarker: { color: "#8be9fd" },
          quote: { color: "#f1fa8c", fontStyle: ["italic"] },
        },
      },
      node,
    );
    const painted = Object.fromEntries(
      Array.from(node.style)
        .filter((name) => name.startsWith("--markdown-"))
        .map((name) => [name, node.style.getPropertyValue(name)]),
    );
    expect(painted).toEqual({
      // caret's own heading is bold, so a heading style without bold paints normal weight.
      "--markdown-heading-color": "#50fa7b",
      "--markdown-heading-font-weight": "normal",
      "--markdown-heading-font-style": "italic",
      "--markdown-heading2-color": "#bd93f9",
      "--markdown-heading2-font-weight": "bold",
      "--markdown-heading2-text-decoration": "underline",
      // A link is always underlined; its style adds to that rather than replacing it.
      "--markdown-link-color": "#ff79c6",
      "--markdown-link-text-decoration": "underline line-through",
      "--markdown-list-marker-color": "#8be9fd",
      "--markdown-quote-color": "#f1fa8c",
      "--markdown-quote-font-style": "italic",
      // A quote with a color of its own is told apart by it, so it drops the subdue.
      "--markdown-quote-opacity": "1",
    });
  });

  // caret's own heading is bold, so a heading level's style that names no bold replaces it.
  test("paints a heading level's style without bold at normal weight", () => {
    const node = document.createElement("div");
    const { tokens } = THEMES["caret-dark"];
    paintPalette({ scheme: "dark", tokens, markdown: { heading5: { color: "#bd93f9" } } }, node);
    expect(node.style.getPropertyValue("--markdown-heading5-font-weight")).toBe("normal");
  });

  test("clears the markdown styles a previous palette painted", () => {
    const node = document.createElement("div");
    const { tokens } = THEMES["caret-dark"];
    paintPalette({ scheme: "dark", tokens, markdown: { link: { color: "#ff79c6" } } }, node);
    paintPalette({ scheme: "dark", tokens, markdown: {} }, node);
    expect(Array.from(node.style).filter((name) => name.startsWith("--markdown-"))).toEqual([]);
  });
});

describe("paintTheme", () => {
  test("writes every token as an inline custom property on the root", () => {
    paintTheme("caret-light");
    const style = document.documentElement.style;
    for (const [name, value] of Object.entries(THEMES["caret-light"].tokens)) {
      expect(style.getPropertyValue(name), name).toBe(value);
    }
  });

  test("sets color-scheme and data-theme to the theme's scheme", () => {
    paintTheme("caret-light");
    expect(document.documentElement.style.getPropertyValue("color-scheme")).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");

    paintTheme("caret-dark");
    expect(document.documentElement.style.getPropertyValue("color-scheme")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  test("returns the painted theme object", () => {
    const painted: ThemeId = paintTheme("caret-light").id;
    expect(painted).toBe("caret-light");
  });

  // The scoped-target contract (EXC-884): the same paint, aimed anywhere.
  test("writes every token as an inline custom property on a passed target", () => {
    const node = document.createElement("div");
    paintTheme("caret-light", node);
    for (const [name, value] of Object.entries(THEMES["caret-light"].tokens)) {
      expect(node.style.getPropertyValue(name), name).toBe(value);
    }
  });

  test("sets color-scheme and data-theme on a passed target", () => {
    const node = document.createElement("div");
    paintTheme("caret-light", node);
    expect(node.style.getPropertyValue("color-scheme")).toBe("light");
    expect(node.dataset.theme).toBe("light");
  });

  // A scoped paint that leaked to the root would retint the whole app behind a
  // preview, so the root is pre-painted to the opposite scheme — any leak is a
  // visible contradiction rather than a coincidence.
  test("leaves the document root untouched when given a target", () => {
    paintTheme("caret-dark");
    const node = document.createElement("div");
    paintTheme("caret-light", node);

    const root = document.documentElement;
    expect(root.dataset.theme).toBe("dark");
    expect(root.style.getPropertyValue("color-scheme")).toBe("dark");
    expect(root.style.getPropertyValue("--paper")).toBe(THEMES["caret-dark"].tokens["--paper"]);
  });

  test("returns the painted theme when given a target", () => {
    const painted: ThemeId = paintTheme("caret-light", document.createElement("div")).id;
    expect(painted).toBe("caret-light");
  });
});

// EXC-905: a palette token nothing reads is the opposite of a system, and the recipe
// plus the full-token pins above will happily carry one for every palette without
// noticing. This walks ui/src and asserts every ColorToken is read by something, so
// "declared for nobody" fails the suite. It is a floor, not proof a token reaches a
// rendered surface: the reader may be plumbing rather than paint — --accent-ink is
// satisfied partly by styles/shadcn-bridge.css.
describe("every ColorToken is read somewhere in ui/src", () => {
  const UI_SRC = join(import.meta.dir, "..");
  // palette.generated.css DECLARES every token, so counting it would make the
  // assertion vacuous. Test files are excluded for the same reason: a token named
  // only by its own pin is not a token the chrome uses.
  const sources = readdirSync(UI_SRC, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(svelte|css|ts)$/.test(f) && !f.endsWith(".test.ts"))
    .filter((f) => f !== join("styles", "palette.generated.css"))
    .map((f) => readFileSync(join(UI_SRC, f), "utf8"))
    .join("\n");

  // The five content chips (EXC-858) are spent in diffview/coreStyles.ts, each through
  // its own --md-* layer variable, and the sixth (--chip-skill, EXC-1186) in
  // lib/markdownEditor.ts — so the rule below holds over every token with no exemptions.
  for (const token of Object.keys(THEMES["caret-dark"].tokens) as ColorToken[]) {
    test(`${token} is read by at least one var()`, () => {
      // The negative lookahead keeps --mark from matching --mark-active and --ink
      // from matching --ink-soft — the same guard ThemePreviewCard.test.ts uses.
      expect(new RegExp(`var\\(\\s*${token}(?![\\w-])`).test(sources), token).toBe(true);
    });
  }
});

describe("runtime themes", () => {
  test("themesForScheme lists a registered theme after the built-ins, in its own scheme only", async () => {
    const id = addTheme(await customThemeFile("runtime-list", "light"));
    const lightIds = themesForScheme("light").map((t) => t.id);
    expect(lightIds.at(-1)).toBe(id);
    expect(lightIds.slice(0, -1)).toEqual(THEME_IDS.filter((t) => THEMES[t].scheme === "light"));
    expect(themesForScheme("dark").map((t) => t.id)).not.toContain(id);
  });

  test("paintTheme paints a registered theme's tokens", async () => {
    const file = await customThemeFile("runtime-paint", "dark");
    paintTheme(addTheme(file));
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe(
      file.tokens["--accent"],
    );
  });

  test("addTheme refuses a built-in or already-registered id", async () => {
    addTheme(await customThemeFile("runtime-twice", "dark"));
    const darkBefore = themesForScheme("dark");
    for (const id of ["caret-dark", "dracula", "runtime-twice"]) {
      const file = await customThemeFile(id, "dark");
      expect(() => addTheme(file)).toThrow(id);
    }
    expect(themeFor("caret-dark")).toBe(THEMES["caret-dark"]);
    expect(themesForScheme("dark")).toEqual(darkBefore);
  });

  test("replaceTheme swaps the entry in place, keeping the slot's order", async () => {
    const id = addTheme(await customThemeFile("replace-swap", "dark"));
    addTheme(await customThemeFile("replace-swap-after", "dark"));
    const orderBefore = themesForScheme("dark").map((t) => t.id);
    const next = { ...(await customThemeFile("replace-swap", "dark")), label: "Swapped" };
    next.tokens = { ...next.tokens, "--accent": "#123456" };

    expect(replaceTheme(next)).toBe(id);

    expect(themeFor(id).label).toBe("Swapped");
    expect(themeFor(id).tokens["--accent"]).toBe("#123456");
    expect(themesForScheme("dark").map((t) => t.id)).toEqual(orderBefore);
  });

  test("replaceTheme names the shiki theme afresh on every replace", async () => {
    const file = await customThemeFile("replace-name", "dark");
    const id = addTheme(file);
    const revisionOf = () => (themeFor(id) as RuntimeTheme).revision;
    replaceTheme(file);
    const first = shikiThemeName(themeFor(id));
    expect(revisionOf()).toBe(1);
    replaceTheme(file);
    expect(revisionOf()).toBe(2);
    expect(shikiThemeName(themeFor(id))).not.toBe(first);
    expect(first).not.toBe(id);
  });

  test("replaceTheme refuses an unregistered or built-in id", async () => {
    for (const id of ["replace-unknown", "caret-dark"]) {
      const file = await customThemeFile(id, "dark");
      expect(() => replaceTheme(file)).toThrow(id);
    }
    expect(themeFor("caret-dark")).toBe(THEMES["caret-dark"]);
  });

  test("isCustomThemeId holds only once addTheme registered the id", async () => {
    const file = await customThemeFile("custom-check", "dark");
    expect(isCustomThemeId("custom-check")).toBe(false);
    addTheme(file);
    expect(isCustomThemeId("custom-check")).toBe(true);
    expect(isCustomThemeId("caret-dark")).toBe(false);
  });

  test("an unregistered string is not a ThemeId", () => {
    // @ts-expect-error a ThemeId is a built-in or one addTheme minted
    const id: ThemeId = "not-a-theme";
    expect(isBuiltinThemeId(id)).toBe(false);
  });
});
