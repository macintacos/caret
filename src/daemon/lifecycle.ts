// Daemon takeover + lifecycle: resolve the port for hooks and `caret serve` — reuse a
// daemon of THIS build, cycle a stale (build or address) supervised one through its
// service, retire a stale unsupervised one, spawn the on-demand fallback, and clean
// orphan locks (EXC-406) — never denying a review because takeover failed. A hook whose
// daemon.host is on another machine only attaches to the daemon there, and is denied when
// none answers (EXC-2310). This module also owns the world-identity guards (EXC-461) and
// the lock read/write/liveness primitives the takeover loop and the doctor command share,
// and the boot marker that lets one daemon of a state dir boot at a time.

import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { join, normalize } from "node:path";

import {
  daemonBootMarker,
  daemonLock,
  daemonStderrLogFile,
  ensureLogsDir,
  ensureStateDir,
  launcherPinnedRootFile,
  launcherServiceFile,
  stateDir,
} from "@/config/paths.ts";
import { logKeep, logMaxSize, type Settings } from "@/config/settings.ts";
import { baseUrlFor, daemonBaseUrl, isExposed } from "@/daemon/address.ts";
import { DaemonAuthError, daemonFetch, type HealthBody, httpHealth } from "@/daemon/client.ts";
import { buildKind, currentBuildId, type DaemonLock, VERSION } from "@/lib/build-id.ts";
import { readJsonFileSync } from "@/lib/json-file.ts";
import { logDebug, logInfo, logWarn } from "@/lib/log.ts";
import { rotateIfOversized } from "@/lib/log-rotate.ts";
import { isNewer } from "@/lib/semver.ts";
import { errorMessage } from "@/lib/types.ts";
import type { ServiceManager } from "@/service/manager.ts";

/** What a hook may do to its world's supervisor: cycle the service and read its status,
 * never install or remove it. */
type Supervisor = Pick<ServiceManager, "restart" | "status">;

export interface EnsureDeps {
  baseUrl: string;
  /** This binary's UI build fingerprint and version, for staleness comparison. */
  currentBuild: string;
  currentVersion: string;
  /** The hook's own resolved state dir — its world identity. A daemon on this machine
   * whose health reports a different stateDir belongs to another world and is never
   * reused or retired (EXC-461). */
  currentStateDir: string;
  /** The parsed /api/health body; null when nothing answers. Rejects with
   * DaemonAuthError when a daemon refuses the token — ensureDaemon lets that
   * through, before any spawn or retire. */
  health: (baseUrl: string) => Promise<HealthBody | null>;
  /** Read the daemon lock, or null if absent/unreadable. */
  readLock: () => DaemonLock | null;
  /** Is a PID alive? False lets an orphan lock or boot marker be cleared, so a spawn can
   * follow a boot that died — which relies on the runtime reaping a detached child, since
   * a zombie still answers signal 0. */
  isAlive: (pid: number) => boolean;
  /** Ask a stale daemon to step down. Returns true when a graceful shutdown was
   * initiated (POST /api/retire accepted, or SIGTERM sent to a live lock PID —
   * gated on the lock naming OUR world; a foreign lock pid is never signaled,
   * EXC-461), false when nothing could be done (a pre-fix daemon: no route and
   * no lock). */
  retire: (baseUrl: string, lock: DaemonLock | null) => Promise<boolean>;
  /** Remove an orphan lock file. */
  removeLock: () => void;
  /** Spawn a detached daemon and return its pid. May throw EADDRINUSE if it loses a race. */
  spawn: () => number;
  /** The state dir's boot marker, claimed before a spawn so another process's boot is
   * waited on, not doubled. */
  bootMarker: BootMarkerStore;
  /** This world's supervisor, absent when the world installed none. */
  service?: Supervisor;
  /** The world's launcher execs a pinned root, so a cycle brings that root back whatever
   * this hook's version. */
  pinned?: boolean;
  /** daemon.host is not an address on this machine, so the hook only attaches to the
   * daemon there (EXC-2310). */
  remote?: boolean;
  timing: EnsureTiming;
}

/** How a call paces its probes, and how long it may take. */
export interface EnsureTiming {
  backoff: (attempt: number) => Promise<void>;
  /** Probes per wait — the main loop and each wait for a successor count their own, so the
   * deadline, not this, bounds the call. */
  maxAttempts: number;
  /** Monotonic milliseconds, read for the call's deadline. */
  now: () => number;
  /** Epoch milliseconds, read for a boot marker's age: another process wrote it. */
  wallNow: () => number;
  /** How long from the call's start the supervisor has to put a daemon on the port. */
  windowMs: number;
  /** How long past that window the fallback spawn goes on trying, so a window that ran
   * out still leaves it a turn. No attempt starts after it. */
  reserveMs: number;
}

