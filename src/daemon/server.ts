// The caret daemon: a single Bun.serve that holds reviews in memory, serves the
// built UI (index document plus its hashed sibling assets), and bridges the hook's
// long-poll to the browser's decision. When it steps down, idle or drained, is
// liveness.ts's call.

import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { type ConfigRefusal, createConfigWriter } from "@/config/config-write.ts";
import { deriveIdleTimeoutSec } from "@/config/constants.ts";
import { configFile, ensureStateDir, themesDir } from "@/config/paths.ts";
import { DEFAULTS } from "@/config/settings.ts";
import { connectHostname } from "@/daemon/address.ts";
import { authGate } from "@/daemon/auth.ts";
import {
  isClientLive,
  isCrossOrigin,
  isForeignHost,
  isForwardedHttps,
  isSafeMethod,
  LIVE_CLIENT_WINDOW_MS,
  ownAddress,
  ownNames,
} from "@/daemon/guards.ts";
import { createLiveness, type LivenessDeps } from "@/daemon/liveness.ts";
import { logReviewText } from "@/daemon/review-text-log.ts";
import {
  ConfigPatchSchema,
  DraftBodySchema,
  FileRefsBodySchema,
  FileSearchBodySchema,
  MAX_FILE_REFS,
  malformedLineAnchor,
  PlanInputSchema,
  parseBody,
  ResolveBodySchema,
  VersionQuerySchema,
} from "@/daemon/schemas.ts";
import { loadOrMintToken } from "@/daemon/token.ts";
import { type DaemonLock, IDENTITY, isCompiledBinary } from "@/lib/build-id.ts";
import { markPaneRead as clearCmuxMark } from "@/lib/cmux.ts";
import { type CaretLogger, noopLogger, shortId } from "@/lib/log.ts";
import {
  type ApproveVariant,
  type ApproveVariantId,
  type CmuxPane,
  type ConfigValues,
  currentVersion,
  type DaemonDiagnostics,
  type Decision,
  type DraftBody,
  type FileRefKind,
  type FileRefsResponse,
  type HealthIdentity,
  type PlanInput,
  type ReleaseNote,
  type ResolveBody,
  type Review,
  type RouteResult,
  type SkillDescriptionResponse,
  type SkillRef,
  type ThemeUpload,
  toClientReview,
  type UpdateChanges,
  type UpdateReport,
} from "@/lib/types.ts";
import { listDirectory } from "@/plan/directory.ts";
import { isFileTooLargeToPreview, readFileExcerpt, resolveInCwd } from "@/plan/excerpt.ts";
import { searchFiles } from "@/plan/file-search.ts";
import { createDecisions } from "@/review/decisions.ts";
import { reportedDescription, withSessionSkills } from "@/review/session-skills.ts";
import { type ReviewStats, verdictOf } from "@/review/stats.ts";
import type { Store } from "@/review/store.ts";
import { routeIncomingPlan } from "@/review/threading.ts";
import { isSupervised } from "@/service/manager.ts";
import { type AccentStore, SchemeAccentsSchema } from "@/theme/accent.ts";
import { loadCustomThemes, MAX_THEME_FILE_BYTES, THEME_FILE_TOO_LARGE } from "@/theme/load.ts";
import { createThemeWriter, type ThemeSaveRefusal, type ThemeWriter } from "@/theme/save.ts";
import type { UiAssets } from "@/ui/assets.ts";
import { MAX_BODY_BYTES, parseUiLogBatch } from "@/ui/log-bridge.ts";

