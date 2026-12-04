// State/config directory and file-path resolution. Every path under caret's two
// XDG roots is resolved here, lazily, so tests can override XDG_STATE_HOME /
// XDG_CONFIG_HOME per-case. (The CARET_* tunables and their accessors live in
// src/config/settings.ts (EXC-430); daemon identity/build fingerprinting lives
// in src/lib/build-id.ts.)

import { chmodSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";

/** Resolve a caret directory under one of the two XDG roots: `$<envVar>/caret`
 * or `<homedir()>/<fallback>/caret`. The shared template behind stateDir() and
 * configDir(); read lazily so tests can override the env var per-case. */
function xdgDir(envVar: string, fallback: string): string {
  const base = process.env[envVar] || `${homedir()}/${fallback}`;
  return `${base}/caret`;
}

/** Root state dir: $XDG_STATE_HOME/caret or ~/.local/state/caret. */
export function stateDir(): string {
  return xdgDir("XDG_STATE_HOME", ".local/state");
}

/** Directory holding one <id>.json per persisted review. */
export function reviewsDir(): string {
  return `${stateDir()}/reviews`;
}

/** The accents the review page last reported, for the menubar app's card. */
export function accentFile(): string {
  return `${stateDir()}/accent.json`;
}

/** Directory holding the downloaded rumdl binary + its formatting config
 * (EXC-828). caret owns this dir (off PATH) and installs rumdl into it on first
 * plan format; ensureStateDir() keeps it at 0700 like the rest of stateDir. */
export function rumdlDir(): string {
  return `${stateDir()}/rumdl`;
}

/** Absolute path to the downloaded rumdl binary. */
export function rumdlBin(): string {
  return `${rumdlDir()}/rumdl`;
}

/** Absolute path to rumdl's formatting-only config, written beside the binary. */
export function rumdlConfig(): string {
  return `${rumdlDir()}/rumdl.toml`;
}

/** The stable launcher a service unit names, forever (EXC-1160). */
export function launcherPath(): string {
  return `${stateDir()}/bin/caret`;
}

/** Single-value records the launcher reads at exec time: `bun-path` (written here),
 * `pinned-root` (EXC-1168), `service` (EXC-1167). One line each, newline-terminated —
 * the launcher's `read -r` reports EOF without one and treats the record as absent.
 * `service` is the launchd label WITHOUT `.plist` on macOS and the full unit name WITH
 * `.service` on Linux; only macOS appends a suffix. */
export function launcherRecordDir(): string {
  return `${stateDir()}/launcher`;
}

/** Copies of the published caret `caret install` ran as, one dir per version, which the
 * launcher scans beside the agents' caches. */
export function ownedRootsDir(): string {
  return `${stateDir()}/roots`;
}

/** The menubar app's copies, one dir per bundle build. Not under stateDir()/bin, which
 * uninstallLauncher() deletes whole while the app stays installed. */
export function menubarDir(): string {
  return `${stateDir()}/menubar`;
}

/** Absolute `bun`, recorded at service-install time. */
export function launcherBunFile(): string {
  return `${launcherRecordDir()}/bun-path`;
}

/** The checkout `caret install --from-local` pins the launcher to. */
export function launcherPinnedRootFile(): string {
  return `${launcherRecordDir()}/pinned-root`;
}

/** The unit's name, in the per-platform form launcherRecordDir() describes. */
export function launcherServiceFile(): string {
  return `${launcherRecordDir()}/service`;
}

/** Root config dir: $XDG_CONFIG_HOME/caret or ~/.config/caret. Separate from
 * stateDir(), which `mise run dev` isolates and wipes; which file inside this dir
 * is read is configFile()'s call — dev points CARET_CONFIG_FILE at
 * config.dev.toml. */
export function configDir(): string {
  return xdgDir("XDG_CONFIG_HOME", ".config");
}

/** User-editable settings file (see src/config/settings.ts). CARET_CONFIG_FILE
 * overrides it outright — the dev task points that at config.dev.toml (and, under
 * --fresh, into that run's own ephemeral state dir, which starts empty so the boot
 * read falls back to defaults), keeping `mise run dev` fully isolated from the
 * production config. A blank value counts as unset. */
export function configFile(): string {
  return process.env.CARET_CONFIG_FILE || `${configDir()}/config.toml`;
}

/** Custom theme files: <configDir()>/themes. */
export function themesDir(): string {
  return `${configDir()}/themes`;
}

/** Dev-only settings file: $XDG_CONFIG_HOME/caret/config.dev.toml. The dev task
 * points CARET_CONFIG_FILE here so `mise run dev` reads its own config, never the
 * user's production config.toml (EXC-781). */
export function devConfigFile(): string {
  return `${configDir()}/config.dev.toml`;
}

/** The retired machine-global prefs file, read only by migratePrefsFile (prefs.ts),
 * which carries its `updates.check` opt-out into config.toml and deletes it. */
export function prefsFile(): string {
  return `${stateDir()}/prefs.json`;
}

/** The daemon's update-check record: when it last asked whether a newer caret
 * exists, and what it concluded (EXC-1205). A small machine-global marker under
 * stateDir — an on-demand daemon exits on idle and every daemon restarts on an upgrade,
 * so the verdict has to outlive the process that computed it. */
export function updateCheckFile(): string {
  return `${stateDir()}/update-check.json`;
}

/** The answers of the last finished interactive `caret install`. */
export function installAnswersFile(): string {
  return `${stateDir()}/install-answers.json`;
}

/** Directory holding the live logs, their archive/, the rotation locks, and
 * `caret redact`'s *.redacted.log siblings — so the state dir's root stays
 * reviews, the daemon lock, and the update-check record (EXC-1068). */
export function logsDir(): string {
  return `${stateDir()}/logs`;
}

/** Directory holding the gzipped rotations of the live logs, each named
 * `<log>-<stamp>.log.gz`. Created lazily by the first rotation. */
export function logArchiveDir(): string {
  return `${logsDir()}/archive`;
}

/** Leveled NDJSON log for the short-lived `caret review` hook process (info
 * default; see log.ts), shared by the writer and `/caret doctor`. */
export function logFile(): string {
  return `${logsDir()}/caret.log`;
}

/** The daemon's leveled NDJSON log — the path createDaemonLogger opens and
 * rotates. Pure NDJSON: raw crash output goes to daemonStderrLogFile(). */
export function daemonLogFile(): string {
  return `${logsDir()}/daemon.log`;
}

/** The detached daemon's raw stderr, which spawnDaemon redirects here — and which
 * open_daemon_log() in bin/caret-launcher opens in bash for a supervised daemon, which
 * never reaches spawnDaemon; test/structure/service-log-path.test.ts holds that shell
 * half. Holds whatever the process writes outside the logger — stack traces from a
 * crash before or around the NDJSON sink — so daemon.log stays parseable. */
export function daemonStderrLogFile(): string {
  return `${logsDir()}/daemon-stderr.log`;
}

/** The menubar app's stderr, which its LaunchAgent redirects here: launchd discards a
 * job's stdio otherwise, so a bad-flag exit or a crash would leave no trace. */
export function menubarStderrLogFile(): string {
  return `${logsDir()}/menubar-stderr.log`;
}

/** Single-instance lock file: written atomically on daemon bind and removed on
 * every exit path. Holds a DaemonLock record so a newer caret can discover and
 * gracefully retire an older unsupervised one (EXC-406); a supervised one is cycled
 * through its service instead. */
export function daemonLock(): string {
  return `${stateDir()}/daemon.lock`;
}

/** Daemon auth token: minted owner-only by a daemon that requires one, read by the CLI. */
export function daemonTokenFile(): string {
  return `${stateDir()}/daemon.token`;
}

/** Boot marker: claimed before a hook spawns a daemon and dropped once that daemon's lock
 * is written, so at most one daemon of this state dir boots at a time. */
export function daemonBootMarker(): string {
  return `${stateDir()}/daemon.boot`;
}

/** Create `target` (the state dir, or a child like reviewsDir()) at 0700, the
 * single mode-enforcing path every mkdir-of-stateDir site routes through so the
 * dir holding plan bodies is never world-readable (EXC-539). Sync so both the
 * sync (log/lock/spawn) and async (store) callers share one helper.
 *
 * Recursive mkdir does NOT chmod an already-existing directory, so the root
 * mode is otherwise a create-order race — a no-mode caller (lock, spawn)
 * reaching it first leaves stateDir at the umask-derived 0755. We close that by
 * chmodding `target`, and when `target` lives under stateDir (e.g. reviewsDir),
 * tightening the root too. The helper may throw; callers keep their own failure
 * handling. */
export function ensureStateDir(target = stateDir()): void {
  mkdirSync(target, { recursive: true, mode: 0o700 });
  chmodSync(target, 0o700);
  const root = stateDir();
  if (target !== root && target.startsWith(`${root}/`)) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
  }
}

/** Create logsDir() at 0700 and migrate an install that predates it, moving a
 * top-level caret.log/daemon.log into logs/ and tightening it to 0600 (both
 * were umask-derived before EXC-1068). Every log writer calls this before
 * opening its destination, so the move happens once, on whichever process
 * starts first.
 *
 * Concurrency-safe without a lock: an existing destination means the migration
 * already ran, and renameSync is atomic, so two processes racing on the same
 * legacy file cannot lose data — the loser finds its source gone and swallows
 * the ENOENT. May throw like ensureStateDir; callers keep their own handling. */
export function ensureLogsDir(): void {
  ensureStateDir(logsDir());
  for (const name of ["caret.log", "daemon.log"]) {
    const from = `${stateDir()}/${name}`;
    const to = `${logsDir()}/${name}`;
    if (!existsSync(from) || existsSync(to)) continue;
    try {
      renameSync(from, to);
      chmodSync(to, 0o600);
    } catch {
      // Lost the race, or the legacy file is unreadable: either way the live
      // path is what matters and the writer opens it next.
    }
  }
}