/** The on-disk boot marker: its pid is the claiming hook until it spawns, then the daemon
 * it spawned. */
export interface BootMarker {
  pid: number;
  /** Epoch ms. */
  claimedAt: number;
}

/** The state dir's boot marker: at most one daemon of this world boots at a time. */
export interface BootMarkerStore {
  /** Atomically create `marker`; false only when one already exists. */
  claim: (marker: BootMarker) => boolean;
  /** Point the marker this call holds at the daemon it spawned, keeping its `claimedAt`. */
  assign: (pid: number) => void;
  read: () => BootMarker | null;
  /** Remove the marker whoever it names. */
  clear: () => void;
}

/** A boot claimed longer ago than this is abandoned, whatever its pid — which may since
 * have been recycled. A real boot takes seconds. */
export const BOOT_MARKER_TTL_MS = 30_000;

export function isAddrInUse(e: unknown): boolean {
  if (e && typeof e === "object" && "code" in e) {
    return (e as { code?: string }).code === "EADDRINUSE";
  }
  return e instanceof Error && /EADDRINUSE/.test(e.message);
}

/** Whether `host` is missing from this machine: true only when a `node:net` listen on
 * it fails with EADDRNOTAVAIL. Port 0 keeps "in use" out of the answer. */
export function isAddrNotAvail(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once("error", (e: NodeJS.ErrnoException) => resolve(e.code === "EADDRNOTAVAIL"));
    probe.listen({ host, port: 0 }, () => probe.close(() => resolve(false)));
  });
}

/** Pure-string path comparison for world identity: normalize() flattens
 * cosmetic differences (trailing slash, `//`, `/./`) so a daemon and hook whose
 * XDG_STATE_HOME values differ only cosmetically still match. Deliberately no
 * realpath — no FS access, no throw; symlinked-vs-resolved divergence stays a
 * documented misconfiguration. */
function sameWorldPath(a: string, b: string): boolean {
  return normalize(a) === normalize(b);
}

/** A health body whose stateDir names another world's state dir. A pre-identity
 * daemon (no stateDir field) can't be distinguished and is treated as same-world
 * for back-compat — on the fixed prod port it is by definition this user's own. */
function isForeignWorld(h: HealthBody, currentStateDir: string): boolean {
  return h.stateDir !== undefined && !sameWorldPath(h.stateDir, currentStateDir);
}

/** The foreign-world conflict is a configuration problem (two worlds sharing one
 * port), not a takeover failure — reusing the daemon would cross-attach this
 * world's reviews into the other world's state dir (EXC-461). Mirrors the
 * non-caret-squatter throw below; deliberately exempt from the never-deny
 * fallback. */
const FOREIGN_WORLD_ERROR =
  "port serves a different caret world (state dir mismatch) — set CARET_PORT to a free port";

/** How a caller wants the port resolved.
 *
 * - `takeover` retires a different-build daemon and spawns this binary's own — or cycles
 *   the service, for its daemon. Starting a review, or prewarming, is when a build claims
 *   the port.
 * - `attach` returns whichever same-world daemon is answering, whatever its build, and
 *   spawns only when nothing is. A mid-review reconnect attaches: the reconnecting client
 *   may be an OLD build whose review has outlived an upgrade; letting it take over would
 *   install that old build as the port's owner, and since it reconnects on every drop it
 *   would keep winning against the current one indefinitely. Recovery must not double as
 *   installation. Attaching costs nothing: reviews are persisted per world, so any
 *   same-world daemon can serve the decision.
 * - `successor` attaches too, but first waits past the daemon on the port, which just
 *   refused work while stepping down. That wait is the call's one supervisor window; a
 *   port already empty is a cold start.
 *
 * Neither `attach` nor `successor` moves a daemon the lock places on another address;
 * each reattaches to it there, since its settings may predate the edit that moved it,
 * and the review's opening `takeover` already moved any real stray. */
export type EnsureMode = "takeover" | "attach" | "successor";

/** Ensure a caret daemon owns the port and return its base URL: reuse a same-build
 * daemon, gracefully retire a stale one and spawn a fresh daemon, and clean orphan
 * locks (EXC-406). Under this world's supervisor a stale resident daemon is cycled
 * through the service instead — unless it is newer than this hook, or the launcher is
 * pinned — and an empty port is left to the supervisor before this hook spawns into it
 * (EXC-1166), for at most the call's first `timing.windowMs`. `mode` — see EnsureMode.
 * Never denies a review because takeover failed — an unretireable stale daemon, or one
 * whose service will not restart, is reused (serving its old UI) rather than left
 * unreachable. Two exceptions are neither reused nor retired: a foreign world's daemon
 * (EXC-461) — a config conflict, where cross-attaching IS the bug — and one that refuses
 * the token (it rejects with DaemonAuthError). A `takeover` moves a same-world daemon the
 * lock places on an address other than the configured one — cycled through this world's
 * service when it runs it, else retired — before anything spawns; `attach` and
 * `successor` reattach to it instead. A daemon on another machine is only attached to,
 * whatever its world or build, and nothing answering there is refused. */
