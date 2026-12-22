# Documentation Rules

*Audience: coding agents and contributors making **documentation** changes in caret.*

`AGENTS.md` routes a **code** change to the rule file that governs it. This file is the
mirror for **docs**: it maps every piece of documentation caret ships and decides
*which one* a given change should update. Reach for it whenever you are about to write or
edit prose — a feature's user docs, a contributor note, a new rule-of-the-road — and
aren't sure where it belongs.

Like `AGENTS.md`'s router, walk the `router` fence from `@changing-documentation`.
`which-doc` fans out, because a change can touch several docs at once:
**update every doc whose exit label matches**. Each of those docs has a pointer file under
[`references/`](references/) that says *how* to edit it; those are loaded on demand, not
all at once.

## Routing

```router
@changing-documentation: Changing documentation
  > which-doc
which-doc: Edit every doc the change affects
  user-facing front door: what caret is, the screenshot, the one-line install, pointers to the docs site > readme
  caret's internals, for contributors: the core/adapter boundary, the daemon's lifecycle, adapter internals, the source layout > architecture
  developing caret: build-from-source, the mise task catalog and dev workflow, the tasks CLI, icons, dev and preflight settings > development
  human contributor onboarding: local setup, the mise workflow, where tests live > contributing
  the code-change routing index, plus the CodeGraph / verifying-changes prose > agents
  a rule-of-the-road for a code area (architecture, logging, TS, Svelte, shadcn, plan rendering, testing, icons, settings, dependencies, OpenCode, pi, rumdl, Swift) > edit-a
  the router for the docs/ directory: which page answers a given reader's question > readme-2
  design direction: how caret looks, moves, sounds, or prints, its deliberate exceptions, and the decision log > edit-design
  a user-facing page on the docs site, or its place in the site's nav: a tutorial, how-to guide, reference, or explanation page, such as install, notifications, logs and diagnostics, the config file and user-facing CARET_* variables, the theme file format, platform support, how caret works, or plan formatting > site
readme!: Edit README.md
architecture!: Edit docs/ARCHITECTURE.md
development!: Edit docs/DEVELOPMENT.md
contributing!: Edit CONTRIBUTING.md
agents!: Edit AGENTS.md
edit-a!: Edit a docs/agents/*.md rule file
readme-2!: Edit docs/README.md
edit-design!: Edit design/*.md
site!: Edit the docs/ page and its zensical.toml nav entry
```

## The doc landscape

- **`README.md`** (repo root) — the landing page: what caret is, the screenshot, a
  one-line install, links to the docs site and `CONTRIBUTING.md`, and the license. User
  documentation lives on the docs site. How to edit it:
  [`references/readme.md`](references/readme.md).
- **`docs/ARCHITECTURE.md`** — caret's internals, for contributors and kept off the docs
  site: the tool-agnostic core / agent-adapter boundary, the daemon's lifecycle, the
  Claude Code, OpenCode, and pi adapter internals, the source layout, and where the
  built-in theme files live. How to edit it:
  [`references/architecture.md`](references/architecture.md).
- **`docs/DEVELOPMENT.md`** — developing caret, kept off the docs site: build-from-source,
  the `mise` task catalog and dev workflow, the tasks CLI, icons, and dev and preflight
  settings. How to edit it: [`references/development.md`](references/development.md).
- **`CONTRIBUTING.md`** (repo root) — the short, human-facing front door for people who
  want to develop caret: `bun install`, the `mise` task workflow, and where tests live. It
  stays minimal and points at the docs site, `docs/ARCHITECTURE.md`,
  `docs/DEVELOPMENT.md`, and `docs/agents/` for depth. How to edit it:
  [`references/contributing.md`](references/contributing.md).
- **`AGENTS.md`** (repo root) — the agent-facing router for **code** changes, plus the
  CodeGraph and verifying-changes guidance. Adding or moving a `docs/agents/*.md` rule
  file means adding or updating its exit and stop here. How to edit it:
  [`references/agents-md.md`](references/agents-md.md).
- **`docs/agents/*.md`** — the rules-of-the-road: one file per code area, the substance
  behind `AGENTS.md`'s router. This routing reference lives among them. How to add or edit
  one: [`references/agent-rules.md`](references/agent-rules.md).
- **`docs/README.md`** — the router for the `docs/` directory: a table mapping what a
  reader wants to do to the page that answers it, across the docs site's pages,
  `ARCHITECTURE.md`, `DEVELOPMENT.md`, `docs/agents/`, and the two repo-root docs
  (`README.md` and `CONTRIBUTING.md`). How to edit it:
  [`references/doc-readme.md`](references/doc-readme.md).
- **`design/`** (repo root) — caret's design direction: the brief, where each token lives,
  the patterns, the deliberate exceptions, and the decision log, routed from
  `design/README.md`. Read by contributors and coding agents alike. How to edit it:
  [`references/design.md`](references/design.md).
- **The docs site** — `zensical.toml`, `docs/index.md`, the `docs/tutorial/`,
  `docs/how-to/`, `docs/reference/`, and `docs/explanation/` sections, and
  `docs/changelog.md`, which the release flow generates. It is the user-facing site,
  published to https://macintacos.github.io/caret/ on each `v*` release tag. Its nav in
  `zensical.toml` decides what a reader can reach, and `exclude_docs` keeps repo-only
  pages off it. How to edit it: [`references/site.md`](references/site.md).

## Audience, stated at the top of every new doc