const PLACEHOLDER_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>caret</title></head><body><div id="app">caret daemon — UI not built yet</div></body></html>`;

// The index document is served with no-cache so a redeploy never references stale
// hashed assets; hashed siblings under /assets/* are content-addressed, so they
// get a long immutable cache. (Vite's documented hashing guidance.)
const INDEX_CACHE_CONTROL = "no-cache";
const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
const INDEX_PATH = "/index.html";

/** How many candidate paths handleFileRefs resolves at once. Big enough that a
 * plan's worth of references still costs a handful of round trips rather than
 * hundreds; small enough that the burst of open file descriptors stays ordinary
 * even at MAX_FILE_REFS. */
const FILE_REF_BATCH = 64;

const REFUSAL_STATUS = { invalid: 400, conflict: 409, unwritable: 500 } as const satisfies Record<
  ThemeSaveRefusal,
  number
>;

/** How long a stepping-down daemon waits for in-flight writes and unread decisions
 * before it releases the port anyway. Must stay under the supervisors'
 * SIGTERM→SIGKILL grace (the plist's ExitTimeOut, and systemd's 90s default, which the
 * unit leaves in place) and ensureDaemon's supervisor window (`SUPERVISOR_WINDOW_MS`,
 * src/daemon/lifecycle.ts), which a cycled service's successor and the re-post after a
 * 503 both have to arrive inside. */
export const DRAIN_DEADLINE_MS = 5_000;

/** Decides whether an incoming plan starts a new review or appends a version.
 * The router owns the review record (created vs appended), so it receives the
 * daemon's logger. */
export type RoutePlan = (input: PlanInput, store: Store, log?: CaretLogger) => Promise<RouteResult>;

export interface CreateServerOptions {
  store: Store;
  port?: number;
  /** Idle auto-shutdown delay (ms), ignored when `resident`; defaults to the schema default.
   * runDaemon passes the env/file-resolved value (settings.idleMs) captured at boot. */
  idleMs?: number;
  /** Decision long-poll heartbeat window (ms); defaults to the schema default.
   * runDaemon passes the env/file-resolved value (settings.heartbeatMs)
   * captured at boot. */
  heartbeatMs?: number;
  /** Drain deadline (ms); defaults to DRAIN_DEADLINE_MS. A test seam: runDaemon
   * keeps the default, which is what fits inside the supervisors' stop grace. */
  drainMs?: number;
  /** Stay up until told to stop instead of idle-exiting (EXC-1164), published in
   * /api/health. runDaemon passes what its entry point decided.
   * Defaults false; a daemon that predates the field omits it on the wire. */
  resident?: boolean;
  /** The resolved UI asset set (src/ui/assets.ts loadUiAssets): its URL paths form the
   * exact-match allowlist the daemon serves, and each path reads through Bun.file
   * (carrying its MIME). Omitted (default) means no UI — `GET /` serves the
   * built-in placeholder and every other UI path 404s. */
  assets?: UiAssets;
  onShutdown?: () => void;
  routePlan?: RoutePlan;
  /** Path to the user's config.toml, the file POST /api/config edits; defaults to
   * paths.configFile(). */
  configPath?: string;
  /** The folder /api/themes reads and writes; defaults to paths.themesDir(). */
  themesDir?: string;
  /** Saves POST /api/themes uploads; defaults to createThemeWriter(themesDir). A test seam. */
  themeWriter?: ThemeWriter;
  /** Single-instance lock file path. When set, the daemon writes the lock on a
   * successful bind and removes it on stop(); omitted (default) means no lock is
   * managed. */
  lockPath?: string;
  /** Daemon token file. When set, auth is on: every request needs the token, which is
   * loaded from this file at construction, or minted into it when missing. Throws at
   * construction when the file exists but holds no readable token. */
  tokenFile?: string;
  /** Bind address (an IP literal or localhost, IPv6 unbracketed); defaults to 127.0.0.1. */
  hostname?: string;
  /** Extra names the Host and CSRF guards admit on any port (`daemon.hostnames`). Each
   * must already be a lowercase URL hostname (IPv6 bracketed), as that key's schema
   * produces: the guard compares them against `new URL(...).hostname`. */
  hostnames?: readonly string[];
  /** Build fingerprint (paths.buildHash of the served UI) reported in
   * /api/health and recorded in the lock, so a newer caret can detect staleness. */
  buildId?: string;
  /** Content digest of the served UI asset set (build-id.ts buildHash), emitted
   * as a strong ETag so `If-None-Match` can answer 304 (EXC-1218). One digest
   * covers every path — a rebuild invalidates the whole set, which costs nothing
   * because /assets/* names are content-addressed and only /index.html is
   * revalidated. Deliberately not `buildId`: that fingerprints the binary, so a
   * UI-only rebuild under the npm bundle would 304 a stale index. Snapshotted at
   * boot though bodies are read per request, so a ui/dist rewritten under a live
   * daemon serves new bytes under the old validator until it restarts. Omitted
   * (default) means no validator and no conditional handling. */
  assetDigest?: string;
  /** Commit the server runs from (build-id.ts resolveCommit), reported in the listen
   * record so daemon.log ties a boot back to a source revision (EXC-452). */
  commit?: string;
  /** The daemon's resolved state dir — its world identity (EXC-461), reported
   * in /api/health and recorded in the lock so a hook can refuse to
   * cross-attach to a foreign world. Identifying (contains the username):
   * never logged — the listen record carries instanceId instead. */
  stateDir?: string;
  /** Per-boot opaque id (EXC-461). /api/health carries it for the UI's swap
   * detection; the lock and listen-record copies tie a lock file and a
   * daemon.log boot back to the same boot for diagnostics. Safe to log. */
  instanceId?: string;
  /** Whether the active adapter's approval carries notes to the agent, published
   * in /api/health. Omitted (default) means the field is absent from the health body. */
  approveCarriesNotes?: boolean;
  /** The active adapter's id (e.g. "claude" | "opencode" | "pi"), published in
   * /api/health as `source` so the UI can adapt to the environment — e.g. an
   * OpenCode session (EXC-791). Omitted (default) drops the field from the body. */
  source?: string;
  /** Enumerate the skills `agent` can reach for a review rooted at `cwd`, served by
   * GET /api/reviews/:id/skills (EXC-1176) so the feedback editors can complete `/`
   * names. `agent` is the one the review recorded as its submitter, undefined for a
   * review that recorded none. Omitted (default) → the route 404s; the e2e fixture
   * daemon deliberately leaves it unwired rather than enumerating the developer's
   * own skills. runDaemon wires that agent's adapter's `listSkills`. */
  listSkills?: (cwd: string, agent: string | undefined) => Promise<SkillRef[]>;
  /** Read one enumerated skill's own description, served by
   * GET /api/reviews/:id/skill-description (EXC-1186) so the `/` completion's
   * preview panel can say what the highlighted name does. Omitted (default) → the
   * route 404s, and the e2e fixture daemon leaves it unwired for the reason it
   * leaves `listSkills` unwired. `agent` is as `listSkills` gets it. runDaemon wires
   * that agent's adapter's `readSkillDescription`. */
  readSkillDescription?: (
    cwd: string,
    skill: SkillRef,
    agent: string | undefined,
  ) => Promise<string | null>;
  /** A thunk returning the DaemonDiagnostics served by GET /api/diagnostics (EXC-842).
   * Omitted (default) → the route 404s. runDaemon wires the prod thunk, which reads
   * live settings so a config edit hot-reloads. */
  diagnostics?: () => DaemonDiagnostics;
  /** A thunk returning whether the running caret is behind, served by GET /api/update
   * (EXC-1205): the install kind, the running version/commit, and the verdict. Omitted
   * (default) → the route 404s. runDaemon wires a thunk over a locally held status —
   * reading it never triggers a network call. The e2e fixture daemon wires a synthetic
   * one (EXC-1207): the UI reads this route on every load, so an unwired route there
   * would 404 into every spec's page load. */
  updateReport?: () => UpdateReport | Promise<UpdateReport>;
  /** A thunk answering GET /api/config with the live config values. Omitted → 404.
   * runDaemon wires it, and the e2e fixture daemon must too: App reads this route on
   * every load. */
  configValues?: () => ConfigValues;
  /** A thunk answering GET /api/stats with the tally of every persisted review, for the
   * menubar app's card. Synchronous, since the route is unbracketed. Omitted → 404. */
  reviewStats?: () => ReviewStats;
  /** Where PUT /api/accent keeps the review page's accents, which GET /api/stats then
   * serves to the menubar app. Omitted → PUT 404s and the stats carry no accent. */
  accentStore?: AccentStore;
  /** A thunk answering GET /api/update/changes (EXC-1452): what the caret the user is
   * behind would bring, fetched from GitHub on request. Null → 502. Omitted → 404. */
  updateChanges?: () => Promise<UpdateChanges | null>;
  /** A reader answering GET /api/update/notes?since=: the release notes from `since` up to
   * the running version, fetched from GitHub on request. Null → 502. Omitted → 404. */
  releaseNotes?: (since: string) => Promise<ReleaseNote[] | null>;
  /** The active harness's post-upgrade instruction, published in /api/health.
   * Omitted drops the field from the body. */
  restartHint?: string;
  /** The daemon user's home directory, published in /api/health so the UI can write a
   * path under it from `~`. Identifying, like `stateDir`: never logged. Omitted drops
   * the field from the body. */
  home?: string;
  /** Called after a landed POST /api/config patch whose `updates.check` is `true`
   * (EXC-1210). A user action is exactly what the 24h throttle's constraint permits a
   * call for, so runDaemon wires it to the same check boot runs — without it, a reviewer
   * who opted out long ago would wait a whole daemon lifetime for a verdict. The daemon
   * does not read the prior value, so a redundant write of `true` fires it too; the
   * throttle is what bounds the cost. Fire-and-forget — it never delays the response.
   * Omitted (default) → the flip just lands. */
  onUpdatesEnabled?: () => void;
  /** Clear the unread mark on the cmux pane a review was submitted from
   * (EXC-961). Defaults to the real spawn; injectable so tests assert on the
   * argv without spawning. Fire-and-forget — it never delays a response. */
  markPaneRead?: (pane: CmuxPane) => void;
  /** Log what each resolve sends the agent (review-text-log.ts). Reviewer prose and
   * plan text, so only `mise run dev` turns it on. Omitted (default) → never logged. */
  logReviewText?: boolean;
  /** Leveled lifecycle logger (see log.ts CaretLogger); defaults to a no-op so
   * tests stay quiet. Lifecycle events log at info, handler failures at error. */
  log?: CaretLogger;
  /** Called when a long-poll parks on the decision pipe: GET /api/reviews/:id/decision
   * found no recorded decision and is now awaiting one (EXC-468). Injectable so a test
   * orders its resolve inside the heartbeat window instead of sleeping through it.
   * Omitted (default) → nobody observes the parking. */
  onDecisionAwaited?: (id: string) => void;
  /** Schedule the idle-shutdown timer; injectable so tests fire it deterministically
   * instead of racing a real delay. Defaults to setTimeout. */
  setIdleTimer?: LivenessDeps["setIdleTimer"];
  /** Cancel a scheduled idle-shutdown timer. Defaults to clearTimeout. */
  clearIdleTimer?: LivenessDeps["clearIdleTimer"];
}

export interface CaretServer {
  port: number;
  stop(): void;
  /** Step down without cutting a decision short: refuse new reviews, let in-flight
   * writes land and unread decisions reach their hooks, then stop() and
   * onShutdown() — bounded by drainMs. Idempotent. */
  drain(): void;
}

/** The createServer options resolved against their defaults once, so the route
 * handlers and lifecycle close over a single config object instead of a dozen
 * destructured locals. */
interface ResolvedOptions {
  store: Store;
  idle: number;
  heartbeat: number;
  drainMs: number;
  resident: boolean;
  assets: UiAssets | undefined;
  onShutdown: () => void;
  routePlan: RoutePlan;
  configPath: string;
  themesDir: string;
  themeWriter: ThemeWriter;
  lockPath: string | undefined;
  tokenFile: string | undefined;
  hostname: string;
  hostnames: readonly string[];
  buildId: string | undefined;
  assetDigest: string | undefined;
  commit: string | undefined;
  stateDir: string | undefined;
  instanceId: string | undefined;
  approveCarriesNotes: boolean | undefined;
  source: string | undefined;
  listSkills: CreateServerOptions["listSkills"];
  readSkillDescription: CreateServerOptions["readSkillDescription"];
  diagnostics: (() => DaemonDiagnostics) | undefined;
  updateReport: (() => UpdateReport | Promise<UpdateReport>) | undefined;
  configValues: (() => ConfigValues) | undefined;
  reviewStats: (() => ReviewStats) | undefined;
  accentStore: AccentStore | undefined;
  updateChanges: (() => Promise<UpdateChanges | null>) | undefined;
  releaseNotes: ((since: string) => Promise<ReleaseNote[] | null>) | undefined;
  restartHint: string | undefined;
  home: string | undefined;
  onUpdatesEnabled: (() => void) | undefined;
  onDecisionAwaited: ((id: string) => void) | undefined;
  markPaneRead: (pane: CmuxPane) => void;
  logReviewText: boolean;
  log: CaretLogger;
}

function resolveOptions(opts: CreateServerOptions): ResolvedOptions {
  const dir = opts.themesDir ?? themesDir();
  return {
    store: opts.store,
    idle: opts.idleMs ?? DEFAULTS.daemon.idle_ms,
    heartbeat: opts.heartbeatMs ?? DEFAULTS.daemon.heartbeat_ms,
    drainMs: opts.drainMs ?? DRAIN_DEADLINE_MS,
    // A caller that never mentions residency idle-exits: runDaemon decides it.
    resident: opts.resident ?? false,
    assets: opts.assets,
    onShutdown: opts.onShutdown ?? (() => process.exit(0)),
    routePlan: opts.routePlan ?? routeIncomingPlan,
    configPath: opts.configPath ?? configFile(),
    themesDir: dir,
    themeWriter: opts.themeWriter ?? createThemeWriter(dir),
    lockPath: opts.lockPath,
    tokenFile: opts.tokenFile,
    hostname: opts.hostname ?? "127.0.0.1",
    hostnames: opts.hostnames ?? [],
    buildId: opts.buildId,
    assetDigest: opts.assetDigest,
    commit: opts.commit,
    stateDir: opts.stateDir,
    instanceId: opts.instanceId,
    approveCarriesNotes: opts.approveCarriesNotes,
    source: opts.source,
    listSkills: opts.listSkills,
    readSkillDescription: opts.readSkillDescription,
    diagnostics: opts.diagnostics,
    updateReport: opts.updateReport,
    configValues: opts.configValues,
    reviewStats: opts.reviewStats,
    accentStore: opts.accentStore,
    updateChanges: opts.updateChanges,
    releaseNotes: opts.releaseNotes,
    restartHint: opts.restartHint,
    home: opts.home,
    onUpdatesEnabled: opts.onUpdatesEnabled,
    onDecisionAwaited: opts.onDecisionAwaited,
    markPaneRead: opts.markPaneRead ?? ((pane) => clearCmuxMark(pane, { log: opts.log })),
    logReviewText: opts.logReviewText ?? false,
    log: opts.log ?? noopLogger,
  };
}

// A request matched to one of the :id sub-routes, with the review id decoded and
// the optional sub-path split out. The trailing `$` is what keeps /file from
// swallowing the /file-refs and /file-search prefixes: a /file match cannot then
// reach end-of-input, so the engine backtracks into the longer alternative. The
// order the literals appear in is therefore NOT load-bearing — a route added in
// the wrong place still matches.
interface IdRoute {
  id: string;
  sub: string | undefined;
}

const ID_ROUTE_RE =
  /^\/api\/reviews\/([^/]+)(\/decision|\/resolve|\/draft|\/expire|\/seen|\/file-refs|\/file-search|\/file|\/dir|\/skills|\/skill-description)?$/;

/** Match an /api/reviews/:id[/sub] path, decoding the id; null for any other path
 * or an id that doesn't decode. */
function matchIdRoute(path: string): IdRoute | null {
  const m = path.match(ID_ROUTE_RE);
  if (!m) return null;
  try {
    return { id: decodeURIComponent(m[1] as string), sub: m[2] };
  } catch {
    return null;
  }
}

/** An /api/reviews/:id request: the decoded id, its sub-route, and the daemon
 * logger bound to that review. */
interface ReviewRoute extends IdRoute {
  log: CaretLogger;
}

// A request as handle() resolved it for dispatch: the :id route its path matched.
interface Routed {
  method: string;
  path: string;
  route: ReviewRoute | null;
}

/** Whether an If-None-Match header names `etag`. The header is a comma-separated
 * candidate list compared weakly, so `W/"x"` and `"x"` both match `"x"`. `*` is
 * not honoured — no browser sends it on a GET, and falling through to a 200 is
 * the safe answer. */
function ifNoneMatchHit(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag);
}

/** Whether a hook or tab is acting on a version the review has since moved past. A
 * missing version is taken as current: older hooks, older tabs and `caret reconcile`
 * send none. */
function isStaleVersion(review: Review | undefined, version: number | undefined): boolean {
  return (
    review !== undefined && version !== undefined && currentVersion(review).version !== version
  );
}

/** Whether the review offers approve variant `id`. A plain resolve (no id) and a review
 * that declared no variants (one from an older caret, or a bare seed) accept any. */
function offersVariant(
  declared: readonly ApproveVariant[] | undefined,
  id: ApproveVariantId | undefined,
): boolean {
  return id === undefined || declared === undefined || declared.some((v) => v.id === id);
}

/** The GET routes the menubar app reads, answered outside the liveness bracket. */
const MENUBAR_READS: ReadonlySet<string> = new Set(["/api/pending", "/api/stats"]);

function expiredDeny(): Decision {
  return {
    behavior: "deny",
    feedback: "caret: this review expired before a decision; denying so no unreviewed plan ships.",
    failsafe: true,
    decidedAt: Date.now(),
  };
}

function versionQuery(req: Request): number | undefined {
  return VersionQuerySchema.parse(new URL(req.url).searchParams.get("version") ?? undefined);
}

export function createServer(opts: CreateServerOptions): CaretServer {
  const cfg = resolveOptions(opts);
  const { store, idle, heartbeat, resident, assets, onShutdown, routePlan, configPath, log } = cfg;
  const { buildId, assetDigest, commit, stateDir, instanceId } = cfg;
  const { approveCarriesNotes, source, lockPath } = cfg;
  const { awaitDecision, resolveDecision, clearDecision, openDecisionCount, unreadDecisionCount } =
    createDecisions(log);

  const configWriter = createConfigWriter(configPath);
  const { themeWriter } = cfg;
  const token = cfg.tokenFile === undefined ? null : loadOrMintToken(cfg.tokenFile);
  const names = ownNames(connectHostname(cfg.hostname), cfg.hostnames);

  // Wait for a decision but no longer than `ms` — resolves to null on timeout so
  // the handler can return a 204 heartbeat. The pending promise is left intact
  // (not settled or cleared) so the next poll reuses it.
  function raceDecision(id: string, ms: number): Promise<Decision | null> {
    return new Promise<Decision | null>((resolve) => {
      const t = setTimeout(() => resolve(null), ms);
      awaitDecision(id).then((d) => {
        clearTimeout(t);
        resolve(d);
      });
      cfg.onDecisionAwaited?.(id);
    });
  }

  // Last time a UI client polled GET /api/reviews — the live-client signal the
  // hook reads to skip foregrounding the browser (EXC-559). 0 = never polled
  // (or retracted by a tab-close beacon, see handleUiGone).
  let lastReviewsPollAt = 0;
  // A UI tab counts as present while its last poll is within the live-client
  // window. Gates idle shutdown (an on-demand daemon's; EXC-562): a throttled-but-open
  // tab must not get the daemon shut from under it, since a respawn forgets the tab and
  // the next plan would open a redundant browser tab.
  const uiPresent = () => isClientLive(lastReviewsPollAt, Date.now(), LIVE_CLIENT_WINDOW_MS);

  // stop()'s own guard, apart from liveness's: runDaemon's signal paths call stop() too,
  // and a repeat must not unlink a lock a successor daemon has written since.
  let stopped = false;
  const liveness = createLiveness({
    idleMs: idle,
    drainMs: cfg.drainMs,
    resident,
    pendingCount: () => store.pendingCount(),
    openDecisionCount,
    unreadDecisionCount,
    uiPresent,
    release: () => {
      stop();
      onShutdown();
    },
    log,
    setIdleTimer: opts.setIdleTimer,
    clearIdleTimer: opts.clearIdleTimer,
  });

  function notFound() {
    return new Response("not found", { status: 404 });
  }

  function versionConflict() {
    return new Response("superseded by a newer version", { status: 409 });
  }

  function tooLarge() {
    return new Response("too large", { status: 413 });
  }

  // GET /api/health — the daemon's identity signature.
  function handleHealth(): Response {
    // Undefined fields are dropped from the JSON, so a daemon missing any reports
    // the bare {service, version}. `isDev` (EXC-556), `resident` (EXC-1164) and
    // `supervised` (EXC-1251) are the exceptions: always booleans, so an absent field
    // means the peer predates them rather than that this daemon had nothing to say.
    const body: HealthIdentity = {
      ...IDENTITY,
      build: buildId,
      commit,
      stateDir,
      instanceId,
      isDev: !isCompiledBinary(),
      resident,
      supervised: isSupervised(),
      // Only the dev --fresh boot sets CARET_FRESH; production omits the field
      // entirely so the wire stays byte-identical there (EXC-781).
      ...(process.env.CARET_FRESH === "1" ? { fresh: true } : {}),
      ...(approveCarriesNotes === undefined ? {} : { approveCarriesNotes }),
      // The active adapter's id (EXC-791): the "source" the UI adapts to. Absent
      // when the daemon declares none.
      ...(source ? { source } : {}),
      ...(cfg.restartHint ? { restartHint: cfg.restartHint } : {}),
      ...(cfg.home ? { home: cfg.home } : {}),
    };
    return Response.json(body);
  }

  // GET /api/diagnostics — the daemon describing itself (DaemonDiagnostics, EXC-842).
  // Distinct from /api/health, a cross-daemon identity probe. With no diagnostics thunk
  // wired (default; e.g. a bare test daemon) the route 404s, like any absent optional
  // capability.
  function handleDiagnostics(): Response {
    if (!cfg.diagnostics) return notFound();
    return Response.json(cfg.diagnostics());
  }

  // GET /api/config — the live value of every key POST /api/config writes, so the
  // settings toggles seed from the file rather than a default. Unwired → 404.
  function handleGetConfig(): Response {
    if (!cfg.configValues) return notFound();
    return Response.json(cfg.configValues());
  }

  // GET /api/pending — how many reviews await a decision, for the menubar app (EXC-2392).
  // Unlike GET /api/reviews it stamps no UI presence: a poll here is not an open tab.
  function handlePending(): Response {
    return Response.json({ pending: store.pendingCount() });
  }

  // GET /api/stats — the running version and the review tally, for the menubar app's card,
  // read each time its menu opens. Like GET /api/pending it stamps no UI presence.
  function handleStats(): Response {
    if (!cfg.reviewStats) return notFound();
    const accent = cfg.accentStore?.read();
    return Response.json({
      version: IDENTITY.version,
      ...cfg.reviewStats(),
      ...(accent ? { accent } : {}),
    });
  }

  // PUT /api/accent — the review page reporting its two theme slots' accents, on load and
  // on every change, for the menubar app's card.
  async function handleAccent(req: Request): Promise<Response> {
    if (!cfg.accentStore) return notFound();
    const parsed = SchemeAccentsSchema.safeParse(await req.json().catch(() => undefined));
    if (!parsed.success)
      return Response.json({ error: "expected { light, dark } hex colors" }, { status: 400 });
    await cfg.accentStore.write(parsed.data);
    return new Response(null, { status: 204 });
  }

  // GET /api/update — whether the caret this daemon is, is behind (EXC-1205): the
  // install kind, the running version/commit, whether the check is on, and the verdict
  // with the command that would take the upgrade. The thunk reads a verdict the daemon
  // already holds, so serving this never makes a network call — it is allowed to be
  // async so a future source may do I/O.
  // With no thunk wired (default; e.g. a bare test daemon) the route 404s, like any
  // absent optional capability.
  async function handleUpdate(): Promise<Response> {
    if (!cfg.updateReport) return notFound();
    return Response.json(await cfg.updateReport());
  }

  // GET /api/update/changes — what the skipped releases or trunk commits bring
  // (EXC-1452). Unlike /api/update this may reach GitHub; the thunk caches.
  async function handleUpdateChanges(): Promise<Response> {
    if (!cfg.updateChanges) return notFound();
    const changes = await cfg.updateChanges();
    return changes ? Response.json(changes) : new Response("upstream unavailable", { status: 502 });
  }

  // GET /api/update/notes?since= — the release notes an upgrade from `since` brought.
  // Like /api/update/changes this may reach GitHub; a missing `since` selects nothing.
  async function handleReleaseNotes(req: Request): Promise<Response> {
    if (!cfg.releaseNotes) return notFound();
    const notes = await cfg.releaseNotes(new URL(req.url).searchParams.get("since") ?? "");
    return notes ? Response.json(notes) : new Response("upstream unavailable", { status: 502 });
  }

  // GET /api/themes — the user's custom themes plus a per-file error for each file
  // that fails, read fresh from the folder on every request (EXC-1980).
  async function handleThemes(): Promise<Response> {
    return Response.json(await loadCustomThemes(cfg.themesDir));
  }

  // POST /api/themes — save an uploaded theme file as `<id>.json`, validated as the
  // folder load validates (EXC-1982). Every refusal is JSON `{ errors }`, the 413
  // included, so the UI renders one shape.
  async function handleUploadTheme(req: Request): Promise<Response> {
    const refuse = (status: number, errors: string[]) => Response.json({ errors }, { status });
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_THEME_FILE_BYTES) {
      log.warn("themes", "theme upload refused", { reason: "too large" });
      return refuse(413, [THEME_FILE_TOO_LARGE]);
    }
    const text = await req.text();
    if (Buffer.byteLength(text, "utf-8") > MAX_THEME_FILE_BYTES) {
      log.warn("themes", "theme upload refused", { reason: "too large" });
      return refuse(413, [THEME_FILE_TOO_LARGE]);
    }
    const saved = await themeWriter.save(text);
    if (!saved.ok) {
      if (saved.reason === "unwritable") {
        log.warn("themes", "theme folder write failed", { errno: saved.code });
      } else {
        log.warn("themes", "theme upload refused", { reason: saved.reason });
      }
      return refuse(REFUSAL_STATUS[saved.reason], saved.errors);
    }
    const { theme, unremoved } = saved;
    if (unremoved.length > 0) {
      log.warn("themes", "theme saved, old files left", {
        errno: saved.code,
        count: unremoved.length,
      });
    } else {
      log.debug("themes", "theme saved");
    }
    const { errors } = await loadCustomThemes(cfg.themesDir);
    return Response.json({ theme, errors, unremoved } satisfies ThemeUpload);
  }

  // POST /api/retire — graceful single-instance retire (EXC-406): a newer caret
  // asks this daemon to step down so it can take over the port. Loopback-guarded
  // by the cross-origin check in the wrapper. Pending reviews are already
  // write-through to disk (store), so they rehydrate on the next daemon's start.
  // It steps down through drain(), so a repeat retire mid-drain is a plain 200.
  function handleRetire(): Response {
    log.info("retire", "retire requested");
    liveness.drain();
    return new Response(null, { status: 200 });
  }

  const etagValue = assetDigest ? `"${assetDigest}"` : undefined;

  // A 304 repeats ETag and Cache-Control so the client can refresh its stored
  // freshness; Content-Type is representation metadata a bodiless response omits.
  function assetResponse(
    req: Request,
    body: BodyInit,
    cacheControl: string,
    contentType?: string,
  ): Response {
    const headers: Record<string, string> = { "Cache-Control": cacheControl };
    if (etagValue) {
      headers.ETag = etagValue;
      if (ifNoneMatchHit(req.headers.get("If-None-Match"), etagValue)) {
        return new Response(null, { status: 304, headers });
      }
    }
    if (contentType) headers["Content-Type"] = contentType;
    return new Response(body, { headers });
  }

  // GET / or /index.html — the UI's index document, served with no-cache so a
  // redeploy never references stale hashed asset names. Falls back to the
  // built-in placeholder when the asset set carries no index (dev / fresh checkout).
  function handleIndex(req: Request): Response {
    const file = assets?.file(INDEX_PATH);
    // Unvalidated: the placeholder is not in the asset set, so the set's digest
    // says nothing about it — and its bytes differ across caret versions.
    if (!file) {
      return new Response(PLACEHOLDER_HTML, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": INDEX_CACHE_CONTROL,
        },
      });
    }
    return assetResponse(req, file, INDEX_CACHE_CONTROL, "text/html; charset=utf-8");
  }

  // GET <path> for a non-index manifest key — a hashed sibling asset (JS/CSS/
  // fonts). The path must be an exact manifest key (the allowlist), never
  // resolved against the filesystem, so traversal is impossible by construction.
  // Bun.file carries the asset's MIME. Only content-addressed /assets/* names
  // earn the long immutable cache; any other served file (e.g. a public/-copied
  // favicon, not content-hashed) gets no-cache so a redeploy is re-fetched.
  // Returns null for an unknown path so dispatch falls through to its uniform 404.
  //
  // Not a Bun.serve() directory route: `routes` are matched ahead of `fetch`, so
  // such a route would never reach `isForeignHost` in `handle`, and the compiled
  // binary embeds its assets with no directory to point `dir` at.
  function handleAsset(req: Request, path: string): Response | null {
    if (!assets) return null;
    const file = assets.file(path);
    if (!file) return null;
    const cacheControl = path.startsWith("/assets/") ? ASSET_CACHE_CONTROL : INDEX_CACHE_CONTROL;
    return assetResponse(req, file, cacheControl);
  }

  // POST /api/reviews — an incoming plan from the hook.
  async function handleCreateReview(
    req: Request,
    bindRequestLog: (ownerLog: CaretLogger) => void,
  ): Promise<Response> {
    if (liveness.isDraining()) {
      // 503 is postReview's re-post signal — keep it for draining only. The warn records
      // the refusal on this side.
      log.warn("drain", "review refused: draining");
      return new Response("draining", { status: 503 });
    }
    const body = await parseBody(req, PlanInputSchema);
    // Without a sessionId the router invents an anon id no hook record carries.
    const reqLog = body.sessionId ? log.child({ sessionId: body.sessionId }) : log;
    bindRequestLog(reqLog);
    // The router logs the review record (created vs appended) itself.
    const routing = await routePlan(body, store, reqLog);
    // Drop superseded reviews' unsettled long-poll entries — their hooks have
    // given up (or will, at their own timeout), and a lingering unsettled entry
    // pins openDecisionCount, blocking idle shutdown (EXC-454). A still-polling
    // hook re-creates its entry per heartbeat, but that's bounded by its
    // timeout, whose /expire clears it for good.
    for (const staleId of routing.expired) clearDecision(staleId);
    // An append can follow a rejected latest (a settled decision to drop) or a
    // still-pending one (an abandoned long-poll entry to drop) — either way the
    // revision's long-poll must await a fresh decision, not the stale entry
    // (EXC-590). routeIncomingPlan already cleared the store decision
    // (r.decision = undefined); this is its in-memory analog.
    if (routing.action === "append") clearDecision(routing.id);
    // Tell the hook whether a UI tab is already listening (polled recently): if
    // so it skips foregrounding the browser, so an open backgrounded tab's
    // away-gated desktop notification isn't pre-empted (EXC-559).
    const hasLiveClient = isClientLive(lastReviewsPollAt, Date.now(), LIVE_CLIENT_WINDOW_MS);
    return Response.json({ ...routing, hasLiveClient });
  }

  // POST /api/logs — the UI log bridge (EXC-445): the browser ships log events
  // written through the daemon's CaretLogger (leveling/redaction apply
  // downstream). New trust boundary — read the body ONCE to bound its size (the
  // body parser's .catch tolerance can't measure the raw text), then parse in a
  // guarded try so a malformed body is a clean 400, not a 500.
  async function handleLogs(req: Request): Promise<Response> {
    // One warn per rejected batch (a recoverable oddity, not a failure) —
    // factored so the four reject sites can't drift apart.
    const reject = (status: 400 | 413) => {
      log.warn("ui", "ui log batch rejected", { status });
      return new Response(null, { status });
    };
    // Optimistic pre-read cap on the declared length; the post-read byte count
    // below is the authoritative check (headers can lie or be absent).
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return reject(413);
    const text = await req.text();
    if (Buffer.byteLength(text, "utf-8") > MAX_BODY_BYTES) return reject(413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return reject(400);
    }
    const result = parseUiLogBatch(parsed);
    if ("status" in result) return reject(result.status);
    // The accept path logs nothing of its own (noise rule) — only the forwarded
    // events. error's String(err) on an already-sanitized string is identity, so
    // the msg lands the same at every level.
    for (const ev of result.events) {
      if (ev.level === "error") log.error(ev.step, "ui-error", ev.msg, ev.extra);
      else log[ev.level](ev.step, ev.msg, ev.extra);
    }
    return new Response(null, { status: 204 });
  }

  // GET /api/reviews — the pending list as client-facing shapes. Doubles as the
  // live-client heartbeat: a UI polls this every ~2s, so stamping the time here
  // lets handleCreateReview tell the hook whether a tab is already listening
  // (EXC-559). `?session=<id>` is the plan-waiting band's lookup, not a UI: it
  // polls while the review is being posted, so stamping would read as a live tab
  // and switch off the browser auto-open.
  function handleListReviews(url: URL): Response {
    const session = url.searchParams.get("session");
    if (session !== null) {
      return Response.json(
        store
          .list()
          .filter((r) => r.sessionId === session)
          .map(toClientReview),
      );
    }
    lastReviewsPollAt = Date.now();
    return Response.json(store.list().map(toClientReview));
  }

  // POST /api/ui/gone — a UI tab announces it is closing (sent via
  // navigator.sendBeacon on pagehide). Retracting immediately is what lets
  // LIVE_CLIENT_WINDOW_MS stay long enough to outlast a throttled background poll
  // without a just-closed tab lingering as "live" (EXC-562). Presence is one
  // shared timestamp, not per-tab: closing one of several open tabs retracts the
  // shared signal until a surviving tab's next poll re-stamps it (≤2s
  // foregrounded). Accepted for a single-user laptop.
  function handleUiGone(): Response {
    lastReviewsPollAt = 0;
    log.debug("ui", "ui presence retracted");
    return new Response(null, { status: 204 });
  }

  // POST /api/config — the settings the UI may write into the user's config.toml
  // (EXC-1206). Unlike the daemon's other bodies this one is REJECTED rather than
  // degraded when it doesn't parse: see ConfigPatchSchema. A rewrite the writer
  // refuses answers 409, which the UI turns into "edit the file by hand".
  async function handleSetConfig(req: Request): Promise<Response> {
    const parsed = ConfigPatchSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      const error = parsed.error.issues[0]?.message ?? "invalid config patch";
      // warn, carrying the reason: the browser turns the body into a sentence that
      // names no key, so the daemon log is the only place WHICH key was refused
      // survives. A zod message about a boolean field carries nothing identifying.
      log.warn("settings", "config patch rejected", { reason: error });
      return Response.json({ error }, { status: 400 });
    }
    const { updates, review, ...unwired } = parsed.data;
    // A ConfigPatch key nobody wired: this route must not answer 200 to a body it did
    // not honour. An empty patch is deliberately a success (ConfigPatchSchema).
    if (Object.keys(unwired).length > 0) {
      return Response.json({ error: "unhandled config patch" }, { status: 400 });
    }
    if (review !== undefined) {
      const wrote = await configWriter.setReviewBand(review.band);
      if (!wrote.ok) return refused(wrote.reason);
    }
    if (updates !== undefined) {
      const wrote = await configWriter.setUpdatesCheck(updates.check);
      if (!wrote.ok) return refused(wrote.reason);
    }
    if (review !== undefined || updates !== undefined) log.debug("settings", "config saved");
    // Turning the check back on is a user action, so it is allowed to spend a call
    // (EXC-1210). The throttle still governs: a re-run inside the 24h window returns
    // null and the already-held verdict is what gets served.
    if (updates?.check === true) cfg.onUpdatesEnabled?.();
    return Response.json({ ok: true });
  }

  function refused(reason: ConfigRefusal): Response {
    // Carrying the reason for the same reason the 400 above does: the toast tells the
    // user to hand-edit but not what in their file blocked the write, so the daemon log
    // is the only place it survives. The reasons are a closed set of tokens.
    log.warn("settings", "config.toml edit refused", { reason });
    return Response.json({ error: "config.toml cannot be edited safely" }, { status: 409 });
  }

  // GET /api/reviews/:id — one review as its client-facing shape.
  function handleGetReview({ id }: ReviewRoute): Response {
    const r = store.get(id);
    return r ? Response.json(toClientReview(r)) : notFound();
  }

  // POST /api/reviews/:id/file-refs — of the candidate path strings the UI
  // parsed from this review's plan, which resolve inside the review's cwd and
  // what each one is. Kind comes from the filesystem, never from the token's
  // shape (EXC-916). Existence only, no reads: it drives the plan view's
  // reference affordance, which must appear only for something real.
  //
  // De-duped BEFORE the cap, so a plan repeating one path can't crowd out the
  // ones behind it, and resolved in parallel — a long plan is a few hundred
  // resolves a sequential loop would walk one blocking syscall at a time. In
  // BATCHES, though: MAX_FILE_REFS bounds how many resolves happen, not how many
  // happen at once, and a plan at the cap put a few thousand simultaneous
  // realpath+stat pairs on the event loop (resolveInCwd realpaths the cwd per
  // call by design, src/plan/excerpt.ts).
  //
  // ponytail: a fixed batch, so the slowest resolve in one holds up the next.
  // A sliding window would not, and is the upgrade if a cold filesystem ever
  // makes this measurable — the cap below is the knob to reach for first.
  async function handleFileRefs(req: Request, route: ReviewRoute): Promise<Response> {
    const { id } = route;
    const r = store.get(id);
    if (!r) return notFound();
    const { paths } = await parseBody(req, FileRefsBodySchema);
    // Collected with a break rather than de-duping the whole array and then
    // slicing, so the cap bounds the WORK and not just the result: the body is
    // untrusted, and FileRefsBodySchema deliberately carries no `max()` on the
    // array (one would trip its `.catch([])` and degrade the whole body).
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const p of paths) {
      if (seen.has(p)) continue;
      seen.add(p);
      if (unique.push(p) === MAX_FILE_REFS) break;
    }
    const entries: (readonly [string, FileRefKind] | null)[] = [];
    for (let i = 0; i < unique.length; i += FILE_REF_BATCH) {
      entries.push(
        ...(await Promise.all(
          unique.slice(i, i + FILE_REF_BATCH).map(async (p) => {
            const hit = await resolveInCwd(r.cwd, p);
            return hit === null ? null : ([p, hit.kind] as const);
          }),
        )),
      );
    }
    const resolved: Record<string, FileRefKind> = Object.fromEntries(
      entries.filter((e) => e !== null),
    );
    // Counts only — a candidate is plan text, and plan text is never logged.
    // `requested` is what makes the cap visible: without it a plan truncated at
    // MAX_FILE_REFS reads exactly like one that fit.
    route.log.debug(
      "request",
      `file-refs resolved: ${Object.keys(resolved).length}/${unique.length}`,
      {
        requested: paths.length,
        directories: Object.values(resolved).filter((k) => k === "directory").length,
      },
    );
    return Response.json({ resolved } satisfies FileRefsResponse);
  }

  // GET /api/reviews/:id/file?path=&line=&start=&end= — a line-aware excerpt of
  // a plan-referenced file for the preview card. `line` centres a default
  // window; `start`/`end` state one outright (both required, and they win over
  // `line`), which is how the card's boundary strips expand toward the file's
  // ends. Resolution is confined to the review's cwd; a path that doesn't
  // resolve (missing, or escaping cwd) is a 404, and a file too large to preview
  // is a 413 so the UI can say so. File contents are never logged.
  async function handleFileExcerpt(req: Request, { id }: ReviewRoute): Promise<Response> {
    const r = store.get(id);
    if (!r) return notFound();
    const params = new URL(req.url).searchParams;
    const path = params.get("path") ?? "";
    const num = (key: string): number | undefined => {
      const raw = params.get(key);
      return raw !== null && /^\d+$/.test(raw) ? Number(raw) : undefined;
    };
    const line = num("line");
    const start = num("start");
    const end = num("end");
    const range = start !== undefined && end !== undefined ? { start, end } : undefined;
    const excerpt = await readFileExcerpt(r.cwd, path, line, range);
    if (excerpt) return Response.json(excerpt);
    return (await isFileTooLargeToPreview(r.cwd, path)) ? tooLarge() : notFound();
  }

  // GET /api/reviews/:id/dir?root=&path= — one level of a directory the plan
  // referenced, so the folder preview expands lazily instead of loading a whole
  // subtree (EXC-917). `root` is the anchor the client names — the directory the
  // reader started expanding from — and `path` is the level being asked for,
  // empty to mean the anchor itself; the pair is what lets the descent guard
  // count depth from that anchor rather than from cwd. Confined to the review's
  // cwd exactly as the file routes are, and a single 404 covers every refusal —
  // a missing directory, an escape, and a descent past the guard rail are
  // indistinguishable to the caller.
  //
  // Counts only reach the log: a directory's contents are the reader's project.
  async function handleDirListing(req: Request, route: ReviewRoute): Promise<Response> {
    const { id } = route;
    const r = store.get(id);
    if (!r) return notFound();
    const params = new URL(req.url).searchParams;
    const listing = await listDirectory(r.cwd, params.get("root") ?? "", params.get("path") ?? "");
    if (listing === null) return notFound();
    route.log.debug("request", "dir listed", {
      total: listing.total,
      returned: listing.entries.length,
    });
    return Response.json(listing);
  }

  // GET /api/reviews/:id/skills — the skill names the reviewing agent can reach,
  // for the feedback editors' `/` completion (EXC-1176). Reference only: caret
  // never executes one. Enumeration belongs to the active adapter, so this route
  // is a thin pass-through of an injected capability — 404 when none is wired.
  //
  // Stateless on purpose: nothing is cached here, because the browser fetches once
  // per review (see ui/src/lib/skillCompletion.ts). A skill added mid-review is
  // therefore not offered until the tab reloads, which is the deliberate trade for
  // having no cache to invalidate.
  //
  // Counts only reach the log: the names are the reviewer's own configuration.
  async function handleSkills(route: ReviewRoute): Promise<Response> {
    const { id } = route;
    if (!cfg.listSkills) return notFound();
    const r = store.get(id);
    if (!r) return notFound();
    const skills = withSessionSkills(await cfg.listSkills(r.cwd, r.agent), r.sessionSkills);
    route.log.debug("request", "skills listed", { count: skills.length });
    return Response.json(skills);
  }

  // GET /api/reviews/:id/skill-description?name=&origin= — what one skill the
  // reviewer highlighted in the `/` list actually does, for the Ctrl+Space
  // preview panel (EXC-1186). A second route beside /skills rather than a field
  // on it: the list names skills, this opens one, so a `/` keystroke never pays
  // to read every skill's file.
  //
  // The two query parameters are a row of /skills handed straight back, and the
  // handler puts them back together as the `SkillRef` the adapter takes — the
  // origin is what says WHICH skill is meant, since two roots may offer the same
  // bare name and the list deliberately shows both. A row that never arrived is
  // two empty strings, which no root answers to and the adapter reports as null.
  //
  // Reading is the adapter's, so this is a thin pass-through, 404 when none is
  // wired, exactly as /skills is. A skill with no description is a 200 carrying
  // null: a 404 would make it read as a missing route instead.
  //
  // Neither the name nor the description reaches the log: both are the reviewer's
  // own configuration, and a description is prose someone wrote.
  async function handleSkillDescription(req: Request, route: ReviewRoute): Promise<Response> {
    const { id } = route;
    if (!cfg.readSkillDescription) return notFound();
    const r = store.get(id);
    if (!r) return notFound();
    const params = new URL(req.url).searchParams;
    const skill = { name: params.get("name") ?? "", origin: params.get("origin") ?? "" };
    const description =
      (await cfg.readSkillDescription(r.cwd, skill, r.agent)) ??
      reportedDescription(r.sessionSkills, skill);
    route.log.debug("request", "skill description read", { found: description !== null });
    return Response.json({ description } satisfies SkillDescriptionResponse);
  }

  // POST /api/reviews/:id/file-search — which files under this review's cwd
  // match what the reviewer has typed after an `@` in a feedback editor
  // (EXC-1175). The browser holds no filesystem, so the search happens here, and
  // only path strings go back — never a byte of file content.
  //
  // POST rather than GET because the query is a request body: reviewer-typed text,
  // untrusted like every other body here. It also puts the route behind the CSRF
  // guard, which safe methods bypass. `searchFiles` owns the caps, which stop the
  // WALK and not merely the result; a cwd that no longer resolves is the same
  // single 404 the directory listing answers with.
  //
  // Counts only reach the log: the query is reviewer-typed text and the paths
  // are the reader's project, so neither is ever a record's content.
  async function handleFileSearch(req: Request, route: ReviewRoute): Promise<Response> {
    const { id } = route;
    const r = store.get(id);
    if (!r) return notFound();
    const { query } = await parseBody(req, FileSearchBodySchema);
    const result = await searchFiles(r.cwd, query);
    if (result === null) return notFound();
    route.log.debug("request", "file search answered", {
      returned: result.paths.length,
      stoppedAt: result.stoppedAt,
    });
    return Response.json(result);
  }

  // GET /api/reviews/:id/decision — the hook's long-poll for a decision.
  async function handleDecision(req: Request, route: ReviewRoute): Promise<Response> {
    const { id } = route;
    // A decision may already be recorded: in memory (a deny keeps the review) or
    // on disk (an approve removed it from memory, or the daemon restarted
    // without rehydrating it). Serve it at once so a hook that dropped its
    // long-poll and reconnected still receives the decision.
    const inMem = store.get(id);
    const disk = inMem ? undefined : await store.persisted(id);
    // Before serving a decision or registering a wait: a stale poll must neither
    // read the newer version's decision nor register an entry that pins idle shutdown.
    if (isStaleVersion(inMem ?? disk, versionQuery(req))) return versionConflict();
    if (inMem?.decision) {
      clearDecision(id);
      return Response.json(inMem.decision);
    }
    if (disk?.decision) {
      // The reconnect-recovery path — rare and diagnostic gold when a hook
      // dropped its long-poll or the daemon restarted mid-review.
      route.log.debug("decision", `decision served from disk: ${shortId(id)}`);
      clearDecision(id);
      return Response.json(disk.decision);
    }
    // Nothing will ever decide an expired review; waiting would pin idle shutdown.
    if (disk?.status === "expired") {
      route.log.debug("decision", `expired review denied: ${shortId(id)}`);
      return Response.json(expiredDeny());
    }
    // Otherwise wait, but only to the heartbeat window, then 204 so the client
    // re-polls before any socket idle timeout closes the connection.
    const decision = await raceDecision(id, heartbeat);
    if (!decision) return new Response(null, { status: 204 });
    clearDecision(id);
    return Response.json(decision);
  }

  // PUT /api/reviews/:id/draft — autosaves the reviewer's working draft: the
  // version-scoped inline annotations and the review-scoped general-comment
  // draft. Each field is independently optional so a draft-only write never
  // wipes annotations (and vice versa) — an omitted field is left alone.
  async function handleDraft(req: Request, route: ReviewRoute): Promise<Response> {
    const { id } = route;
    const raw: unknown = await req.json().catch(() => ({}));
    const invalid = malformedLineAnchor(raw);
    if (invalid) return Response.json({ error: invalid }, { status: 400 });
    const body: DraftBody = DraftBodySchema.parse(raw);
    const updated = await store.update(id, (r) => {
      // Version-scoped fields (annotations, composer scratches) drop when the save
      // names a superseded version — its line anchors belong to the old text. The
      // review-scoped general draft always writes; an omitted version is current.
      const cur = currentVersion(r);
      const isStale = body.version != null && body.version !== cur.version;
      // `!= null` so an absent OR null field is left alone — guarding null keeps
      // the old `?? []` null-safety (a stray null annotations would otherwise
      // persist and crash the client's `.map`).
      if (body.annotations != null && !isStale) {
        cur.annotations = body.annotations;
      }
      if (body.generalCommentDraft != null) {
        r.generalCommentDraft = body.generalCommentDraft;
      }
      if (body.composerScratches != null && !isStale) {
        cur.composerScratches = body.composerScratches;
      }
    });
    // Id only — draft/annotation text is reviewer prose and never logged.
    if (updated) route.log.debug("draft", `draft saved: ${shortId(id)}`);
    return updated ? Response.json({ ok: true }) : notFound();
  }

  // POST /api/reviews/:id/resolve — the browser's approve/deny decision.
  async function handleResolve(req: Request, route: ReviewRoute): Promise<Response> {
    const { id } = route;
    const body: ResolveBody = await parseBody(req, ResolveBodySchema);
    const existing = store.get(id);
    // A decision made on a version the reviewer no longer sees must not land on the
    // one that replaced it.
    if (isStaleVersion(existing, body.version)) {
      route.log.info("resolve", "resolve refused: stale version", { version: body.version });
      return versionConflict();
    }
    // Only a pending review can be resolved — guards against a double resolve
    // diverging the store from the decision the hook received.
    if (existing?.status !== "pending") return notFound();
    if (body.behavior !== "deny" && !offersVariant(existing.approveVariants, body.acceptMode)) {
      route.log.info("resolve", "resolve refused: approve variant not offered", {
        acceptMode: body.acceptMode,
      });
      return Response.json(
        { error: `approve variant "${body.acceptMode}" is not offered for this review` },
        { status: 400 },
      );
    }
    const decision: Decision = {
      behavior: body.behavior === "deny" ? "deny" : "allow",
      feedback: body.feedback,
      acceptMode: body.acceptMode,
      decidedAt: Date.now(),
    };
    // Persist the decision BEFORE unblocking the hook.
    await store.update(id, (r) => {
      r.decision = decision;
      r.status = decision.behavior === "allow" ? "approved" : "rejected";
      currentVersion(r).verdict = verdictOf(decision);
      // A submitted general comment outlives its draft: keep it on the version it
      // was written against, so a later revision can show what was asked for.
      // Gated on the decision having actually carried it — Request changes and an
      // approval's notes compose it into the feedback verbatim, while a plain Reject
      // sends a canned message after telling the reviewer the draft would NOT be
      // sent, so keeping it would record feedback they chose to discard.
      const general = r.generalCommentDraft?.trim();
      if (general && decision.feedback?.includes(general)) {
        currentVersion(r).generalComment = general;
      }
      // Clear the unsent draft as part of resolving (both paths): a deny keeps
      // the review on disk as rejected and must not retain stale text; an
      // approve removes it (store.remove flushes "" first).
      r.generalCommentDraft = "";
      // Same invariant for the persisted composer scratches (version-scoped).
      currentVersion(r).composerScratches = [];
    });
    // Approval is terminal: drop the review from memory (its file stays as history),
    // so a resident daemon never accumulates approved reviews.
    if (decision.behavior === "allow") {
      await store.remove(id);
    }
    // The plan has been decided on, so the pane that submitted it no longer
    // needs the reviewer (EXC-961). Fire-and-forget: markPaneRead returns as soon
    // as the child is spawned (output discarded, unref'd), so the 200 that
    // unblocks the long-polling hook is never held on cmux.
    if (existing.cmux) cfg.markPaneRead(existing.cmux);
    // Defer one tick so THIS 200 flushes before the hook's long-poll resolves
    // (otherwise the browser's POST can appear to race the unblock). The drain's
    // re-check, queued after this when the request ends, relies on it landing first.
    setTimeout(() => resolveDecision(id, decision), 0);
    route.log.info("resolve", `review ${shortId(id)} resolved: ${decision.behavior}`, {
      sessionId: existing.sessionId,
      acceptMode: decision.acceptMode,
    });
    if (cfg.logReviewText) logReviewText(route.log, currentVersion(existing), decision);
    return Response.json({ ok: true });
  }

  // POST /api/reviews/:id/expire — the hook is abandoning this review: its
  // timeout fired and it is about to emit the fail-safe deny (EXC-454). No
  // decision is recorded: the plan was never reviewed.
  async function handleExpire(req: Request, route: ReviewRoute): Promise<Response> {
    const { id } = route;
    const existing = store.get(id);
    // An orphan hook of an older version: the entry belongs to the newer one and may
    // hold its settled-but-unread decision, so leave it. An approved newer version
    // has left memory, so its version is read from disk.
    if (isStaleVersion(existing ?? (await store.persisted(id)), versionQuery(req))) {
      return versionConflict();
    }
    // Otherwise drop any unsettled long-poll entry unconditionally — even when the
    // review is already gone, a zombie hook's entry would otherwise pin
    // openDecisionCount and block idle shutdown forever.
    clearDecision(id);
    // Only a pending review can expire; resolved ones are already terminal.
    if (existing?.status !== "pending") return notFound();
    await store.expire(id);
    route.log.info("review", `review expired: ${shortId(id)}`, {
      sessionId: existing.sessionId,
    });
    return Response.json({ ok: true });
  }

  // POST /api/reviews/:id/seen — the reviewer has demonstrably read this plan
  // (the UI's dwell watcher fired), so the pane that submitted it no longer needs
  // their attention even though no decision has been made yet (EXC-961). Purely a
  // signal: nothing is persisted, and a review submitted outside cmux is a
  // no-op 204 rather than an error.
  function handleSeen({ id }: ReviewRoute): Response {
    const existing = store.get(id);
    if (!existing) return notFound();
    if (existing.cmux) cfg.markPaneRead(existing.cmux);
    return new Response(null, { status: 204 });
  }

  // Resolve a request to its handler by method + path, returning the Response.
  // The wrapper (handle) owns the cross-origin guard, the liveness bracket, the :id
  // route match and its bound logger, and the catch-all 500; dispatch is pure
  // routing + business logic.
  async function dispatch(
    req: Request,
    { method, path, route }: Routed,
    bindRequestLog: (ownerLog: CaretLogger) => void,
  ): Promise<Response> {
    // The UI routes answer HEAD as well as GET — both guards already admit it
    // (isSafeMethod), and Bun strips the body from what the handlers return, so
    // reading an ETag with `curl -I` works without a HEAD-specific path.
    const readsUi = method === "GET" || method === "HEAD";
    if (method === "GET" && path === "/api/health") return handleHealth();
    if (method === "GET" && path === "/api/diagnostics") return handleDiagnostics();
    if (method === "GET" && path === "/api/config") return handleGetConfig();
    if (method === "GET" && path === "/api/pending") return handlePending();
    if (method === "GET" && path === "/api/stats") return handleStats();
    if (method === "PUT" && path === "/api/accent") return handleAccent(req);
    if (method === "GET" && path === "/api/update") return handleUpdate();
    if (method === "GET" && path === "/api/update/changes") return handleUpdateChanges();
    if (method === "GET" && path === "/api/update/notes") return handleReleaseNotes(req);
    if (method === "GET" && path === "/api/themes") return handleThemes();
    if (method === "POST" && path === "/api/themes") return handleUploadTheme(req);
    if (method === "POST" && path === "/api/retire") return handleRetire();
    if (readsUi && (path === "/" || path === INDEX_PATH)) return handleIndex(req);
    if (method === "POST" && path === "/api/reviews")
      return handleCreateReview(req, bindRequestLog);
    if (method === "POST" && path === "/api/logs") return handleLogs(req);
    if (method === "POST" && path === "/api/ui/gone") return handleUiGone();
    if (method === "GET" && path === "/api/reviews") return handleListReviews(new URL(req.url));
    if (method === "POST" && path === "/api/config") return handleSetConfig(req);

    if (route) {
      const { sub } = route;
      if (method === "GET" && !sub) return handleGetReview(route);
      if (method === "GET" && sub === "/file") return handleFileExcerpt(req, route);
      if (method === "GET" && sub === "/dir") return handleDirListing(req, route);
      if (method === "GET" && sub === "/skills") return handleSkills(route);
      if (method === "GET" && sub === "/skill-description") {
        return handleSkillDescription(req, route);
      }
      if (method === "POST" && sub === "/file-refs") return handleFileRefs(req, route);
      if (method === "POST" && sub === "/file-search") return handleFileSearch(req, route);
      if (method === "GET" && sub === "/decision") return handleDecision(req, route);
      if (method === "PUT" && sub === "/draft") return handleDraft(req, route);
      if (method === "POST" && sub === "/resolve") return handleResolve(req, route);
      if (method === "POST" && sub === "/expire") return handleExpire(req, route);
      if (method === "POST" && sub === "/seen") return handleSeen(route);
    }

    // A hashed sibling asset (exact manifest-key match) — checked after the API
    // routes so a UI build can never shadow one. Unknown paths fall through to
    // the uniform 404.
    if (readsUi) {
      const asset = handleAsset(req, path);
      if (asset) return asset;
    }

    return notFound();
  }

  // `self` is the server Bun passes as fetch's second argument; the guards need its
  // bound port. Mirroring Bun's `readonly port: number | undefined` rather than
  // writing `port?: number` keeps the field's existence a compile-time contract: an
  // optional property would still typecheck against a Bun that dropped `port`, and
  // every request not sent to `localhost` would then 403 silently. `-1` is the
  // fail-closed fallback — no authority can serialize a port to "-1", where `0` would
  // match `Host: 127.0.0.1:0`.
  async function handle(
    req: Request,
    self: { readonly port: number | undefined },
  ): Promise<Response> {
    // Assigned only once the gates pass, so a refused request never touches liveness:
    // a network peer must not keep an on-demand daemon alive with refused requests.
    let end: (() => void) | undefined;
    // Rebound once a handler learns the owner, so a later failure groups with its records.
    let failureLog = log;
    try {
      const bound = { port: self.port ?? -1, names };
      const own = ownAddress(req, bound);

      // DNS-rebinding gate (EXC-1203): every method, ahead of the CSRF check. A
      // rebound page's Origin is already same-origin by the time it fires, so
      // the guard below structurally cannot see this attack.
      //
      // It also runs ahead of the URL parse below, and reads the raw header
      // rather than `url.host`: Bun derives req.url FROM Host, so a missing or
      // unparseable Host — cases this must reject — would throw out of the
      // constructor into the catch-all and 500 instead.
      if (isForeignHost(req, own.port, own.names)) {
        return new Response("host not recognized", { status: 403 });
      }

      const url = new URL(req.url);
      const path = url.pathname;
      const method = req.method;
      // Ahead of every route (assets, HEAD, OPTIONS too); never logs or throws, so a
      // `?token=` URL can't reach the failure log.
      if (token !== null) {
        const denied = authGate(req, url, {
          token,
          port: own.port,
          persistent: own.port === bound.port,
          // The raw bind: connectHostname (as `names` uses) maps 0.0.0.0 to loopback.
          secure: isForwardedHttps(req, cfg.hostname),
        });
        if (denied) return denied;
      }
      // Gate every non-safe (state-changing) method, not a fixed POST/PUT list, so
      // a future mutating verb is CSRF-protected by default. Safe methods (GET/HEAD)
      // fall through — the browser's same-origin policy already blocks a foreign
      // page from reading the response.
      if (!isSafeMethod(method) && isCrossOrigin(req, own.port, own.names)) {
        return new Response("cross-origin request blocked", { status: 403 });
      }
      // The menubar app's reads skip the bracket: it polls /api/pending every few seconds
      // and reads /api/stats on each menu open, and begin() restarts the idle countdown.
      // Unbracketed means uncounted in flight, so their handlers must stay synchronous.
      if (!(method === "GET" && MENUBAR_READS.has(path))) end = liveness.begin(method);

      const idRoute = matchIdRoute(path);
      const route = idRoute && { ...idRoute, log: log.child({ reviewId: idRoute.id }) };
      if (route) failureLog = route.log;
      return await dispatch(req, { method, path, route }, (ownerLog) => {
        failureLog = ownerLog;
      });
    } catch (err) {
      // Never let a handler exception drop the connection without a response — and
      // log it first, since a bare 500 alone is undebuggable. The log call is itself
      // wrapped so a broken sink can't escape and suppress the 500.
      // NB: values reaching this sink must not embed plan bodies — today no handler
      // error message interpolates plan content; keep it that way.
      try {
        failureLog.error("request", "request-failed", err);
      } catch {
        // best-effort: the response below is what matters.
      }
      return new Response("internal error", { status: 500 });
    } finally {
      end?.();
    }
  }

  // An exposed bind is safe only behind the token gate runDaemon wires (authEnabled).
  const server = Bun.serve({
    port: opts.port ?? 0,
    hostname: cfg.hostname,
    // Derived from the heartbeat to sit strictly above it (and ≤ Bun's 255s
    // cap), so a long-poll's 204 heartbeat always ships before the socket can
    // idle out mid-wait — the invariant deriveIdleTimeoutSec holds by
    // construction (EXC-533).
    idleTimeout: deriveIdleTimeoutSec(heartbeat),
    fetch: handle,
  });
  log.info("listen", `listening on ${cfg.hostname}:${server.port}`, {
    build: buildId,
    version: IDENTITY.version,
    commit,
    // instanceId only — stateDir is identifying and never reaches a log (EXC-461).
    instanceId,
  });

  // Write the single-instance lock atomically (temp + rename) so a concurrent
  // reader never sees a partial file. Best-effort: the lock is an optimization
  // for graceful takeover, not required to serve.
  function writeLock() {
    if (!lockPath) return;
    try {
      ensureStateDir(dirname(lockPath));
      // Typed against the reader's DaemonLock so the on-disk shape can't drift.
      const lock: DaemonLock = {
        pid: process.pid,
        port: server.port ?? 0,
        host: cfg.hostname,
        build: buildId,
        version: IDENTITY.version,
        startedAt: Date.now(),
        stateDir,
        instanceId,
      };
      const tmp = `${lockPath}.tmp.${process.pid}`;
      writeFileSync(tmp, JSON.stringify(lock));
      renameSync(tmp, lockPath);
    } catch {
      // ignore — a missing lock only forfeits graceful takeover, never serving.
    }
  }
  function removeLock() {
    if (!lockPath) return;
    try {
      unlinkSync(lockPath);
    } catch {
      // already gone — idempotent across the multiple exit paths.
    }
  }
  writeLock();

  function stop() {
    if (stopped) return;
    stopped = true;
    liveness.stop();
    server.stop();
    removeLock();
  }

  // Startup-if-empty: arm the idle timer when no reviews were rehydrated. Only now:
  // a timer armed before a failed bind would later stop() a server that never existed.
  liveness.arm();

  return { port: server.port ?? 0, stop, drain: () => liveness.drain() };
}