export async function ensureDaemon(
  deps: EnsureDeps,
  mode: EnsureMode = "takeover",
): Promise<string> {
  if (deps.remote) return attachRemote(deps, mode);
  const { timing } = deps;
  const windowEnd = timing.now() + timing.windowMs;
  const deadline = windowEnd + timing.reserveMs;
  // Past the supervisor window, attach to whatever answers and spawn into an empty port,
  // so a launcher resolving another build than this hook's is never cycled twice.
  let windowSpent =
    mode === "successor"
      ? await awaitDrained(deps, windowEnd)
      : mode === "takeover" && (await moveStray(deps, windowEnd));
  let supervised: boolean | undefined;
  let spawnedPid: number | undefined;
  let waitingOn: number | undefined;
  for (let attempt = 0; attempt < timing.maxAttempts && timing.now() < deadline; attempt++) {
    waitingOn = undefined;
    windowSpent ||= timing.now() >= windowEnd;
    const h = await deps.health(deps.baseUrl);
    if (h && h.service === "caret") {
      // Another world's daemon: refuse before any reuse/retire logic (EXC-461).
      if (isForeignWorld(h, deps.currentStateDir)) {
        throw new Error(FOREIGN_WORLD_ERROR);
      }
      // Reuse only a same-build, same-version daemon; otherwise it's serving a
      // stale UI/code and must step down so this binary's daemon can take over.
      if (h.build === deps.currentBuild && h.version === deps.currentVersion) {
        return deps.baseUrl;
      }
      // Not taking over — an attach, a successor, or a takeover whose window is spent:
      // this world's daemon is answering, which is all the caller needs.
      if (mode !== "takeover" || windowSpent) return deps.baseUrl;
      // Retiring a supervised daemon only races the supervisor's restart. Cycle the
      // service instead: the launcher resolves caret at exec time, so the restart is
      // the upgrade. Only a peer reporting `supervised: true` is the service's daemon
      // (`resident` stands in for a peer predating the field); anything else on the
      // port — a build that predates residency, a hook's idle-exiting fallback, a
      // foreground `caret serve` — is retired below, since a cycle cannot free it.
      if (deps.service && (h.supervised ?? h.resident) === true) {
        // The launcher execs the pinned root, else the highest installed caret, so a cycle brings
        // back the build already chosen. A rebuilt pin reaches the service through `--from-local`.
        if (deps.pinned || isNewer(h.version ?? "", deps.currentVersion)) return deps.baseUrl;
        windowSpent = true;
        // A failed restart may already have stopped the daemon: probe again rather
        // than hand back a port nothing answers on.
        if (await restartService(deps.service, h, "stale daemon build")) {
          await awaitSuccessor(deps, { prev: h, step: "service", until: windowEnd });
        }
        continue;
      }
      const retired = await deps.retire(deps.baseUrl, deps.readLock());
      // A pre-fix daemon (no /api/retire, no lock) can't be retired: reuse it
      // (stale UI) rather than deny the review or spin retrying. A retireable
      // daemon is now exiting → re-poll.
      if (!retired) return deps.baseUrl;
      logDebug("retire", "stale daemon retiring");
      await timing.backoff(attempt);
      continue;
    }
    if (h && h.service !== "caret") {
      throw new Error(`port is held by a non-caret process — set CARET_PORT to a free port`);
    }
    // This call's settings may predate a daemon.host/daemon.port edit; the lock says
    // where this world's daemon now is.
    if (mode !== "takeover") {
      const stray = await strayDaemon(deps.readLock(), deps.baseUrl, deps.health);
      if (stray) return stray.url;
    }
    // An empty port under a supervisor is its restart window: a daemon spawned into it
    // is unsupervised, and takes the port from the one that should hold it.
    if (!windowSpent && deps.service) {
      supervised ??= await supervisorExpected(deps.service);
      if (supervised) {
        windowSpent = true;
        if (await awaitSuccessor(deps, { prev: null, step: "service", until: windowEnd })) {
          continue;
        }
      }
    }
    // Connection refused → drop an orphan lock (dead PID) if present, then spawn.
    // A lost spawn race is fine: swallow EADDRINUSE and re-poll, connecting to
    // whichever instance won.
    const lock = deps.readLock();
    if (lock && !deps.isAlive(lock.pid)) {
      deps.removeLock();
      logDebug("spawn", "orphan daemon lock removed");
    }
    // The marker guards another process's boot; this call's own spawn is guarded too,
    // since a marker that cannot be written counts as claimed on every attempt.
    const claim = claimBoot(deps);
    if (claim.claimed && spawnedPid !== undefined && deps.isAlive(spawnedPid)) {
      deps.bootMarker.clear();
    } else if (claim.claimed) {
      try {
        spawnedPid = deps.spawn();
        // ponytail: a daemon that binds before this runs leaves the marker naming this
        // hook until it exits or the TTL passes; unreachable behind a multi-second boot.
        deps.bootMarker.assign(spawnedPid);
        logDebug("spawn", "daemon spawned", { pid: spawnedPid });
      } catch (e) {
        deps.bootMarker.clear();
        if (!isAddrInUse(e)) throw e;
      }
    } else if (claim.bootPid !== spawnedPid) {
      waitingOn = claim.bootPid;
    }
    await timing.backoff(attempt);
  }
  if (waitingOn !== undefined) {
    logDebug("spawn", "gave up waiting on a booting daemon", { bootPid: waitingOn });
  }
  // Exhausted: never deny a review on takeover failure — reuse even a stale
  // daemon we couldn't retire. The foreign world is the exception here
  // (reusing it would cross-attach; EXC-461); a token refusal rejected earlier.
  const final = await deps.health(deps.baseUrl);
  if (final && final.service === "caret") {
    if (isForeignWorld(final, deps.currentStateDir)) throw new Error(FOREIGN_WORLD_ERROR);
    return deps.baseUrl;
  }
  throw new Error("caret daemon did not become healthy in time");
}

