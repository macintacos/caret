# Editing the docs site

*Audience: coding agents and contributors adding or editing a page on caret's docs site.*

The docs site is a [zensical](https://zensical.org/) site built from `docs/` by
`zensical.toml`. `.github/workflows/docs.yml` deploys it to
https://macintacos.github.io/caret/ on each `v*` release tag or a manual run, so the live
site lags `main` between releases.

Where a page goes:

- Put it in its Diátaxis section's directory: `docs/tutorial/`, `docs/how-to/`,
  `docs/reference/`, or `docs/explanation/`.
- Add its nav entry in `zensical.toml` under that section. A page with no nav entry is
  unreachable from the site's menu.
- Never reorder the four sections.
- A new section directory also needs a line in `.rumdl.toml`'s `[per-file-flavor]` table
  setting it to `mkdocs`.
- A section has no `index.md`. It shows as a tab, and the tab opens its first page.

When no page covers it yet, add a page or a section, with its nav entry, in the same
change:

- A new task a user performs, such as running a new command, gets a how-to page, or a
  section of the how-to page whose task it extends.
- A new review-page feature gets a section in the how-to page for the task it serves:
  `docs/how-to/read-a-plan.md` for reading a plan, `docs/how-to/write-feedback.md` for
  commenting and deciding.
- A new setting gets its row in `docs/reference/config-file.md` or
  `docs/reference/environment-variables.md`.
- A new agent host gets a section in `docs/how-to/install.md`, a row in
  `docs/reference/platform-support.md`, and what install adds for it in
  `docs/explanation/caret-install.md`.
- A new concept a user has to understand gets an explanation page or a section of one, and
  each new term its entry in `docs/reference/glossary.md`.

The Changelog tab, `docs/changelog.md`, mirrors the GitHub Releases.
`caret-tasks release prepare` regenerates the whole page from the published Releases plus
the new release's notes, so never edit it by hand. To fix an old release's entry, edit its
notes on GitHub; the next release carries the fix. Keep its nav entry last.

What stays off the site: a repo-only page, such as `docs/agents/`, `docs/README.md`,
`docs/ARCHITECTURE.md`, or `docs/DEVELOPMENT.md`, is listed in `zensical.toml`'s
`exclude_docs`. Leaving a page out of `nav` is not enough, because zensical still builds
it and indexes it for search.

When a change updates a page:

- A new or changed `config.toml` key adds its row to `docs/reference/config-file.md`, and
  a `CARET_*` variable adds its row to `docs/reference/environment-variables.md`, in the
  same change, per [`settings-rules.md`](../settings-rules.md). A `[dev]` key, or a
  dev-only or preflight-only variable, goes in `docs/DEVELOPMENT.md` § Dev and preflight
  settings instead.
- A theme-format change (fields, roles, validation, how caret loads theme files) goes in
  `docs/reference/theme-files.md` with its schema change.
- A plan-formatting change (the pinned rumdl version, the reflow shape, the opt-out) goes
  in `docs/explanation/plan-formatting.md`. [`rumdl-rules.md`](../rumdl-rules.md) says
  how.
- A CLI change (a command, flag, help text, or output) goes in the how-to page that walks
  through that command: `docs/how-to/install.md` for `caret install` and updating,
  `docs/how-to/diagnostics.md` for `caret doctor`. There is no CLI reference page.
- A change to what `caret install` sets up in an agent host goes in
  `docs/explanation/caret-install.md`, and in `docs/how-to/install.md` when the steps a
  user follows change.
- A review-page change goes in `docs/how-to/read-a-plan.md` for reading a plan, or
  `docs/how-to/write-feedback.md` for commenting and deciding.
- A change to the `/caret` command or a host plugin goes in `docs/how-to/install.md` §
  Finish setting up your agent host and `docs/explanation/caret-install.md`.
- A background-service change goes in `docs/how-to/background-service.md`, and its why in
  `docs/explanation/background-service.md`.
- A change to what a review sends the agent goes in `docs/how-to/review-tool.md`, and in
  `docs/how-to/write-feedback.md` when it changes how a comment reaches the agent.
- A change to the update check, or to the What's new dialog that lists the releases a user
  is behind, goes in `docs/how-to/install.md`.
- A remote-access change (sign-in, the token, the `host` and `hostnames` settings) goes in
  `docs/how-to/remote-access.md`.
- A change to a host's minimum version goes in `docs/reference/platform-support.md`.
- Runtime behaviour a user sees (notifications, cmux unread marks, a Rex pane's blocked
  status, what a log record carries or redacts, a diagnostics subcommand) goes in the
  matching how-to page. Logging conventions for contributors belong in
  [`logging-rules.md`](../logging-rules.md).

Writing a page:

- Lead with the action (a how-to) or the point (an explanation), not the mechanism.
- Write "caret" in lowercase in prose. Write keys as lowercase code spans: `ctrl+alt+o`,
  `esc`.
- Name a setting by its bold label and its pane: "turn off the **Check for updates**
  switch in **Settings → Updates**" for a toggle, "set **Base font size** in
  **Settings → Appearance**" for any other control. Check the label against
  `ui/src/lib/settingsRegistry.ts`.
- Use the [glossary](../../reference/glossary.md)'s terms, and link each one on its first
  use on a page. Write "background service", not "daemon" or "caret service", and "review
  page", not "review UI", except inside a code span: a config key, a file name, or text
  caret prints. "Background service" covers the installed login service, `caret serve`,
  and an on-demand instance; name which one wherever the difference matters.

Markdown the site renders:

- Use `!!! note` and `!!! warning` admonitions with a 4-space-indented body. Never use
  GitHub's `> [!NOTE]`, which the site renders as a plain quote.
- On site pages, indent every list continuation (a wrapped line, a second paragraph, a
  code block) 4 spaces. `rumdl`'s MD077 enforces it.
- Nest a list only under a numbered item, 4 spaces in. Never nest a bullet under a bullet:
  `rumdl`'s MD007 re-indents the child to 2 spaces, which the site renders flat. Split it
  into separate lists instead.

Links:

- Link between site pages with a relative path, such as `../how-to/install.md`.
- Link to an excluded page with its GitHub URL. `docs:build` runs zensical with
  `--strict`, which fails a relative link to an excluded page as if the page were missing.

Pages a test reads:

Each page below is listed in `MARKDOWN_READ_BY_TESTS` in `scripts/preflight.ts`, so a
Markdown-only change to it still runs the unit tests. When you add a test that reads a
site page, add the page to `MARKDOWN_READ_BY_TESTS` and a bullet here naming what the test
pins.

- `docs/how-to/review-tool.md`: `test/structure/line-anchor-claim.test.ts` requires the
  sentence beginning "A feedback line reference indexes…" verbatim and exactly once,
  matching `ui/src/lib/feedback.ts` and `bridge/review-bridge.ts`. Reword all three or
  none, and keep emphasis and links out of it.
- `docs/explanation/caret-install.md` prints exactly one `rm -rf` per OpenCode cache
  layout. `test/adapters/opencode/docs-cache-path.test.ts` asserts each against
  `opencodeCachePackageDir()` / `opencodeNpmCacheDir()`, so don't add or drop one.
- `docs/reference/theme-files.md`: `test/core/theme/schema.test.ts` requires its § Example
  to equal `ui/src/lib/themes/caret-dark.json` (with `$schema` = `SCHEMA_URL`), and its §
  `syntax` tables to match `ROLE_SCOPES` and the role fallbacks.
- `docs/reference/built-in-themes.md`: `test/core/theme/load.test.ts` checks it lists
  exactly the built-in theme ids.

Checking:

- `mise run docs:build` fails on a broken link, a broken anchor, or a nav entry that names
  a missing or excluded page.
- `mise run docs:serve` previews the site at http://localhost:2273/caret/.

Use the `/doc-coauthoring` skill for any substantive prose pass — it keeps the page
on-audience and scannable.

Maintenance: this doc is a node on the documentation map. If you rename or restructure it,
update [`documentation-rules.md`](../documentation-rules.md) per its maintenance rule.
