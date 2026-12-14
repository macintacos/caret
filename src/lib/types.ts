// Core domain types shared by the daemon, store, CLI, and the UI (imported
// directly through the @core/* alias). The single wire contract — pure TS with
// no node imports, so the browser bundle stays clean.

// Top-level `import type` only: schema.ts imports zod, and the UI imports this file at runtime.
// Relative, not @/: the UI's svelte-check reaches this file via @core, where @/ is ui/src.
import type { ThemeFile } from "../theme/schema.ts";

/** A thrown value as a string: an Error's message, or String() of anything else.
 * The one coercion for rendering a caught value. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The browser's decision on a plan. Maps to the PermissionRequest hook output. */
export type Behavior = "allow" | "deny";

/**
 * An opaque approve-variant token. The core stores and transports it without
 * interpreting it: the adapter declares the set of valid ids (see
 * `ApproveVariant` / `AgentAdapter.approveVariants`) and alone maps a token to
 * its tool-specific approve semantics.
 */
export type ApproveVariantId = string;

/**
 * A post-approval approve variant offered to the reviewer — the wire shape a
 * review declares and the UI renders. `id` is the opaque token carried on the
 * decision.
 */
export interface ApproveVariant {
  id: ApproveVariantId;
  label: string;
  description?: string;
}

/**
 * Lifecycle of a review thread:
 * - "pending"  → awaiting a browser decision (shown in the switcher)
 * - "rejected" → changes requested; awaiting a revised plan (still active)
 * - "approved" → plan accepted; terminal success
 * - "expired"  → abandoned by its hook (timeout or supersede); terminal (EXC-454)
 * "Unresolved" means pending or rejected (see isUnresolved).
 */
export type ReviewStatus = "pending" | "approved" | "rejected" | "expired";

/** A review is unresolved while it can still receive activity (pending/rejected). */
export function isUnresolved(status: ReviewStatus): boolean {
  return status === "pending" || status === "rejected";
}

/**
 * A line-anchored inline annotation: the anchor is a 1-based, inclusive line
 * range into the stored plan text of the version that contains it. Annotations
 * are version-scoped and never re-anchored across versions.
 */
export interface LineAnnotation {
  id: string;
  /** First annotated line (1-based, inclusive). */
  startLine: number;
  /** Last annotated line (1-based, inclusive; >= startLine). */
  endLine: number;
  comment: string;
  /** Per-comment lifecycle, reusing ReviewStatus rather than a parallel vocabulary.
   * Optional — absent on a freshly-created working draft and on every on-disk record
   * that predates the field, and read as "pending" by every consumer (see
   * commentState). */
  state?: ReviewStatus;
}

/**
 * A selection-anchored annotation as persisted by earlier reviews. The anchor
 * is the W3C TextQuoteSelector hybrid: `quote` plus its surrounding
 * `prefix`/`suffix` context, with the char offsets as the fast path. On-disk
 * records in this shape load forever — they are never migrated or dropped.
 */
export interface LegacyAnnotation {
  id: string;
  /** Structural (token-index) id of the block element, e.g. "b12". */
  blockId: string;
  /** Char offset into the block element's post-sanitize textContent. */
  startOffset: number;
  endOffset: number;
  /** The selected text, used as a re-resolve fallback when offsets drift. */
  quote: string;
  /** Up to ~32 chars of textContent immediately before the quote within the
   * block, used to disambiguate a non-unique quote on re-resolve. Optional:
   * on-disk annotations predating the hybrid anchor omit it and resolve via the
   * offset and unique-quote tiers unchanged. */
  prefix?: string;
  /** Up to ~32 chars of textContent immediately after the quote (see prefix). */
  suffix?: string;
  comment: string;
}

/**
 * A single inline annotation within a specific plan version. The union is
 * permanent: both shapes co-exist on disk and over the wire, and every
 * consumer narrows via the guards below.
 */
export type Annotation = LineAnnotation | LegacyAnnotation;