/** Whether this call holds the boot marker; if not, the pid of a live boot that does —
 * absent when the marker was released or just cleared as stale. */
type BootClaim = { claimed: true } | { claimed: false; bootPid?: number };

/** A daemon on another machine (EXC-2310): its state dir is a path on that machine, and this
 * hook can neither spawn, retire nor cycle it, so attach to whatever caret answers there. A
 * `successor` first waits out the instance that just refused work. Waits only
 * `timing.windowMs`: the reserve is the spawn's turn, and a remote hook never spawns. Not
 * `awaitSuccessor`, whose `deps.service` is this machine's supervisor and which reads an
 * empty port as the cue to spawn. */
async function attachRemote(
  deps: Pick<EnsureDeps, "baseUrl" | "health" | "timing">,
  mode: EnsureMode,
): Promise<string> {
  const { timing } = deps;
  const windowEnd = timing.now() + timing.windowMs;
  const draining = mode === "successor" ? (await deps.health(deps.baseUrl))?.instanceId : undefined;
  for (let attempt = 0; attempt < timing.maxAttempts && timing.now() < windowEnd; attempt++) {
    const h = await deps.health(deps.baseUrl);
    if (h && h.service !== "caret") {
      throw new Error(`${deps.baseUrl} is not a caret daemon — check daemon.host and daemon.port`);
    }
    if (h && (draining === undefined || h.instanceId !== draining)) return deps.baseUrl;
    await timing.backoff(attempt);
  }
  // A successor whose draining daemon never left gets it back; runReview's retry then
  // reports the drain.
  if ((await deps.health(deps.baseUrl))?.service === "caret") return deps.baseUrl;
  throw new Error(
    `no caret daemon is answering at ${deps.baseUrl} — check that caret is running there ` +
      "and lists that address in its daemon.hostnames",
  );
}

/** Claim the boot marker, or clear a dead or expired one. A stale marker is only cleared
 * here, never re-claimed in the same call — clearing and re-creating is not atomic; the
 * next attempt's claim is the only way to win it. */
function claimBoot(deps: EnsureDeps): BootClaim {
  const { bootMarker, timing } = deps;
  if (bootMarker.claim({ pid: process.pid, claimedAt: timing.wallNow() })) {
    return { claimed: true };
  }
  const held = bootMarker.read();
  if (!held) return { claimed: false };
  const age = timing.wallNow() - held.claimedAt;
  if (deps.isAlive(held.pid) && age >= 0 && age < BOOT_MARKER_TTL_MS) {
    return { claimed: false, bootPid: held.pid };
  }
  bootMarker.clear();
  logDebug("spawn", "stale boot marker removed", { bootPid: held.pid });
  return { claimed: false };
}

/** Wait past the daemon that just refused work while stepping down. True when one was
 * answering, since that wait spends the call's supervisor window; false on a port
 * already empty, which is a cold start. */
