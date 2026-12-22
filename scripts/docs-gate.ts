#!/usr/bin/env bun
// Reads a pull request's changed paths on stdin and fails when one is user-visible
// but no page the docs site publishes changed. Run by .github/workflows/docs-gate.yml.
// PR_LABELS holds the PR's label names as a JSON array (unset = none); a report prints as a
// ::error:: annotation and exits 1.

import { join } from "node:path";

import { parse as parseToml } from "smol-toml";
import { z } from "zod";

import { CHANGELOG_PAGE } from "@/tasks/release/changelog.ts";

export const SKIP_LABEL = "docs-not-needed";

/** What a user sees, and the paths that define it. First match wins. Keep in sync with
 * docs/agents/documentation-rules.md and AGENTS.md § The docs gate. */
export const USER_VISIBLE: readonly { surface: string; globs: readonly string[] }[] = [
  {
    surface: "CLI commands, flags, help text, and output",
    globs: ["src/cli.ts", "src/commands/**"],
  },
  {
    surface: "what caret install sets up in an agent host",
    globs: [
      "src/adapters/pi/install.ts",
      "src/adapters/opencode/config-plugin.ts",
      "src/adapters/opencode/deploy.ts",
      "src/adapters/opencode/entries.ts",
      "src/adapters/opencode/packaging.ts",
      "src/adapters/opencode/upgrade.ts",
      "src/adapters/*/host.ts",
      "src/adapters/*/paths.ts",
    ],
  },
  { surface: "config keys, defaults, and CARET_* variables", globs: ["src/config/**"] },
  {
    surface: "the review page",
    globs: [
      "ui/src/**",
      "src/adapters/*/approve.ts",
      "src/adapters/*/skills.ts",
      "src/lib/skill-doc.ts",
      "src/review/threading.ts",
    ],
  },
  {
    surface: "what a review sends the agent",
    globs: ["bridge/**", "src/adapters/*/feedback.ts"],
  },
  {
    surface: "the /caret command and the host plugins",
    globs: [
      "skills/**",
      "opencode/**",
      "pi/**",
      "mod/hooks/**",
      "hooks/**",
      "src/adapters/*/steer.ts",
      "templates/**",
    ],
  },
  { surface: "theme files", globs: ["src/theme/**"] },
  { surface: "plan formatting and file previews", globs: ["src/plan/**"] },
  {
    surface: "diagnostics",
    globs: [
      "src/doctor/**",
      "src/adapters/*/install.ts",
      "src/adapters/*/checks.ts",
      "src/daemon/diagnostics.ts",
    ],
  },
  {
    surface: "logs and what they redact",
    globs: ["src/lib/log.ts", "src/lib/log-rotate.ts", "src/redact/**"],
  },
  { surface: "notifications", globs: ["src/lib/cmux.ts", "src/lib/rex.ts"] },
  {
    surface: "update checks and What's new",
    globs: ["src/daemon/update-check.ts", "src/daemon/update-changes.ts", "src/lib/upstream.ts"],
  },
  {
    surface: "remote access",
    globs: ["src/daemon/address.ts", "src/daemon/auth.ts", "src/daemon/token.ts"],
  },
  {
    surface: "the background service",
    globs: [
      "src/service/**",
      "src/daemon/lifecycle.ts",
      "src/daemon/liveness.ts",
      "bin/caret-launcher",
    ],
  },
];

const TEST_FILE = new Bun.Glob("**/*.test.ts");

const ZensicalToml = z.object({ project: z.object({ exclude_docs: z.string() }) });

/** The surface `path` changes, or null when it is a test file or no surface's. */
export function userVisibleSurface(path: string): string | null {
  if (TEST_FILE.match(path)) return null;
  return (
    USER_VISIBLE.find(({ globs }) => globs.some((glob) => new Bun.Glob(glob).match(path)))
      ?.surface ?? null
  );
}

/** Builds the predicate that is true for a path zensical.toml's exclude_docs keeps off the
 * site. Reads only the anchored `/dir/` and `/name` forms, where `/name` matches that file
 * or everything under that directory, as gitignore does; throws on any other pattern. */
export function excludedFromSite(zensicalToml: string): (path: string) => boolean {
  const patterns = ZensicalToml.parse(parseToml(zensicalToml))
    .project.exclude_docs.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const matchers = patterns.map((pattern): ((path: string) => boolean) => {
    if (!pattern.startsWith("/") || /[*?[!]/.test(pattern)) {
      throw new Error(
        `zensical.toml exclude_docs pattern "${pattern}" is not one the docs gate reads; teach scripts/docs-gate.ts to read it.`,
      );
    }
    const target = `docs${pattern}`;
    return pattern.endsWith("/")
      ? (path) => path.startsWith(target)
      : (path) => path === target || path.startsWith(`${target}/`);
  });

  return (path) => matchers.some((matches) => matches(path));
}

/** The gate's failure message, or null when the pull request passes. */
export function docsGateReport(
  changed: readonly string[],
  labels: readonly string[],
  excluded: (path: string) => boolean,
): string | null {
  // Before the label: empty input means the pipe broke, which a label must not mask.
  if (changed.length === 0)
    return "read no changed paths; a pull request always changes at least one.";
  if (labels.includes(SKIP_LABEL)) return null;

  const visibleChanges = changed.flatMap((path) => {
    const surface = userVisibleSurface(path);
    return surface === null ? [] : [`${path} (${surface})`];
  });
  if (visibleChanges.length === 0) return null;

  // The changelog mirrors the GitHub Releases, so editing it documents no change.
  const documents = (path: string) =>
    path.startsWith("docs/") && path.endsWith(".md") && !excluded(path) && path !== CHANGELOG_PAGE;
  if (changed.some(documents)) return null;

  return `${visibleChanges.join(", ")} changed, but no page the docs site publishes did. Update the page that describes it (docs/agents/references/site.md says which), or add the docs-not-needed label if every page is still accurate.`;
}

if (import.meta.main) {
  const changed = (await Bun.stdin.text())
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const labels = z.array(z.string()).parse(JSON.parse(process.env.PR_LABELS ?? "[]"));
  const excluded = excludedFromSite(
    await Bun.file(join(import.meta.dir, "..", "zensical.toml")).text(),
  );

  const report = docsGateReport(changed, labels, excluded);
  if (report !== null) {
    console.log(`::error::docs gate: ${report}`);
    process.exitCode = 1;
  }
}