/** Narrows to the line-anchored shape. */
export function isLineAnnotation(a: Annotation): a is LineAnnotation {
  return "startLine" in a;
}

/** Narrows to the selection-anchored legacy shape. */
export function isLegacyAnnotation(a: Annotation): a is LegacyAnnotation {
  return "blockId" in a;
}

/** One revision of a plan within a review thread. Annotations and the unsent
 * composer scratches are version-scoped — both anchor to this version's plan text,
 * so a new version starts with neither. */
export interface PlanVersion {
  /** 1-based version number. */
  version: number;
  plan: string;
  annotations: Annotation[];
  /** Persisted, unsent composer scratches — the line-anchored drafts the reviewer
   * typed but did not submit against this version's text. Optional because
   * pre-existing on-disk versions predate the field. */
  composerScratches?: PersistedScratch[];
  /** The submitted general comment — the unanchored feedback the reviewer sent
   * with the deny that closed this version. Optional because pre-existing
   * on-disk versions predate the field. */
  generalComment?: string;
  /** Whether the agent holds this version's text line for line: caret wrote it to the
   * agent's plan file, or the canonical rewrap left the incoming text unchanged. When
   * true, a feedback line reference needs no quote to land. Optional because
   * pre-existing on-disk versions predate the field; absent reads as false. */
  agentCopyMatches?: boolean;
  /** The reviewer's decision that closed this version, stamped when it resolves. Absent
   * on a version no decision closed, and on every record that predates the field. */
  verdict?: Verdict;
  createdAt: number;
}

/** The review page's three decisions. Not `ReviewStatus`, whose `"rejected"` covers both
 * denies. */
export type Verdict = "approve" | "request-changes" | "reject";

/** The decision recorded when a review resolves. */
export interface Decision {
  behavior: Behavior;
  /** On a deny, the formatted request-changes feedback. On an allow, the body of the
   * reviewer-notes section (`reviewerNotesBody`: instruction line, notes, cited
   * comments), which each delivery path wraps with `reviewerNotesSection`. Absent
   * when there is nothing to send. */
  feedback?: string;
  /** The chosen approve variant's opaque id; only meaningful when
   * behavior === "allow". The adapter interprets the token; the core stores and
   * transports it verbatim. */
  acceptMode?: ApproveVariantId;
  /** Set on a deny caret made because the review could not run or reach a decision;
   * never on a reviewer's decision or a plan rejection. */
  failsafe?: true;
  decidedAt: number;
}

/** One hook long-poll's outcome: the settled Decision, null on a heartbeat, or
 * "superseded" once a newer version owns the review. */
export type PollResult = Decision | null | "superseded";

/**
 * The on-disk form of an unsent composer "scratch" — the in-memory
 * `ComposerScratch` (ui/src/lib/diffview/commenting.ts) reduced to its persistable
 * fields. The UI type's `key` ("startLine:endLine") is intentionally omitted — it
 * is derivable from the range, so persisting it would only invite the stored key
 * and its own range to drift apart.
 */
export interface PersistedScratch {
  /** First anchored line (1-based, inclusive). */
  startLine: number;
  /** Last anchored line (1-based, inclusive; >= startLine). */
  endLine: number;
  /** The retained, unsubmitted composer text. */
  text: string;
}

/**
 * Canonical review record. `versions` is the source of truth; the "current"
 * plan/annotations are always the last entry (see currentVersion()).
 */
export interface Review {
  id: string;
  sessionId: string;
  cwd: string;
  title: string;
  status: ReviewStatus;
  versions: PlanVersion[];
  /** Unsent "general comment" draft for the Request Changes dialog. Review-scoped
   * (not version-scoped like annotations): it has no anchor in a specific plan
   * text. Optional because pre-existing on-disk reviews predate the field. */
  generalCommentDraft?: string;
  /** The cmux pane the latest version was submitted from (see CmuxPane).
   * Deliberately absent from ClientReview — the browser never needs the ids. */
  cmux?: CmuxPane;
  /** The approve variants this review offers (see PlanInput.approveVariants). */
  approveVariants?: ApproveVariant[];
  /** The agent that submitted the latest version (see PlanInput.agent). Deliberately
   * absent from ClientReview. */
  agent?: string;
  /** The skills the latest version's session reported (see PlanInput.sessionSkills). */
  sessionSkills?: SessionSkill[];
  createdAt: number;
  updatedAt: number;
  decision?: Decision;
}