async function awaitDrained(deps: EnsureDeps, until: number): Promise<boolean> {
  const h = await deps.health(deps.baseUrl);
  if (h?.service !== "caret") return false;
  await awaitSuccessor(deps, { prev: h, step: "drain", until });
  return true;
}

/** Wait, until the supervisor window closes at `until`, for the port to change hands from
 * `prev` (null: nothing was answering). True once another instance answers — never the
 * outgoing one, which keeps answering while it drains. An empty port is the cycle's gap
 * under a supervisor, but with none it is the answer: the caller spawns into it. */
async function awaitSuccessor(
  deps: EnsureDeps,
  { prev, step, until }: { prev: HealthBody | null; step: "service" | "drain"; until: number },
): Promise<boolean> {
  const { timing } = deps;
  for (let attempt = 0; attempt < timing.maxAttempts && timing.now() < until; attempt++) {
    await timing.backoff(attempt);
    const h = await deps.health(deps.baseUrl);
    if (h?.service === "caret") {
      if (prev === null || h.instanceId !== prev.instanceId) return true;
    } else if (!deps.service) {
      return true;
    }
  }
  logWarn(step, "no daemon took the port in time", { instanceId: prev?.instanceId });
  return false;
}

/** Cycle the service for the `stale` daemon. False when the supervisor refused. */
async function restartService(
  service: Supervisor,
  stale: HealthBody,
  reason: string,
): Promise<boolean> {
  const ctx = { instanceId: stale.instanceId, build: stale.build };
  logInfo("service", `restarting service: ${reason}`, ctx);
  try {
    // ponytail: the call's deadline cannot cut short a restart already running. It returns
    // once the outgoing daemon stops, which DRAIN_DEADLINE_MS (src/daemon/server.ts)
    // bounds; race it against the deadline if that ever matters.
    await service.restart();
    return true;
  } catch (e) {
    logWarn("service", "service restart failed", { ...ctx, reason: errorMessage(e) });
    return false;
  }
}

/** This world's daemon where its lock places it, when only there — a daemon.host or
 * daemon.port edit the running daemon predates. Null for a lock that cannot say (no
 * `host` that makes a URL, no `instanceId`), one naming `baseUrl`, one whose daemon no
 * longer answers there, or one also answering at `baseUrl` (a wildcard bind, or two
 * spellings of one address). */
async function strayDaemon(
  lock: DaemonLock | null,
  baseUrl: string,
  health: (url: string) => Promise<HealthBody | null>,
): Promise<{ url: string; health: HealthBody } | null> {
  if (typeof lock?.host !== "string" || lock.instanceId === undefined) return null;
  let lockUrl: string;
  try {
    lockUrl = baseUrlFor(lock.host, lock.port);
  } catch {
    return null;
  }
  if (lockUrl === baseUrl) return null;
  const h = await health(lockUrl);
  if (h?.service !== "caret" || h.instanceId !== lock.instanceId) return null;
  if ((await health(baseUrl))?.instanceId === lock.instanceId) return null;
  return { url: lockUrl, health: h };
}

/** Move a stray daemon so no second one spawns beside it on this state dir: cycle the
 * service for a supervised one — the launcher rebinds from config.toml — else retire it
 * and let the caller spawn. True when it cycled, or tried to cycle, the service — either
 * way the supervisor window is spent. */
async function moveStray(deps: EnsureDeps, windowEnd: number): Promise<boolean> {
  const lock = deps.readLock();
  const stray = await strayDaemon(lock, deps.baseUrl, deps.health);
  if (!stray) return false;
  if (deps.service && (stray.health.supervised ?? stray.health.resident) === true) {
    // No pinned/newer guard: a cycle rebinds the build the launcher already runs.
    // ponytail: the unit pins `WORLD_VARS` from install, so a hook whose address drifted
    // by env alone cycles it back onto the old address; that drift needs
    // `caret install --refresh`.
    if (await restartService(deps.service, stray.health, "daemon on a stale address")) {
      await awaitSuccessor(deps, { prev: null, step: "service", until: windowEnd });
    }
    return true;
  }
  // ponytail: the caller spawns while this one drains (≤ DRAIN_DEADLINE_MS); a wildcard
  // bind on its port fails once and is respawned. Await its exit if that overlap matters.
  const ctx = { instanceId: stray.health.instanceId };
  if (await deps.retire(stray.url, lock)) {
    logInfo("retire", "daemon on a stale address retiring", ctx);
  } else {
    logWarn("retire", "daemon on a stale address not retired", ctx);
  }
  return false;
}

/** Whether the supervisor will start a daemon on its own. A status that cannot be read
 * counts as no. */
async function supervisorExpected(service: Supervisor): Promise<boolean> {
  const status = await service.status().catch(() => null);
  return status?.keepsAlive === true;
}