`README.md`, `CONTRIBUTING.md`, and everything directly under `docs/` — `docs/README.md`,
`ARCHITECTURE.md`, and `DEVELOPMENT.md` — are **human-facing**, as are the docs site's
pages. `AGENTS.md` and everything under `docs/agents/` — the rule files and this file's
`references/` pointers — are **agent-facing**. State the audience explicitly at the top of
each new doc so a reader knows in one line whether it is written for them.

Diagrams follow the same split, **deliberately**: human-facing docs use **mermaid**, which
GitHub renders inline, and agent-facing docs use **graphviz**, which agents read as text.
This is not an inconsistency to reconcile — don't convert one to the other.

## Prose passes: use `/doc-coauthoring`

Drive substantive prose edits through the `/doc-coauthoring` skill rather than ad-hoc
drafting. It walks the audience, the reader's goal, structure, and a readability pass —
which is exactly what keeps these docs scannable and on-audience. The pointer files repeat
this call-out per doc.

## The docs gate

The `docs gate` PR check keeps the site in step with the code. `scripts/docs-gate.ts`
reads the PR's changed paths and fails when one is user-visible and no published page
changed. Its `USER_VISIBLE` table is the source of truth, and the first matching entry
wins. It gates:

- CLI commands, flags, help text, and output: `src/cli.ts`, `src/commands/**`
- what `caret install` sets up in an agent host: `src/adapters/pi/install.ts`,
  `src/adapters/opencode/config-plugin.ts`, `src/adapters/opencode/deploy.ts`,
  `src/adapters/opencode/entries.ts`, `src/adapters/opencode/packaging.ts`,
  `src/adapters/opencode/upgrade.ts`, plus each host's version floor and detection
  (`src/adapters/*/host.ts`) and the host paths install writes to
  (`src/adapters/*/paths.ts`)
- config keys, defaults, and `CARET_*` variables: `src/config/**`
- the review page: `ui/src/**`, plus each host's approve options
  (`src/adapters/*/approve.ts`), its skills in `/` completion (`src/adapters/*/skills.ts`,
  `src/lib/skill-doc.ts`), and when a plan becomes a new version
  (`src/review/threading.ts`)
- what a review sends the agent: `bridge/**`, `src/adapters/*/feedback.ts`
- the `/caret` command and the host plugins: `skills/**`, `opencode/**`, `pi/**`,
  `mod/hooks/**`, Claude Code's plugin hooks (`hooks/**`, `src/adapters/*/steer.ts`), and
  the demo plan (`templates/**`)
- theme files: `src/theme/**`
- plan formatting and file previews: `src/plan/**`
- diagnostics: `src/doctor/**`, `src/adapters/*/install.ts`, `src/adapters/*/checks.ts`
  (doctor's per-adapter probes and checks), `src/daemon/diagnostics.ts`
- logs and what they redact: `src/lib/log.ts`, `src/lib/log-rotate.ts`, `src/redact/**`
- notifications: `src/lib/cmux.ts` (the unread mark on the cmux terminal pane the agent
  runs in) and `src/lib/rex.ts` (the blocked status on a Rex pane, and opening the plan on
  the device showing it); browser notifications are in `ui/src/**`
- update checks and the What's new dialog: `src/daemon/update-check.ts`,
  `src/daemon/update-changes.ts`, `src/lib/upstream.ts`
- remote access: `src/daemon/address.ts`, `src/daemon/auth.ts`, `src/daemon/token.ts`
- the background service: `src/service/**`, `src/daemon/lifecycle.ts`,
  `src/daemon/liveness.ts`, `bin/caret-launcher`

CLI help text and `caret install` output count. `*.test.ts` files never count. A
dependency-only bump (`package.json`, `bun.lock`, `mise.lock`, `uv.lock`) passes on its
own; when a bump changes what a user sees, update the page anyway.

A published page is any `docs/**/*.md` that `zensical.toml`'s `exclude_docs` does not
list, so `docs/DEVELOPMENT.md` or a `docs/agents/` file does not satisfy the gate. Nor
does `docs/changelog.md`, which mirrors the GitHub Releases rather than documenting a
change.

- **When a change needs a site page:** it changes something a page describes;
  [`references/site.md`](references/site.md) says which page covers what. Update it in the
  same PR.
- **When no page covers it yet:** a new command, setting, host, or feature gets a page or
  a section, with its nav entry, in the same PR. `references/site.md` says where.
- **When to apply `docs-not-needed`:** the change touches a gated path but every page
  stays accurate. Adding the label re-runs the check, which then passes. Say in the PR
  body why no page changed. Never apply it to skip a page you know is now wrong.

A new user-visible surface outside these paths is added to `USER_VISIBLE`, to this list,
and to `AGENTS.md` § The docs gate in the same change.

## The maintenance rule

Documentation drifts when the map and the docs are edited in separate changes. So:
**adding, removing, or renaming a doc updates, in the same change,**

1. **this map** — the router above and the doc-landscape entry (a docs-site page is
   covered by the site's entry), and
2. **its `AGENTS.md` route**, if the doc is a `docs/agents/*.md` rule file with one, and
3. **its pointer file** under [`references/`](references/) — for a `docs/agents/*.md` rule
   file that is the shared [`references/agent-rules.md`](references/agent-rules.md), whose
   area list you extend rather than adding a new pointer, and for a page on the docs site,
   the shared [`references/site.md`](references/site.md), and
4. **its `zensical.toml` entry**: a nav entry if the doc is a page on the docs site, or an
   `exclude_docs` line if it is any other Markdown file under `docs/`.

A doc that exists without a place on this map is a doc no one will find.