/** Flattened review shape sent to the browser (adds derived current fields). */
export interface ClientReview {
  id: string;
  sessionId: string;
  cwd: string;
  title: string;
  status: ReviewStatus;
  version: number;
  currentPlan: string;
  annotations: Annotation[];
  versions: PlanVersion[];
  /** Always a string (coerced from the optional Review field in toClientReview). */
  generalCommentDraft: string;
  /** The current version's unsent composer scratches (coerced to [] from the
   * optional PlanVersion field in toClientReview). Served on every GET so the
   * source view rehydrates the reviewer's line-anchored drafts on load. */
  composerScratches: PersistedScratch[];
  /** The current version's `agentCopyMatches`, coerced to false when absent. */
  agentCopyMatches: boolean;
  /** The approve variants this review offers; absent when it declared none. */
  approveVariants?: ApproveVariant[];
  createdAt: number;
  updatedAt: number;
  decision?: Decision;
}

/**
 * The cmux terminal pane an agent submitted a plan from, captured from the hook
 * process's CMUX_WORKSPACE_ID / CMUX_SURFACE_ID. Rides on the review record
 * because the daemon is long-lived and shared across sessions, so it never
 * inherits any one agent's cmux environment.
 */
export interface CmuxPane {
  workspaceId: string;
  surfaceId: string;
}

/** Body of POST /api/reviews (an incoming plan from the hook). */
export interface PlanInput {
  sessionId?: string;
  cwd?: string;
  plan?: string;
  /** The cmux pane this plan was submitted from, when the hook ran under cmux.
   * Absent otherwise — the integration is silently inert outside cmux. */
  cmux?: CmuxPane;
  /** Absolute path to the agent's on-disk plan file (Claude Code's
   * `~/.claude/plans/<name>.md`, surfaced as `tool_input.planFilePath`, or the file
   * passed as `path` to OpenCode's `caret_review_plan`). The Claude hook reviews
   * this file's text in preference to `plan`; caret rewrites it with the canonical
   * plan unless it changed since ingest. Absent for a review without a plan file
   * (Codex, an inline `plan`, `caret mcp`). */
  planFilePath?: string;
  /** The approve variants this review offers, in display order. `caret review`
   * declares them: the adapter's set, or the OpenCode v2 plugin's declaration.
   * Absent on a review from an older caret or a bare dev/e2e seed. */
  approveVariants?: ApproveVariant[];
  /** The adapter id of the agent that submitted this plan, stamped by `caret review`.
   * One daemon serves every agent on the machine, so agent-specific answers such as
   * the `/` skill list follow this rather than the daemon's own start-up adapter. */
  agent?: string;
  /** Every skill the submitting session reported it can reach, when its host reports
   * one: the Claude adapter reads it from the session transcript, and the OpenCode v2
   * plugin asks OpenCode. The daemon adds these to what the adapter finds on disk. */
  sessionSkills?: SessionSkill[];
}

/** Result of routing an incoming plan through the threading state machine. */
export interface RouteResult {
  id: string;
  action: "new" | "append";
  version: number;
  /** Stale pending reviews of the same session this routing expired (EXC-454). */
  expired: string[];
  /** False only when, at ingest, the daemon read the agent's plan file and found it
   * no longer holds the ingested plan; true otherwise (including a guard refusal or
   * fs failure, which warn on their own). Absent when the plan came without a plan
   * file. */
  planFileCurrent?: boolean;
}