export interface VacateDeps {
  baseUrl: string;
  currentStateDir: string;
  /** How long the daemon being vacated has to let go once asked. */
  deadlineMs: number;
  health: (baseUrl: string) => Promise<HealthBody | null>;
  /** Ask the daemon at `baseUrl` to step down; false when it cannot be asked. */
  retire: (baseUrl: string) => Promise<boolean>;
  /** Read the daemon lock, or null if absent/unreadable. */
  readLock: () => DaemonLock | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Free the port for a daemon about to bind it in the foreground: retire the same-world,
 * unsupervised caret holding it — or the one the lock places on another address, after a
 * `daemon.host`/`daemon.port` edit — and wait until nothing answers there. Resolves
 * null once the port is free — or holds something that is not caret, which the bind
 * reports — and otherwise the reason it was left alone. A daemon refusing the token is
 * left alone, the refusal its reason. */
export async function vacatePort(deps: VacateDeps): Promise<string | null> {
  try {
    return await vacate(deps);
  } catch (e) {
    if (e instanceof DaemonAuthError) return e.message;
    throw e;
  }
}

async function vacate(deps: VacateDeps): Promise<string | null> {
  const deadline = deps.now() + deps.deadlineMs;
  let retired: string | undefined;
  const url = (await strayDaemon(deps.readLock(), deps.baseUrl, deps.health))?.url ?? deps.baseUrl;
  for (;;) {
    const h = await deps.health(url);
    if (h?.service !== "caret") return null;
    if (isForeignWorld(h, deps.currentStateDir)) return FOREIGN_WORLD_ERROR;
    // Retiring it would only have its supervisor start another to fight for the port.
    if ((h.supervised ?? h.resident) === true) {
      return 'caret\'s service already serves the review UI — run `caret install`, answer "No" to "Use these settings?" if it asks, then "I\'ll run it myself" to serve it from a terminal instead';
    }
    if (deps.now() >= deadline) return "the caret daemon did not stop in time";
    // Once per instance: a draining daemon keeps answering until it lets the port go.
    if (h.instanceId === undefined || h.instanceId !== retired) {
      if (!(await deps.retire(url))) {
        return "the caret daemon could not be asked to stop";
      }
      retired = h.instanceId;
    }
    await deps.sleep(100);
  }
}

/** Read + validate the daemon lock; null if missing or unparseable. */
export function readDaemonLock(): DaemonLock | null {
  const lock = readJsonFileSync(daemonLock()) as DaemonLock | null;
  if (lock && typeof lock.pid === "number" && typeof lock.port === "number") return lock;
  return null;
}

/** Read + validate the boot marker; null if missing or unparseable. */
export function readBootMarker(): BootMarker | null {
  const m = readJsonFileSync(daemonBootMarker()) as BootMarker | null;
  if (m && typeof m.pid === "number" && typeof m.claimedAt === "number") return m;
  return null;
}

/** The boot marker on disk. Every write lands whole — `link` for the claim, `rename` for
 * the reassignment — so a reader never takes a half-written marker for a stale one. A
 * marker that cannot be written is treated as claimed: it only guards another process's
 * spawn, and must never stop one. */
export function fileBootMarker(): BootMarkerStore {
  const write = (marker: BootMarker, place: (tmp: string, path: string) => void): void => {
    const path = daemonBootMarker();
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(marker), { mode: 0o600 });
    try {
      place(tmp, path);
    } finally {
      rmQuiet(tmp);
    }
  };
  return {
    claim: (marker) => {
      try {
        ensureStateDir();
        write(marker, linkSync);
        return true;
      } catch (e) {
        return (e as { code?: string }).code !== "EEXIST";
      }
    },
    assign: (pid) => {
      try {
        write({ pid, claimedAt: readBootMarker()?.claimedAt ?? 0 }, renameSync);
      } catch {
        // Left naming this process: the next caller clears it once this pid is dead or the
        // TTL passes.
      }
    },
    read: readBootMarker,
    clear: () => rmQuiet(daemonBootMarker()),
  };
}

/** Drop the boot marker, but only when it names THIS process — the daemon a hook spawned,
 * once its lock is written or it exits. A marker naming another pid is someone else's
 * boot, so for a supervised or `caret serve` daemon this is a no-op. */
export function removeOwnBootMarker(): void {
  if (readBootMarker()?.pid === process.pid) rmQuiet(daemonBootMarker());
}

function rmQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone — nothing to do.
  }
}

/** Liveness probe via signal 0 (kills nothing). ESRCH ⇒ dead; EPERM ⇒ alive but
 * owned by another user (treated as alive — we must not assume it's an orphan).
 * A pid ≤ 0 makes kill(2) target a group (or, at -1, every process), never one
 * daemon, so it reads as dead. */
export function isPidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

export function removeDaemonLock(): void {
  rmQuiet(daemonLock());
}

/** Remove the daemon lock, but only when it names THIS process. `removeDaemonLock`
 * is for a caller that has already established the lock is stale; this is for a
 * daemon tearing itself down, where the file on disk may belong to whichever
 * daemon won the port — and unlinking that one would strand a live daemon nothing
 * can find. Carrying the ownership check here is what lets a daemon wire its
 * cleanup BEFORE it binds (see runDaemon). */
export function removeOwnDaemonLock(): void {
  if (readDaemonLock()?.pid === process.pid) removeDaemonLock();
}

/** Ask a stale daemon to step down. Returns true if a graceful shutdown was
 * initiated; false if nothing could be done (pre-fix daemon: no route, no lock).
 * Rejects with DaemonAuthError when the daemon refuses the token: it is alive and
 * owns the port, so it is never signalled. */
export async function retireDaemon(
  baseUrl: string,
  lock: DaemonLock | null,
  currentStateDir: string,
  kill: (pid: number, signal: "SIGTERM") => void = (pid, sig) => process.kill(pid, sig),
): Promise<boolean> {
  // Preferred: the daemon's own loopback retire endpoint (drains, then exits).
  try {
    const res = await daemonFetch(`${baseUrl}/api/retire`, {
      method: "POST",
      signal: AbortSignal.timeout(1000),
    });
    if (res.ok) return true;
  } catch (e) {
    if (e instanceof DaemonAuthError) throw e;
    // network error / timeout → fall through to the SIGTERM fallback.
  }
  // Fallback: a daemon without /api/retire (a pre-fix build) — SIGTERM the lock's
  // PID, if we have a live one. Never a foreign world's pid (EXC-461): ensureDaemon
  // only retires same-world daemons, so a foreign lock here means the lock and the
  // port disagree — killing that pid would take down another world's daemon. A
  // legacy lock (no stateDir) predates worlds and is treated as our own.
  const sameWorld = lock?.stateDir === undefined || sameWorldPath(lock.stateDir, currentStateDir);
  if (lock && sameWorld && isPidAlive(lock.pid)) {
    try {
      kill(lock.pid, "SIGTERM");
      return true;
    } catch {
      // race: it already exited, or it isn't ours — nothing more we can do.
    }
  }
  return false;
}

/** The argv that re-invokes this caret with `subcommand`. */
export function selfCommand(subcommand: string): string[] {
  // Compiled binary: process.execPath IS the caret binary. Dev (`bun run
  // src/cli.ts`) AND the npm bundle (`bun dist/cli.js`) run under bun and must
  // re-pass the script path — otherwise the spawned child is `[bun, subcommand]`,
  // which has no script to run (EXC-643).
  if (buildKind() === "binary") return [process.execPath, subcommand];
  return [process.execPath, process.argv[1] as string, subcommand];
}

/** Open the append-mode fd the detached daemon's stdout/stderr is redirected
 * to, rotating it first if it is already oversized — the spawn-path rotation check. A
 * supervised daemon never passes through here and rotates on its own upkeep tick instead
 * (rotateDaemonStderr below). The explicit chmod covers an upgraded install, whose existing
 * file predates the mode argument (which only applies on create). "ignore"
 * means the log is unopenable and the output is discarded; the daemon still
 * spawns. */
export function openDaemonStderr(s: Settings): number | "ignore" {
  const path = daemonStderrLogFile();
  try {
    ensureLogsDir();
    rotateIfOversized(path, logMaxSize(s), logKeep(s));
    const fd = openSync(path, "a", 0o600);
    chmodSync(path, 0o600);
    return fd;
  } catch {
    // Best-effort warn (the same unwritable state dir usually silences
    // caret.log too).
    logWarn("spawn", "daemon stderr log unopenable; discarding output");
    return "ignore";
  }
}

/** Rotate daemon-stderr.log if it has grown past the threshold. The supervised daemon's
 * own rotation site: a supervisor starts it directly, so it never passes through
 * spawnDaemon, where the other check lives (EXC-1164). Copy-truncate, so the supervisor's
 * open descriptor keeps appending across it. */
export function rotateDaemonStderr(s: Settings): void {
  rotateIfOversized(daemonStderrLogFile(), logMaxSize(s), logKeep(s));
}

/** The working directory `spawnDaemon`'s child and the service unit's
 * `WorkingDirectory` pin the daemon to. The daemon is a
 * machine-wide singleton that outlives whatever project directory happened to
 * start it, and an inherited cwd is a directory it has no business holding: an
 * exec worktree torn down after its PR merged left daemons unable to
 * `Bun.spawn` anything at all — absolute paths included — because posix_spawn
 * needs a live cwd (EXC-1155). Root is chosen because it cannot be unlinked and
 * needs no `ensureStateDir` first, and nothing resolves against it: every caret
 * path is absolute from `stateDir()`, and the one path arriving from outside —
 * the agent's `planFilePath` — is absolute by contract. */