/** `POST /api/reviews`' success body as the hook reads it. Every optional field may
 * be absent from an older daemon (mid-upgrade version skew). `version` is what the
 * hook sends back on `/decision` and `/expire`. `hasLiveClient` (EXC-559) reports
 * whether a UI tab is already polling the daemon. */
export type CreatedReview = Pick<RouteResult, "id" | "planFileCurrent"> &
  Partial<Pick<RouteResult, "version">> & {
    hasLiveClient?: boolean;
  };

/** What a plan's path reference turned out to be on disk. The filesystem is the
 * only thing that knows, so the parser never guesses from the token's shape —
 * not even from a trailing slash (EXC-916). */
export type FileRefKind = "file" | "directory";

/** Response of POST /api/reviews/:id/file-refs — for each requested candidate
 * path that resolves inside the review's cwd, what it resolved to. Keyed by the
 * path exactly as requested, so a caller can look up the span it came from; a
 * candidate that resolves to nothing is absent rather than present-and-null. */
export interface FileRefsResponse {
  resolved: Record<string, FileRefKind>;
}

/** One immediate child of a listed directory. */
export interface DirEntry {
  /** The entry's own name — never a path, so a row can't smuggle a traversal. */
  name: string;
  kind: FileRefKind;
  /** Present, and true, only on a directory the UI should not offer to expand:
   * one in the skip set (node_modules, dist, build, coverage, out) or a dotted
   * name. Advisory — the daemon still lists such a directory when asked for it
   * directly, because a plan is entitled to cite `node_modules/foo`. */
  skipped?: boolean;
}

/** Response of GET /api/reviews/:id/dir — one level of a directory a plan
 * referenced, so the folder preview expands lazily rather than shipping a whole
 * subtree (EXC-917).
 *
 * A level is a view, not an inventory: only files and directories are rows (a
 * symlink counts as whichever its target is, and one pointing out of the review's
 * cwd is dropped along with sockets and devices), and the tail past the cap is
 * not reachable through this route at all — `total` is what lets the UI say how
 * much it is not showing. */
export interface DirListing {
  /** The listed directory relative to the review's cwd (display + de-dup key),
   * empty for the cwd itself. */
  path: string;
  /** This level's entries, directories first then by name, capped at
   * `MAX_DIR_ENTRIES`. */
  entries: DirEntry[];
  /** Rows this level has before the cap, so the UI can say how many were elided.
   * Equal to `entries.length` when nothing was truncated. */
  total: number;
}

/**
 * Which of the search's two caps ended it early. The distinction has to reach the
 * reviewer because the remedy differs: `"results"` means narrowing the query
 * reaches the remaining matches, while `"scan"` means the walk gave up before the
 * end of the tree and the next query gives up in the same place.
 */
export type SearchStop = "results" | "scan";

/** Response of POST /api/reviews/:id/file-search — the files under the review's
 * cwd whose path subsequence-matches the query, for the feedback editors' `@`
 * completion (EXC-1175).
 *
 * Only paths cross this boundary, never file contents. */
export interface FileSearchResponse {
  /** Matching paths relative to the review's cwd, shallowest first and in name
   * order within a level. */
  paths: string[];
  /** Which cap ended the search, or null when it reached the end of the tree.
   * Deliberately carries no total, unlike `DirListing.total`: the walk stopped,
   * so there is nothing enumerated left to count. */
  stoppedAt: SearchStop | null;
}

/** A bounded, line-aware read excerpt of a plan-referenced file, served by GET
 * /api/reviews/:id/file for the hover preview (EXC-687). */
export interface FileExcerpt {
  /** The file's path relative to the review cwd (display + de-dup key). */
  path: string;
  /** Inferred shiki grammar name for highlighting, or "text" when unknown. */
  language: string;
  /** 1-based first line of the excerpt (inclusive). */
  startLine: number;
  /** 1-based last line of the excerpt (inclusive). */
  endLine: number;
  /** The excerpt's lines, in order. */
  lines: string[];
  /** Total line count of the file, so the UI can show "lines a–b of N". */
  totalLines: number;
}