export const DAEMON_CWD = "/";

/** Spawn the on-demand daemon a hook falls back to when no service keeps one up; it
 * idle-exits. Pinned to `DAEMON_CWD`, with stdout/stderr redirected to
 * daemon-stderr.log. */
export function spawnDaemon(s: Settings, spawn: typeof Bun.spawn = Bun.spawn): number {
  const out = openDaemonStderr(s);
  const child = spawn(selfCommand("daemon"), {
    cwd: DAEMON_CWD,
    stdio: ["ignore", out, out],
    detached: true,
    env: process.env,
  });
  child.unref();
  return child.pid;
}

/** `backoff`'s sleep for `attempt`, before its jitter. */
function backoffFloorMs(attempt: number): number {
  return Math.min(150 * 2 ** attempt, 1500);
}

export async function backoff(attempt: number): Promise<void> {
  await Bun.sleep(backoffFloorMs(attempt) + Math.floor(Math.random() * 150));
}

const PROD_MAX_ATTEMPTS = 12;

/** Production's `windowMs`: what `PROD_MAX_ATTEMPTS` backoffs take at the least. */
export const SUPERVISOR_WINDOW_MS = Array.from({ length: PROD_MAX_ATTEMPTS }, (_, attempt) =>
  backoffFloorMs(attempt),
).reduce((sum, ms) => sum + ms, 0);

/** Whether the launcher execs a pinned root. */
function isLauncherPinned(): boolean {
  const pin = readPinnedRoot();
  return pin !== null && isRunnableRoot(pin);
}

/** The root a `--from-local` install pinned the launcher to, or null when there is none
 * or the record cannot be read. Only a newline-terminated first line counts: the
 * launcher's `read` rejects a last line with no newline. */
export function readPinnedRoot(): string | null {
  try {
    const text = readFileSync(launcherPinnedRootFile(), "utf8");
    const nl = text.indexOf("\n");
    if (nl < 0) return null;
    return text.slice(0, nl).trim() || null;
  } catch {
    return null;
  }
}

/** Whether the launcher would exec `root`: its `bin/caret` is executable and it has a UI
 * — a compiled `bin/caret-native` or `ui/dist`. Keep in sync with `root_runnable()` in
 * bin/caret-launcher. */
export function isRunnableRoot(root: string): boolean {
  try {
    accessSync(join(root, "bin", "caret"), constants.X_OK);
    try {
      accessSync(join(root, "bin", "caret-native"), constants.X_OK);
      return true;
    } catch {
      return statSync(join(root, "ui", "dist", "index.html")).isFile();
    }
  } catch {
    return false;
  }
}

/** The production EnsureDeps. `service` builds this world's supervisor, and is called
 * only when this world's install recorded one. `reserveMs` is the caller's: what its hook
 * can spare the fallback spawn past the supervisor window. */
export async function prodEnsureDeps(
  s: Settings,
  service: () => Supervisor,
  reserveMs: number,
): Promise<EnsureDeps> {
  // The hook's own world (resolved state dir, EXC-461) — both its reuse
  // identity and the retire fallback's SIGTERM gate.
  const world = stateDir();
  return {
    // The supervisor is machine-wide, so only the world that installed it may cycle it.
    // Not residency: a dev daemon is resident too.
    service: existsSync(launcherServiceFile()) ? service() : undefined,
    pinned: isLauncherPinned(),
    // ponytail: on Linux, ip_nonlocal_bind reads every address as local; add an explicit
    // setting if remote mode is ever needed there. A roaming device handed the server's
    // LAN address on another network reads local too, and spawns its own daemon.
    remote: isExposed(s.daemon.host) && (await isAddrNotAvail(s.daemon.host)),
    baseUrl: daemonBaseUrl(s),
    currentBuild: await currentBuildId(),
    currentVersion: VERSION,
    currentStateDir: world,
    health: httpHealth,
    readLock: readDaemonLock,
    isAlive: isPidAlive,
    retire: (baseUrl, lock) => retireDaemon(baseUrl, lock, world),
    removeLock: removeDaemonLock,
    spawn: () => spawnDaemon(s),
    bootMarker: fileBootMarker(),
    timing: {
      backoff,
      maxAttempts: PROD_MAX_ATTEMPTS,
      now: () => performance.now(),
      wallNow: Date.now,
      windowMs: SUPERVISOR_WINDOW_MS,
      reserveMs,
    },
  };
}