/** One skill the reviewing agent can reach, offered by the feedback editors' `/`
 * completion so a reviewer cites a name the agent will actually recognize
 * (EXC-1176). Reference only — caret never executes a completed skill.
 *
 * Names only, and deliberately no description field: the list is enumerated for
 * every `/` keystroke, so carrying one would open every skill's file. A
 * highlighted row's description is a second round trip
 * (`SkillDescriptionResponse`). Served by GET /api/reviews/:id/skills. */
export interface SkillRef {
  /** The name to insert after `/`, in the exact form the agent must see — a
   * plugin skill carries its `plugin:` namespace, so the insertion identifies
   * exactly one skill. */
  name: string;
  /** An opaque, adapter-supplied label for where the name came from, shown beside
   * it so two sources offering the same bare name are told apart rather than one
   * silently winning. Which labels exist is each adapter's own business. */
  origin: string;
}

/** A skill the submitting agent's own session reported it can reach — including the
 * ones no skills dir holds, such as skills built into the host or served remotely.
 * Carries the description the host gave, which the daemon serves for a name the
 * adapter cannot describe from disk. */
export interface SessionSkill extends SkillRef {
  description?: string;
}

/** Body of GET /api/reviews/:id/skill-description — one enumerated skill's own
 * description, for the preview panel the `/` completion opens over the
 * highlighted name (EXC-1186).
 *
 * `null` is an ordinary answer rather than a failure: the skill says nothing
 * about itself, or names no file any root answers to. The field is present
 * either way, so the panel has one shape to render and the route keeps its 404
 * for the two things that really are absent — the review, and the capability. */
export interface SkillDescriptionResponse {
  description: string | null;
}

/** Body of POST /api/reviews/:id/resolve. */
export interface ResolveBody {
  behavior: Behavior;
  /** See Decision.feedback. */
  feedback?: string;
  /** The chosen approve variant's opaque id (see Decision.acceptMode). */
  acceptMode?: ApproveVariantId;
  /** The version the reviewer decided on; a stale one is refused. Absent = current. */
  version?: number;
}

/** Body of POST /api/config — the settings the UI may write into the user's
 * config.toml (EXC-1206). Deliberately narrow: the schema rejects anything outside
 * ConfigValues rather than stripping it. */
export type ConfigPatch = Partial<ConfigValues>;

/** Body of GET /api/config — the live value of every key POST /api/config writes. */
export interface ConfigValues {
  updates: { check: boolean };
  review: { band: boolean };
}

/** Body of PUT /api/reviews/:id/draft (the reviewer's working-copy autosave).
 * Each field is independently optional so a draft-only write never wipes
 * annotations (and vice versa). */
export interface DraftBody {
  annotations?: Annotation[];
  generalCommentDraft?: string;
  composerScratches?: PersistedScratch[];
  /** The plan version the version-scoped fields were composed against. When
   * present and stale (≠ the review's current version), the daemon drops the
   * scratch write, so a draft whose debounce raced a newly-arrived version can't
   * land its stale line anchors on the new version's text. */
  version?: number;
}

/**
 * GET /api/health identity body — the single wire shape for the daemon's
 * identity probe. Every field is optional: a pre-fix daemon or a non-caret
 * process squatting on the port may omit any of them, so consumers degrade
 * rather than assume. `stateDir` (world identity — an identifying path, NEVER
 * logged) and `instanceId` (per-boot opaque id) are the EXC-461 fields a hook
 * and the UI key on to tell daemons apart.
 */
export interface HealthIdentity {
  service?: string;
  version?: string;
  build?: string;
  commit?: string;
  stateDir?: string;
  instanceId?: string;
  /** True when the daemon runs from `bun run` dev source rather than a
   * production install (EXC-556). The UI shows a "local build" badge when set.
   * Derived from isCompiledBinary(): a production install — a compiled binary or
   * the npm bundle — reports false; `mise run dev`, the e2e harness, and a manual
   * `bun src/cli.ts` report true. */
  isDev?: boolean;
  /** True when the daemon was launched by `mise run dev --fresh` (EXC-781): the
   * UI resets its saved preferences (theme, onboarding) on boot to reproduce a
   * brand-new-user session. Present only in that dev mode; a production daemon
   * (CARET_FRESH unset) omits it entirely. */
  fresh?: boolean;
  /** Whether the active adapter's approval carries the reviewer's notes and comments
   * to the agent. Optional: a daemon that predates this field omits it, and the UI
   * then reads it as true. */
  approveCarriesNotes?: boolean;
  /** What to do after upgrading, in the words of the harness that spawned this daemon.
   * Absent on a resident daemon, whose adapter is only a default. */
  restartHint?: string;
  /** The daemon user's home directory, so the UI can write a path under it from `~`.
   * Identifying, like `stateDir`: never logged. */
  home?: string;
  /** True when the daemon stays up until told to stop rather than idle-exiting
   * (EXC-1164), so a peer knows which handoff protocol to speak. Three states:
   * `true` resident, `false` resident-aware but idle-exiting, absent means the
   * daemon predates the concept. */
  resident?: boolean;
  /** True when a supervisor manages the daemon's lifetime (CARET_SUPERVISED=1): the
   * service `caret install` registers, or the dev task. A hook cycles that service
   * rather than retiring its daemon; `caret serve` is resident without it. Absent means
   * the peer predates the field, and `resident` stands in. */
  supervised?: boolean;
  /** The active adapter's id — "claude" | "opencode" | "codex" | "pi" | "claude-mcp" — the "source"
   * the UI adapts to (EXC-791): e.g. an OpenCode session, whose single approve
   * variant renders a plain button rather than a split-button. Optional: a
   * daemon that predates the field, or declares none, omits it. */
  source?: string;
}

/**
 * GET /api/diagnostics body — the local daemon describing itself (EXC-842), to the
 * settings Advanced pane and to a direct read. Distinct from GET /api/health, a
 * cross-daemon identity probe.
 */
export interface DaemonDiagnostics {
  /** OS platform, CPU architecture, and runtime version (the `bun <semver>` string). */
  system: { platform: string; arch: string; runtime: string };
  /** Milliseconds the daemon has been running (now − boot). */
  uptimeMs: number;
  /** Whether the daemon stays up instead of idle-exiting (EXC-1164) — the value
   * /api/health also reports, repeated so one read covers residency and upkeep. */
  resident: boolean;
  /** Names of the upkeep tasks this daemon armed; empty when it armed none. */
  upkeep: string[];
  /** The live, hot-reloaded parsed settings, scrubbed through the shared
   * redact/core.ts DENY_KEYS walk (never a second redaction path). An opaque
   * graph — the pane narrows it. */
  settings: Record<string, unknown>;
  config: {
    /** Resolved config.toml path (configFile()). */
    path: string;
    exists: boolean;
    /** The CARET_* tunables currently set in the environment, in effect over the
     * file. Empty when none are set. */
    env: EnvOverride[];
  };
}

/** One CARET_* environment override in effect (EXC-842): its name and raw string
 * value, or a null value when it is set but invalid (ignored — the accessor
 * falls through to the file value, then the default). */
export interface EnvOverride {
  name: string;
  value: string | null;
}

/**
 * How a caret process is running, as `buildKind()` (src/lib/build-id.ts) reports it:
 * a self-contained compiled binary, the npm run-from-source bundle, or `bun run` dev.
 * Lives here rather than beside `buildKind()` because it rides the wire in
 * `UpdateReport` and the browser reaches it through `@core`.
 */
export type BuildKind = "binary" | "bundle" | "dev";

/** A theme file the daemon could not serve, or the themes folder itself when it cannot
 * be listed: its base name, and one line per problem. */
export interface ThemeFileError {
  file: string;
  messages: string[];
}

/** GET /api/themes: the valid custom themes and the files that failed, both in file-name order. */
export interface CustomThemes {
  themes: ThemeFile[];
  errors: ThemeFileError[];
}

/** POST /api/themes 200: the saved theme as parsed, and the folder's load errors after the write. */
export interface ThemeUpload {
  theme: ThemeFile;
  errors: ThemeFileError[];
  /** Files that also declare the id and could not be removed. While they remain, the folder
   * loads neither the saved theme nor them. */
  unremoved: string[];
}

/** The accent of the theme in each scheme's slot, as the review page shows them: the body
 * of PUT /api/accent, and the menubar card's tint in GET /api/stats. */
export interface SchemeAccents {
  light: string;
  dark: string;
}

/** POST /api/themes 400, 409, 413 or 500: why nothing was saved, one line per problem. */
export interface ThemeUploadRefusal {
  errors: string[];
}

/**
 * GET /api/update body — whether the running caret is behind, and what to do about
 * it (EXC-1205). The envelope carries the identity of the caret that was judged; the
 * verdict rides in `status`, so the three process constants are stated once instead
 * of on every union member.
 */
export interface UpdateReport {
  /** How this caret is running. Which upstream matters, and which upgrade command
   * applies, both follow from it. */
  install: BuildKind;
  /** The running version — `VERSION`. */
  version: string;
  /** The commit this caret was built from; "unknown" when the build baked none. */
  commit: string;
  /** Whether the daily check is on (`updates.check`), read live per request. Stated
   * explicitly rather than inferred from `status`, because a `dev` verdict outranks the
   * switch (see updateReportFor) and so masks it entirely — this is the only place the
   * switch's own value survives, and what the Settings toggle seeds itself from. */
  checkEnabled: boolean;
  status: UpdateStatus;
}

/**
 * What the update check concluded. `unavailable` and `unknown` are deliberately
 * distinct: the first means the check is deliberately off (a dev build, or the
 * `updates.check` opt-out), the second means it ran and could not tell. A UI
 * says nothing for the first and can offer a retry for the second.
 *
 * `command` rides on the wire rather than being derived client-side because the
 * daemon is the only party that knows how this caret was installed.
 */
export type UpdateStatus =
  | { kind: "unavailable"; reason: "dev" | "disabled" }
  | { kind: "current" }
  | { kind: "behind-release"; available: string; command: string }
  | { kind: "behind-commit"; aheadBy: number; command: string }
  | { kind: "unknown"; reason: string };

/**
 * GET /api/update/changes body — what the caret the user is behind would bring: the
 * skipped releases' notes for a bundle, the trunk commits since the build for a binary.
 */
export type UpdateChanges =
  | { kind: "releases"; releases: ReleaseNote[] }
  | { kind: "commits"; commits: TrunkCommit[]; more: number };

/** One skipped release: its `v`-stripped version and its Markdown notes. */
export interface ReleaseNote {
  version: string;
  body: string;
}

/** One trunk commit: its full sha, its message's first line, and the PR number its
 * squash-merge subject ends with, when it does. */
export interface TrunkCommit {
  sha: string;
  subject: string;
  pr: number | null;
}

/** Returns the current (latest) version of a review. */
export function currentVersion(review: Review): PlanVersion {
  const v = review.versions[review.versions.length - 1];
  if (!v) throw new Error(`review ${review.id} has no versions`);
  return v;
}

/** Flattens a Review into the client-facing shape. */
export function toClientReview(review: Review): ClientReview {
  const cur = currentVersion(review);
  return {
    id: review.id,
    sessionId: review.sessionId,
    cwd: review.cwd,
    title: review.title,
    status: review.status,
    version: cur.version,
    currentPlan: cur.plan,
    annotations: cur.annotations,
    versions: review.versions,
    generalCommentDraft: review.generalCommentDraft ?? "",
    composerScratches: cur.composerScratches ?? [],
    agentCopyMatches: cur.agentCopyMatches ?? false,
    approveVariants: review.approveVariants,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    decision: review.decision,
  };
}
