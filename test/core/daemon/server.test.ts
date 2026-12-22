import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type BootOptions, bootDaemon, type TestDaemon } from "@test/support/daemon.ts";
import { fakeDiagnostics } from "@test/support/diagnostics.ts";
import { withEnv } from "@test/support/env.ts";
import { makeFakeUiAssets } from "@test/support/fake-ui-assets.ts";
import { manualTimer } from "@test/support/manual-timer.ts";
import { type RecordedEmit, recordingLog } from "@test/support/recording-log.ts";
import { expectNeverLogsBody } from "@test/support/redaction.ts";
import { themeFileText } from "@test/support/theme.ts";
import { PLAN_REJECTED_MESSAGE, VANITY_HOST } from "@/config/constants.ts";
import { configValuesOf, loadSettings } from "@/config/settings.ts";
import {
  isClientLive,
  isCrossOrigin,
  isForeignHost,
  isForwardedHttps,
  LIVE_CLIENT_WINDOW_MS,
  ownAddress,
  ownNames,
} from "@/daemon/guards.ts";
import { VERSION } from "@/lib/build-id.ts";
import { createDaemonLogger } from "@/lib/log.ts";
import type {
  CustomThemes,
  ReleaseNote,
  ThemeUpload,
  ThemeUploadRefusal,
  UpdateChanges,
  UpdateReport,
} from "@/lib/types.ts";
import { formatPlanMarkdown } from "@/plan/markdown.ts";
import type { Store } from "@/review/store.ts";
import { routeIncomingPlan } from "@/review/threading.ts";
import { SUPERVISED_VAR } from "@/service/manager.ts";
import { createAccentStore } from "@/theme/accent.ts";
import { MAX_THEME_FILE_BYTES, THEME_FILE_TOO_LARGE } from "@/theme/load.ts";
import { parseThemeFile } from "@/theme/schema.ts";

// Resolver injected as a dep — the core daemon stays tool-agnostic and never
// reaches into src/ui/assets.ts.
const { fakeAssets, cleanup: cleanupAssets } = makeFakeUiAssets();

let dir: string;
let d: TestDaemon;
let store: Store;
let srv: { port: number; stop(): void };
let base: string;

async function boot(opts: BootOptions = {}) {
  // Default config.toml and the themes folder into the temp dir so no test touches
  // the developer's real ones.
  d = await bootDaemon(dir, {
    configPath: join(dir, "config.toml"),
    themesDir: join(dir, "themes"),
    ...opts,
  });
  store = d.store;
  srv = { port: d.port, stop: d.stop };
  base = d.url;
}

// A promise that resolves the first time the daemon's idle/retire shutdown fires,
// plus the onShutdown callback to hand to boot(). Awaiting the signal is the
// deterministic alternative to sleeping past idleMs and then polling a counter:
// the test proceeds the instant the daemon actually shuts down, never sooner and
// no slower. `fired` lets the negative tests assert a shutdown has NOT happened
// (within a bounded grace) without racing the promise.
function shutdownSignal(): {
  onShutdown: () => void;
  shutdown: Promise<void>;
  fired: () => boolean;
} {
  let resolved = false;
  let resolve!: () => void;
  const shutdown = new Promise<void>((r) => {
    resolve = r;
  });
  return {
    onShutdown: () => {
      resolved = true;
      resolve();
    },
    shutdown,
    fired: () => resolved,
  };
}

// Resolves when the daemon's long-poll actually parks on the decision pipe — the
// registration signal a fixed sleep can only approximate, and the sleep spends the
// heartbeat window it is trying to win (EXC-468). Latches on the first park only;
// awaiting it a second time in the same test resolves at once.
function decisionParked(): { onDecisionAwaited: () => void; parked: Promise<void> } {
  let fire!: () => void;
  const parked = new Promise<void>((r) => {
    fire = r;
  });
  return { onDecisionAwaited: () => fire(), parked };
}

async function resolve(id: string, body: Record<string, unknown>) {
  await d.resolve(id, body);
}

/**
 * Boot with a manual idle timer and shutdown signal wired in, so a test can
 * fire the timer and await the shutdown deterministically instead of racing a
 * real `idleMs` delay — which, under load, can fire between boot and the test's
 * first request (EXC-647). `opts` merges on top of the idleMs:30 default.
 */
async function bootWithManualIdle(
  opts: BootOptions = {},
): Promise<{ sig: ReturnType<typeof shutdownSignal>; timer: ReturnType<typeof manualTimer> }> {
  const sig = shutdownSignal();
  const timer = manualTimer();
  await boot({
    idleMs: 30,
    onShutdown: sig.onShutdown,
    setIdleTimer: timer.setTimer,
    clearIdleTimer: timer.clearTimer,
    ...opts,
  });
  return { sig, timer };
}

async function newReview(body: Record<string, unknown> = {}) {
  return { id: await d.seed(body) };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "caret-daemon-"));
});
afterEach(async () => {
  srv?.stop();
  await rm(dir, { recursive: true, force: true });
  cleanupAssets();
});

test("GET /api/health returns the caret identity signature", async () => {
  await boot();
  const body = await (await fetch(`${base}/api/health`)).json();
  expect(body).toMatchObject({ service: "caret" });
  expect(typeof body.version).toBe("string");
});

// ---- single-instance lock + graceful retire (EXC-406) ----

test("GET /api/health includes the build fingerprint", async () => {
  await boot({ buildId: "build-abc" });
  const body = (await (await fetch(`${base}/api/health`)).json()) as { build?: string };
  expect(body.build).toBe("build-abc");
});

test("health includes the commit when provided", async () => {
  await boot({ commit: "c0ffee00" });
  const body = (await (await fetch(`${base}/api/health`)).json()) as { commit?: string };
  expect(body.commit).toBe("c0ffee00");
});

test("health omits commit when the daemon has none", async () => {
  await boot();
  const body = (await (await fetch(`${base}/api/health`)).json()) as { commit?: string };
  expect(body.commit).toBeUndefined();
});

// ---- dev-build signal in health (EXC-556) ----

test("GET /api/health reports isDev as a boolean", async () => {
  // The UI's "local build" badge keys on this flag. It derives from
  // isCompiledBinary() (a process-constant), so assert it's present and a
  // boolean rather than a fixed value — the true/false truth table is proven
  // in test/core/lib/build-id.test.ts.
  await boot();
  const body = (await (await fetch(`${base}/api/health`)).json()) as { isDev?: unknown };
  expect(typeof body.isDev).toBe("boolean");
});

// ---- supervision in health (EXC-1251) ----

// A hook cycles the service for its supervised daemon and retires any other, so the
// daemon says which it is rather than leaving the peer to infer it from `resident`.
test.each<[string, string | undefined, boolean]>([
  ["true under a supervisor", "1", true],
  ["false with none", undefined, false],
])("GET /api/health reports supervised %s", async (_title, env, expected) => {
  await boot();
  const body = await withEnv(
    { [SUPERVISED_VAR]: env },
    async () => (await (await fetch(`${base}/api/health`)).json()) as { supervised?: unknown },
  );
  expect(body.supervised).toBe(expected);
});

// ---- active adapter "source" in health (EXC-791) ----

test("GET /api/health publishes the active adapter source when provided", async () => {
  await boot({ source: "opencode" });
  const body = (await (await fetch(`${base}/api/health`)).json()) as { source?: string };
  expect(body.source).toBe("opencode");
});

test("GET /api/health omits source when the daemon declares none", async () => {
  await boot();
  const body = (await (await fetch(`${base}/api/health`)).json()) as { source?: string };
  expect(body.source).toBeUndefined();
});

test("the lock file is written on bind with pid/port/build/version", async () => {
  const lockPath = join(dir, "daemon.lock");
  await boot({ lockPath, buildId: "build-abc" });
  const lock = JSON.parse(readFileSync(lockPath, "utf-8")) as Record<string, unknown>;
  expect(lock.pid).toBe(process.pid);
  expect(lock.port).toBe(srv.port);
  expect(lock.build).toBe("build-abc");
  expect(typeof lock.version).toBe("string");
  expect(typeof lock.startedAt).toBe("number");
});

// ---- world identity in health + lock (EXC-461) ----

test("GET /api/health includes stateDir and instanceId when provided", async () => {
  await boot({ stateDir: "/x/caret", instanceId: "inst123" });
  const body = (await (await fetch(`${base}/api/health`)).json()) as {
    stateDir?: string;
    instanceId?: string;
  };
  expect(body.stateDir).toBe("/x/caret");
  expect(body.instanceId).toBe("inst123");
});

test("GET /api/health omits stateDir and instanceId when not provided", async () => {
  await boot();
  const body = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
  expect("stateDir" in body).toBe(false);
  expect("instanceId" in body).toBe(false);
});

// ---- approve variants declared per review ----

const VARIANTS = [
  { id: "approve", label: "Approve" },
  { id: "yolo", label: "Approve & auto", description: "all gas" },
];

async function servedVariants(id: string): Promise<unknown> {
  const body = (await (await fetch(`${base}/api/reviews/${id}`)).json()) as Record<string, unknown>;
  return body.approveVariants;
}

test("GET /api/health carries no approve variants", async () => {
  await boot();
  const body = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
  expect("approveVariants" in body).toBe(false);
});

test("a review serves the approve variants it declared", async () => {
  await boot();
  const { id } = await newReview({ approveVariants: VARIANTS });
  expect(await servedVariants(id)).toEqual(VARIANTS);
});

test("a revision that declares no variants keeps the review's list", async () => {
  await boot();
  const { id } = await newReview({ approveVariants: VARIANTS });
  await resolve(id, { behavior: "deny", feedback: "redo" });
  await newReview({ plan: "# v2\n\nrevised" });
  expect(await servedVariants(id)).toEqual(VARIANTS);
});

test("a revision that declares variants replaces the review's list", async () => {
  await boot();
  const { id } = await newReview({ approveVariants: VARIANTS });
  await resolve(id, { behavior: "deny", feedback: "redo" });
  const revisedVariants = [{ id: "only", label: "Only" }];
  await newReview({ plan: "# v2\n\nrevised", approveVariants: revisedVariants });
  expect(await servedVariants(id)).toEqual(revisedVariants);
});

test.each([[[]], [[{ id: "", label: "x" }]], [[{ id: "x" }]]])(
  "a malformed approveVariants %j degrades to none and keeps the review",
  async (approveVariants) => {
    await boot();
    const { id } = await newReview({ approveVariants });
    expect(await servedVariants(id)).toBeUndefined();
    expect(store.get(id)?.status).toBe("pending");
  },
);

test("resolving with an undeclared acceptMode is refused and leaves the review pending", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const { id } = await newReview({ approveVariants: VARIANTS });
  const res = await d.resolve(id, { behavior: "allow", acceptMode: "nope" });
  expect(res.status).toBe(400);
  expect(typeof ((await res.json()) as { error?: unknown }).error).toBe("string");
  expect(store.get(id)?.status).toBe("pending");
  expect(store.get(id)?.decision).toBeUndefined();
  expect(recs.filter((r) => r.step === "resolve").at(-1)).toMatchObject({
    level: "info",
    extra: { acceptMode: "nope" },
  });
});

test("resolving with a declared acceptMode succeeds", async () => {
  await boot();
  const { id } = await newReview({ approveVariants: VARIANTS });
  expect((await d.resolve(id, { behavior: "allow", acceptMode: "yolo" })).status).toBe(200);
});

test("a deny carrying an undeclared acceptMode still lands as a deny", async () => {
  await boot();
  const { id } = await newReview({ approveVariants: VARIANTS });
  expect((await d.resolve(id, { behavior: "deny", acceptMode: "nope" })).status).toBe(200);
  expect(store.get(id)?.status).toBe("rejected");
});

test("a review that declared no variants accepts any acceptMode", async () => {
  await boot();
  const { id } = await newReview();
  expect((await d.resolve(id, { behavior: "allow", acceptMode: "anything" })).status).toBe(200);
});

test.each([true, false])(
  "GET /api/health publishes approveCarriesNotes: %p as passed",
  async (approveCarriesNotes) => {
    await boot({ approveCarriesNotes });
    const body = (await (await fetch(`${base}/api/health`)).json()) as {
      approveCarriesNotes?: boolean;
    };
    expect(body.approveCarriesNotes).toBe(approveCarriesNotes);
  },
);

test("GET /api/health omits approveCarriesNotes when not passed", async () => {
  await boot();
  const body = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
  expect("approveCarriesNotes" in body).toBe(false);
});

// ---- daemon diagnostics endpoint (EXC-842) ----

test("GET /api/diagnostics returns the injected diagnostics body", async () => {
  const diag = fakeDiagnostics();
  await boot({ diagnostics: () => diag });
  const res = await fetch(`${base}/api/diagnostics`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(diag);
});

test("GET /api/diagnostics is 404 when the daemon wires no diagnostics thunk", async () => {
  await boot();
  const res = await fetch(`${base}/api/diagnostics`);
  expect(res.status).toBe(404);
});

// ---- custom themes endpoint ----

describe("GET /api/themes", () => {
  test("serves the folder's valid themes and per-file errors, read fresh per request", async () => {
    const themes = join(dir, "themes");
    mkdirSync(themes);
    writeFileSync(join(themes, "a.json"), themeFileText("theme-a"));
    writeFileSync(join(themes, "bad.json"), "{");
    await boot({ themesDir: themes });
    const fetchThemes = async () =>
      (await (await fetch(`${base}/api/themes`)).json()) as CustomThemes;

    const first = await fetchThemes();
    expect(first.themes.map((t) => t.id)).toEqual(["theme-a"]);
    expect(first.errors.map((e) => e.file)).toEqual(["bad.json"]);

    writeFileSync(join(themes, "b.json"), themeFileText("theme-b"));
    expect((await fetchThemes()).themes.map((t) => t.id)).toEqual(["theme-a", "theme-b"]);

    rmSync(join(themes, "a.json"));
    expect((await fetchThemes()).themes.map((t) => t.id)).toEqual(["theme-b"]);
  });
});

describe("POST /api/themes", () => {
  const themes = () => join(dir, "themes");
  const listing = () => (existsSync(themes()) ? readdirSync(themes()).sort() : []);
  const upload = (body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/themes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body,
    });

  test("saves <id>.json and answers the theme plus the folder's errors", async () => {
    mkdirSync(themes());
    writeFileSync(join(themes(), "broken.json"), "{");
    await boot();
    const res = await upload(themeFileText("nightly"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as ThemeUpload;
    expect(body.theme.id).toBe("nightly");
    expect(body.errors.map((e) => e.file)).toEqual(["broken.json"]);
    expect(listing()).toEqual(["broken.json", "nightly.json"]);
  });

  test("an upload replacing a duplicated id leaves GET serving it cleanly", async () => {
    mkdirSync(themes());
    writeFileSync(join(themes(), "a.json"), themeFileText("twin"));
    writeFileSync(join(themes(), "b.json"), themeFileText("twin"));
    await boot();
    expect((await upload(themeFileText("twin"))).status).toBe(200);
    const served = (await (await fetch(`${base}/api/themes`)).json()) as CustomThemes;
    expect(served.themes.map((t) => t.id)).toEqual(["twin"]);
    expect(served.errors).toEqual([]);
  });

  test("a save that left a file behind is a 200 naming it, logged as a warn", async () => {
    const { recs, log } = recordingLog();
    const parsed = parseThemeFile(themeFileText("nightly"));
    if (!parsed.ok) throw new Error("fixture must parse");
    const theme = parsed.file;
    await boot({
      log,
      themeWriter: {
        save: async () => ({ ok: true, theme, unremoved: ["old.json"], code: "EPERM" }),
      },
    });
    const res = await upload(themeFileText("nightly"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ theme, unremoved: ["old.json"] });
    expect(recs.find((r) => r.level === "warn" && r.step === "themes")?.extra).toEqual({
      errno: "EPERM",
      count: 1,
    });
  });

  test("an invalid upload is a 400 carrying its errors and writes nothing", async () => {
    await boot();
    const res = await upload("{ not json");
    expect(res.status).toBe(400);
    const body = (await res.json()) as ThemeUploadRefusal;
    expect(body.errors.length).toBeGreaterThan(0);
    expect(listing()).toEqual([]);
  });

  test("an oversized body is a 413 by declared and by measured length", async () => {
    await boot();
    const big = `${themeFileText("nightly")}${" ".repeat(MAX_THEME_FILE_BYTES)}`;
    const declared = await upload(big);
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ errors: [THEME_FILE_TOO_LARGE] });
    const streamed = await fetch(`${base}/api/themes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(big));
          c.close();
        },
      }),
    });
    expect(streamed.status).toBe(413);
    expect(await streamed.json()).toEqual({ errors: [THEME_FILE_TOO_LARGE] });
    expect(listing()).toEqual([]);
  });

  test("a BOM-prefixed body uploads", async () => {
    await boot();
    expect((await upload(`﻿${themeFileText("nightly")}`)).status).toBe(200);
    expect(listing()).toEqual(["nightly.json"]);
  });

  test("is CSRF-guarded and Host-guarded", async () => {
    await boot();
    expect((await upload(themeFileText("nightly"), { Origin: "http://evil.com" })).status).toBe(
      403,
    );
    expect((await upload(themeFileText("nightly"), { Host: "evil.com" })).status).toBe(403);
    expect(listing()).toEqual([]);
  });
});

// ---- update report endpoint (EXC-1205) ----

test("GET /api/update returns the injected update report", async () => {
  const report: UpdateReport = {
    install: "binary",
    version: "0.13.0",
    commit: "abc1234",
    checkEnabled: true,
    status: { kind: "behind-release", available: "0.14.0", command: "install --refresh" },
  };
  await boot({ updateReport: () => report });
  const res = await fetch(`${base}/api/update`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(report);
});

test("GET /api/update awaits an async thunk (EXC-1210)", async () => {
  // The production thunk reads the live `updates.check` per request, so it is a promise;
  // a handler that forgot to await it would serialize `{}`.
  const report: UpdateReport = {
    install: "binary",
    version: "0.13.0",
    commit: "abc1234",
    checkEnabled: false,
    status: { kind: "unavailable", reason: "disabled" },
  };
  await boot({ updateReport: async () => report });
  expect(await (await fetch(`${base}/api/update`)).json()).toEqual(report);
});

test("GET /api/update is 404 when the daemon wires no update thunk", async () => {
  await boot();
  const res = await fetch(`${base}/api/update`);
  expect(res.status).toBe(404);
});

// ---- update changes endpoint (EXC-1452) ----

test("GET /api/update/changes serves the thunk's payload", async () => {
  const changes: UpdateChanges = { kind: "releases", releases: [{ version: "0.14.0", body: "x" }] };
  await boot({ updateChanges: async () => changes });
  const res = await fetch(`${base}/api/update/changes`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(changes);
});

test("GET /api/update/changes is 502 when there is nothing to describe", async () => {
  await boot({ updateChanges: async () => null });
  expect((await fetch(`${base}/api/update/changes`)).status).toBe(502);
});

test("GET /api/update/changes is 404 when unwired", async () => {
  await boot();
  expect((await fetch(`${base}/api/update/changes`)).status).toBe(404);
});

test("GET /api/update/notes serves the notes since the version asked about", async () => {
  const notes: ReleaseNote[] = [{ version: "1.5.0", body: "x" }];
  let asked: string | undefined;
  await boot({
    releaseNotes: async (since) => {
      asked = since;
      return notes;
    },
  });
  const res = await fetch(`${base}/api/update/notes?since=1.3.0`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(notes);
  expect(asked).toBe("1.3.0");
});

test("GET /api/update/notes is 502 when the notes cannot be read", async () => {
  await boot({ releaseNotes: async () => null });
  expect((await fetch(`${base}/api/update/notes?since=1.3.0`)).status).toBe(502);
});

test("GET /api/update/notes is 404 when unwired", async () => {
  await boot();
  expect((await fetch(`${base}/api/update/notes?since=1.3.0`)).status).toBe(404);
});

test("GET /api/health publishes a wired restartHint", async () => {
  await boot({ restartHint: "Then restart OpenCode." });
  const body = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
  expect(body.restartHint).toBe("Then restart OpenCode.");
});

test("GET /api/health omits restartHint when none is wired", async () => {
  await boot();
  const body = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
  expect("restartHint" in body).toBe(false);
});

test("GET /api/health publishes a wired home directory", async () => {
  await boot({ home: "/Users/dev" });
  const body = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
  expect(body.home).toBe("/Users/dev");
});

test("GET /api/health omits home when none is wired", async () => {
  await boot();
  const body = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
  expect("home" in body).toBe(false);
});

test("the lock file records stateDir and instanceId", async () => {
  const lockPath = join(dir, "daemon.lock");
  await boot({ lockPath, stateDir: "/x/caret", instanceId: "inst123" });
  const lock = JSON.parse(readFileSync(lockPath, "utf-8")) as Record<string, unknown>;
  expect(lock.stateDir).toBe("/x/caret");
  expect(lock.instanceId).toBe("inst123");
});

test("the lock file records the bound host", async () => {
  const lockPath = join(dir, "daemon.lock");
  await boot({ lockPath, hostname: "::1" });
  const lock = JSON.parse(readFileSync(lockPath, "utf-8")) as Record<string, unknown>;
  expect(lock.host).toBe("::1");
});

test("the listen record carries instanceId but never the state dir", async () => {
  const { recs, log } = recordingLog();
  await boot({ log, stateDir: "/secret-home/caret", instanceId: "inst123" });
  const listen = recs.find((r) => r.step === "listen");
  expect((listen?.extra as { instanceId?: string } | undefined)?.instanceId).toBe("inst123");
  // stateDir is identifying (contains the username) — it must never reach a log.
  expectNeverLogsBody(recs, "/secret-home");
});

test("stop() removes the lock file", async () => {
  const lockPath = join(dir, "daemon.lock");
  await boot({ lockPath });
  expect(existsSync(lockPath)).toBe(true);
  srv.stop();
  expect(existsSync(lockPath)).toBe(false);
});

test("POST /api/retire returns 200, shuts down, and removes the lock", async () => {
  const lockPath = join(dir, "daemon.lock");
  const sig = shutdownSignal();
  await boot({ lockPath, onShutdown: sig.onShutdown });
  const res = await fetch(`${base}/api/retire`, { method: "POST" });
  expect(res.status).toBe(200);
  // The graceful path defers stop()+onShutdown one tick so the 200 flushes first;
  // await the shutdown rather than sleeping past the defer.
  await sig.shutdown;
  expect(existsSync(lockPath)).toBe(false);
});

test("POST /api/retire from a foreign origin is blocked (403, no shutdown)", async () => {
  const lockPath = join(dir, "daemon.lock");
  const sig = shutdownSignal();
  await boot({ lockPath, onShutdown: sig.onShutdown });
  const res = await fetch(`${base}/api/retire`, {
    method: "POST",
    headers: { Origin: "http://evil.com" },
  });
  expect(res.status).toBe(403);
  // Proving the NON-event (no shutdown): no signal to await, so allow a small
  // grace for any (erroneous) deferred shutdown to have fired, then assert it didn't.
  await Bun.sleep(20);
  expect(sig.fired()).toBe(false);
  expect(existsSync(lockPath)).toBe(true);
});

// ---- drain-and-release on handoff (EXC-1165) ----
// liveness.test.ts pins the idle/drain rules; these pin each route's wiring to them.

// A decision its hook has not read yet: settled on the pipe, never cleared by a
// GET …/decision — exactly what a drain waits out. Session "A" so the reviews a
// test seeds afterwards don't thread into it.
async function holdDrainOpen(): Promise<string> {
  const id = await d.seed({ sessionId: "A" });
  await resolve(id, { behavior: "allow" });
  // Timers run FIFO, so this lands after /resolve's deferred settle: a read before
  // that settle would leave an orphan entry holding the drain to its deadline.
  await new Promise((r) => setTimeout(r, 0));
  return id;
}

// The drain's deadline is its only warn-level record, so its absence means the
// drain released because its hold cleared.
function deadlineRecord(recs: RecordedEmit[]): RecordedEmit | undefined {
  return recs.find((r) => r.step === "drain" && r.level === "warn");
}

test("a decision resolved but unread holds the drain until its hook reads it", async () => {
  const sig = shutdownSignal();
  const { recs, log } = recordingLog();
  await boot({ log, onShutdown: sig.onShutdown });
  const id = await holdDrainOpen();
  expect((await fetch(`${base}/api/retire`, { method: "POST" })).status).toBe(200);
  await Bun.sleep(20);
  expect(sig.fired()).toBe(false);
  const decision = (await (await fetch(`${base}/api/reviews/${id}/decision`)).json()) as {
    behavior: string;
  };
  expect(decision.behavior).toBe("allow");
  await sig.shutdown;
  expect(deadlineRecord(recs)).toBeUndefined();
});

test("a drain with nothing to wait for releases on the next tick", async () => {
  const sig = shutdownSignal();
  await boot({ drainMs: 60_000, onShutdown: sig.onShutdown });
  d.drain();
  await sig.shutdown;
});

test("the idle timer cannot end a drain that is still waiting", async () => {
  const { sig, timer } = await bootWithManualIdle();
  const id = await holdDrainOpen();
  d.drain();
  // Once for the timer armed before the drain began, once for a request re-arming it.
  timer.fire();
  await fetch(`${base}/api/health`);
  timer.fire();
  expect(sig.fired()).toBe(false);
  await fetch(`${base}/api/reviews/${id}/decision`);
  await sig.shutdown;
});

test("a draining daemon refuses new reviews with 503", async () => {
  await boot();
  await holdDrainOpen();
  await fetch(`${base}/api/retire`, { method: "POST" });
  const res = await d.createReview({ sessionId: "B" });
  expect(res.status).toBe(503);
  expect((await d.listReviews()).some((r) => r.sessionId === "B")).toBe(false);
});

test("a long-poll still waiting keeps heartbeating through the drain", async () => {
  let parked = false;
  await boot({
    heartbeatMs: 30,
    onDecisionAwaited: () => {
      parked = true;
    },
  });
  await holdDrainOpen();
  const b = await d.seed({ sessionId: "B" });
  await fetch(`${base}/api/retire`, { method: "POST" });
  expect((await fetch(`${base}/api/reviews/${b}/decision`)).status).toBe(204);
  // A heartbeat rather than an early answer: the poll parked before its 204.
  expect(parked).toBe(true);
});

test("a decision made mid-drain reaches the long-poll parked on it", async () => {
  const sig = shutdownSignal();
  const park = decisionParked();
  await boot({
    heartbeatMs: 60_000,
    drainMs: 60_000,
    onShutdown: sig.onShutdown,
    onDecisionAwaited: park.onDecisionAwaited,
  });
  const a = await holdDrainOpen();
  const b = await d.seed({ sessionId: "B" });
  await fetch(`${base}/api/retire`, { method: "POST" });
  const poll = fetch(`${base}/api/reviews/${b}/decision`);
  await park.parked;
  expect((await d.resolve(b, { behavior: "allow" })).status).toBe(200);
  expect(((await (await poll).json()) as { behavior: string }).behavior).toBe("allow");
  await fetch(`${base}/api/reviews/${a}/decision`);
  await sig.shutdown;
});

test("a pending review's parked long-poll does not hold the drain", async () => {
  const sig = shutdownSignal();
  const park = decisionParked();
  // A heartbeat that outlasts the test: a drain waiting on the parked poll never releases.
  await boot({
    heartbeatMs: 60_000,
    drainMs: 60_000,
    onShutdown: sig.onShutdown,
    onDecisionAwaited: park.onDecisionAwaited,
  });
  const b = await d.seed({ sessionId: "B" });
  const poll = new AbortController();
  void fetch(`${base}/api/reviews/${b}/decision`, { signal: poll.signal }).catch(() => {});
  try {
    await park.parked;
    await fetch(`${base}/api/retire`, { method: "POST" });
    await sig.shutdown;
  } finally {
    poll.abort();
  }
});

test("a write already in flight lands before the drain releases the port", async () => {
  const sig = shutdownSignal();
  const { recs, log } = recordingLog();
  let entered!: () => void;
  const inRoute = new Promise<void>((r) => {
    entered = r;
  });
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await boot({
    log,
    onShutdown: sig.onShutdown,
    routePlan: async (input, routeStore, routeLog) => {
      entered();
      await gate;
      return routeIncomingPlan(input, routeStore, routeLog);
    },
  });
  const post = d.seed({ sessionId: "B" });
  await inRoute;
  await fetch(`${base}/api/retire`, { method: "POST" });
  await Bun.sleep(20);
  expect(sig.fired()).toBe(false);
  release();
  expect(await post).toBeTruthy();
  await sig.shutdown;
  expect(deadlineRecord(recs)).toBeUndefined();
});

test("an unread decision nobody reads cannot hold the drain past its deadline", async () => {
  const sig = shutdownSignal();
  const { recs, log } = recordingLog();
  await boot({ drainMs: 50, log, onShutdown: sig.onShutdown });
  await holdDrainOpen();
  await fetch(`${base}/api/retire`, { method: "POST" });
  await sig.shutdown;
  expect(deadlineRecord(recs)?.extra).toMatchObject({ unread: 1 });
});

test("idle auto-shutdown removes the lock file", async () => {
  const lockPath = join(dir, "daemon.lock");
  const sig = shutdownSignal();
  await boot({ lockPath, idleMs: 30, onShutdown: sig.onShutdown });
  expect(existsSync(lockPath)).toBe(true);
  await sig.shutdown;
  // stop() runs on idle shutdown and must clear the lock (one of the required
  // "every exit path" cases: idle, SIGTERM/SIGINT, uncaught).
  expect(existsSync(lockPath)).toBe(false);
});

test("POST then GET reviews exposes a pending ClientReview", async () => {
  await boot();
  const { id } = await newReview({ plan: "# My Plan\n\ndetails" });
  expect(id).toBeTruthy();

  const list = (await (await fetch(`${base}/api/reviews`)).json()) as Array<{
    id: string;
  }>;
  expect(list.map((r) => r.id)).toContain(id);

  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.currentPlan).toBe("# My Plan\n\ndetails\n");
  expect(one.version).toBe(1);
  expect(one.title).toBe("My Plan");
  expect(one.status).toBe("pending");
});

test("POST /api/reviews stores prettier-formatted plan text (EXC-574)", async () => {
  await boot();
  const raw =
    "# Wrap\n\nthis paragraph is one long unwrapped line that the daemon's ingest pass rewraps into the canonical stored representation before persisting the version";
  const { id } = await newReview({ plan: raw });
  const one = (await (await fetch(`${base}/api/reviews/${id}`)).json()) as {
    currentPlan: string;
  };
  expect(one.currentPlan).toBe(await formatPlanMarkdown(raw));
  expect(one.currentPlan).not.toBe(raw);
});

test("a revision posted after a deny stores prettier-formatted text (EXC-574)", async () => {
  await boot();
  const { id } = await newReview({ sessionId: "fmt-s", plan: "# v1\n\nfirst" });
  await resolve(id, { behavior: "deny", feedback: "rework" });
  const raw =
    "# v2\n\nthe revised plan body is one long unwrapped line that the ingest pass rewraps before appending it as the review's second stored version";
  const { id: appended } = await newReview({ sessionId: "fmt-s", plan: raw });
  expect(appended).toBe(id);
  const one = (await (await fetch(`${base}/api/reviews/${id}`)).json()) as {
    version: number;
    currentPlan: string;
  };
  expect(one.version).toBe(2);
  expect(one.currentPlan).toBe(await formatPlanMarkdown(raw));
  expect(one.currentPlan).not.toBe(raw);
});

// EXC-559: the hook foregrounds the browser only when no live UI client is
// already listening. The daemon tracks the last reviews-poll and reports
// hasLiveClient on the create response; the hook uses it to skip openBrowser so
// an open, backgrounded tab's away-gated notification isn't pre-empted.
async function postReviewRaw(body: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ plan: "# P", ...body }),
  });
  return (await res.json()) as { id: string; hasLiveClient?: boolean };
}

test("isClientLive: never-polled, fresh, and stale windows (EXC-559)", () => {
  expect(isClientLive(0, 1_000_000, 6000)).toBe(false); // never polled
  expect(isClientLive(1_000_000, 1_000_000, 6000)).toBe(true); // just polled
  expect(isClientLive(1_000_000, 1_005_999, 6000)).toBe(true); // 5999ms < window
  expect(isClientLive(1_000_000, 1_006_000, 6000)).toBe(false); // 6000ms not < window
});

// The predicates are pure, so the cases the integration tests below structurally
// cannot reach are exercised here directly (EXC-1203). `fetch` always sends a
// Host, so a missing one is only reachable through a constructed Request; and
// the Host gate now blocks GET too, which means dropping an entry from
// BUILT_IN_NAMES bricks the UI for that address rather than costing a mutation —
// so every accepted hostname is pinned positively, not just implied by `base`.
test("isForeignHost: authority-exact, userinfo-proof, Host required (EXC-1203)", () => {
  const req = (host?: string) =>
    new Request("http://x/", host ? { headers: { Host: host } } : undefined);
  for (const name of ["localhost", "127.0.0.1", VANITY_HOST]) {
    expect(isForeignHost(req(`${name}:42718`), 42718)).toBe(false);
  }
  expect(isForeignHost(req("localhost:42719"), 42718)).toBe(true); // right host, wrong port
  expect(isForeignHost(req("evil.com:42718"), 42718)).toBe(true);
  expect(isForeignHost(req("localhost:42718@evil.com"), 42718)).toBe(true); // userinfo dodge
  expect(isForeignHost(req("localhost:42718/api"), 42718)).toBe(true); // not an authority
  expect(isForeignHost(req(), 42718)).toBe(true); // no Host at all
});

test("isCrossOrigin: scheme and authority both pinned (EXC-1203)", () => {
  const req = (origin: string) => new Request("http://x/", { headers: { Origin: origin } });
  expect(isCrossOrigin(req(`http://${VANITY_HOST}:42718`), 42718)).toBe(false);
  expect(isCrossOrigin(req("http://localhost:3000"), 42718)).toBe(true); // a stranger's port
  expect(isCrossOrigin(req("https://localhost:42718"), 42718)).toBe(true); // http: only
  expect(isCrossOrigin(new Request("http://x/"), 42718)).toBe(false); // hook/CLI sends none
});

test("isForeignHost: a configured name matches in any case and on any port", () => {
  const req = (host: string) => new Request("http://x/", { headers: { Host: host } });
  const names = ownNames("127.0.0.1", ["caret.home.lan", "192.168.1.5", "[fe80::1]"]);
  for (const host of [
    "Caret.Home.LAN",
    "caret.home.lan:8443",
    "caret.home.lan:42718",
    "192.168.1.5",
    "[fe80::1]:9000",
  ]) {
    expect(isForeignHost(req(host), 42718, names)).toBe(false);
  }
  expect(isForeignHost(req("evil.com:42718"), 42718, names)).toBe(true);
});

test("isForeignHost: built-in names stay port-exact even when listed in hostnames", () => {
  const req = (host: string) => new Request("http://x/", { headers: { Host: host } });
  const names = ownNames("127.0.0.1", ["localhost", VANITY_HOST]);
  expect(isForeignHost(req("localhost:3000"), 42718, names)).toBe(true);
  expect(isForeignHost(req(`${VANITY_HOST}:3000`), 42718, names)).toBe(true);
  expect(isForeignHost(req("localhost:42718"), 42718, names)).toBe(false);
});

describe("ownAddress: a daemon on 42718 behind a tunnel on another port", () => {
  const bound = { port: 42718, names: ownNames("192.168.1.5", ["caret.home.lan"]) };
  const hostRefused = (host: string) => {
    const req = new Request("http://x/", { headers: { Host: host } });
    const own = ownAddress(req, bound);
    return isForeignHost(req, own.port, own.names);
  };
  const writeRefused = (host: string, origin: string) => {
    const req = new Request("http://x/", { headers: { Host: host, Origin: origin } });
    const own = ownAddress(req, bound);
    return isCrossOrigin(req, own.port, own.names);
  };

  test.each([
    "localhost:62212",
    "localhost", // a tunnel on port 80
    "localhost:42718",
    "127.0.0.1:42718",
    "caret.home.lan:8443",
  ])("Host %s is accepted", (host) => {
    expect(hostRefused(host)).toBe(false);
  });

  test.each([
    "127.0.0.1:62212",
    `${VANITY_HOST}:62212`,
    "192.168.1.5:62212",
    "localhost.evil.com:62212",
    "localhost:62212@evil.com",
    "localhost:62212/api",
  ])("Host %s is refused", (host) => {
    expect(hostRefused(host)).toBe(true);
  });

  test("the tunnel's own page may write", () => {
    expect(writeRefused("localhost:62212", "http://localhost:62212")).toBe(false);
  });

  test.each([
    "http://localhost:3000",
    "http://localhost:42718", // the reader's own caret
    "http://127.0.0.1:62212",
    `http://${VANITY_HOST}:62212`,
    "http://192.168.1.5:62212",
    "https://localhost:62212",
  ])("a page on %s may not write through the tunnel", (origin) => {
    expect(writeRefused("localhost:62212", origin)).toBe(true);
  });

  test("a page on another localhost port may not write to the bound port", () => {
    expect(writeRefused("localhost:42718", "http://localhost:62212")).toBe(true);
  });
});

test("isForeignHost: listed loopback names stay off the any-port tier", () => {
  const req = (host: string) => new Request("http://x/", { headers: { Host: host } });
  const names = ownNames("127.0.0.1", ["[::1]", "127.0.0.2"]);
  expect(isForeignHost(req("[::1]:3000"), 42718, names)).toBe(true);
  expect(isForeignHost(req("127.0.0.2:3000"), 42718, names)).toBe(true);
});

test("isForeignHost: the connect hostname is admitted on the bound port only", () => {
  const req = (host: string) => new Request("http://x/", { headers: { Host: host } });
  const names = ownNames("192.168.1.5", []);
  expect(isForeignHost(req("192.168.1.5:42718"), 42718, names)).toBe(false);
  expect(isForeignHost(req("192.168.1.5:3000"), 42718, names)).toBe(true);
});

test("isForwardedHttps: trusts X-Forwarded-Proto only on a loopback bind", () => {
  const req = (proto?: string) =>
    new Request("http://localhost/", proto ? { headers: { "X-Forwarded-Proto": proto } } : {});
  for (const bind of ["127.0.0.1", "localhost", "::1"]) {
    expect(isForwardedHttps(req("https"), bind)).toBe(true);
  }
  for (const bind of ["0.0.0.0", "::", "192.168.1.10"]) {
    expect(isForwardedHttps(req("https"), bind)).toBe(false);
  }
  expect(isForwardedHttps(req("http"), "127.0.0.1")).toBe(false);
  expect(isForwardedHttps(req(), "127.0.0.1")).toBe(false);
});

test("isCrossOrigin: a configured name's origin passes over http or https on any port", () => {
  const req = (origin: string) => new Request("http://x/", { headers: { Origin: origin } });
  const names = ownNames("127.0.0.1", ["caret.home.lan", "localhost"]);
  expect(isCrossOrigin(req("http://caret.home.lan:9999"), 42718, names)).toBe(false);
  expect(isCrossOrigin(req("https://caret.home.lan"), 42718, names)).toBe(false);
  expect(isCrossOrigin(req("https://localhost:42718"), 42718, names)).toBe(true);
  expect(isCrossOrigin(req("http://evil.com"), 42718, names)).toBe(true);
});

test("a request refused at the gates leaves the idle countdown untouched", async () => {
  let arms = 0;
  const timer = manualTimer();
  await boot({
    idleMs: 30,
    onShutdown: () => {},
    setIdleTimer: (fn, ms) => {
      arms += 1;
      return timer.setTimer(fn, ms);
    },
    clearIdleTimer: timer.clearTimer,
  });
  const before = arms;
  const res = await fetch(`${base}/api/health`, { headers: { Host: "evil.com" } });
  expect(res.status).toBe(403);
  const csrf = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: { Origin: "http://evil.com" },
  });
  expect(csrf.status).toBe(403);
  expect(arms).toBe(before);
});

test("a request refused by the token gate leaves the idle countdown untouched", async () => {
  let arms = 0;
  const timer = manualTimer();
  await boot({
    idleMs: 30,
    onShutdown: () => {},
    tokenFile: join(dir, "daemon.token"),
    setIdleTimer: (fn, ms) => {
      arms += 1;
      return timer.setTimer(fn, ms);
    },
    clearIdleTimer: timer.clearTimer,
  });
  const before = arms;
  const res = await fetch(`${base}/api/health`);
  expect(res.status).toBe(401);
  expect(arms).toBe(before);
});

test("the daemon binds the configured hostname", async () => {
  await boot({ hostname: "::1" });
  const res = await fetch(`http://[::1]:${d.port}/api/health`);
  expect(res.status).toBe(200);
  await expect(fetch(`http://127.0.0.1:${d.port}/api/health`)).rejects.toThrow();
});

test("POST /api/reviews reports hasLiveClient=false when no UI has polled (EXC-559)", async () => {
  await boot();
  const r = await postReviewRaw();
  expect(r.hasLiveClient).toBe(false);
});

test("POST /api/reviews reports hasLiveClient=true right after a reviews poll (EXC-559)", async () => {
  await boot();
  await fetch(`${base}/api/reviews`); // a live UI client polling the pending list
  const r = await postReviewRaw();
  expect(r.hasLiveClient).toBe(true);
});

test("GET /api/reviews?session= returns only that session's reviews", async () => {
  await boot();
  const mine = await postReviewRaw({ sessionId: "s-mine" });
  await postReviewRaw({ sessionId: "s-other" });
  const list = (await (await fetch(`${base}/api/reviews?session=s-mine`)).json()) as Array<{
    id: string;
  }>;
  expect(list.map((r) => r.id)).toEqual([mine.id]);
});

test("a session-scoped reviews read leaves hasLiveClient false", async () => {
  await boot();
  await fetch(`${base}/api/reviews?session=s-any`);
  const r = await postReviewRaw();
  expect(r.hasLiveClient).toBe(false);
});

// The menubar app's reads: its poll of /api/pending and its menu's /api/stats. Neither may
// read as an open review tab or restart an on-demand daemon's idle countdown, or the app
// would keep it up forever.
const MENUBAR_READS = ["/api/pending", "/api/stats"];
const servedStats = () => ({ approved: 3, rejected: 1, revisions: 4, comments: 7 });

test("GET /api/pending counts pending reviews; a deny drops one, its revision restores it (EXC-2392)", async () => {
  await boot();
  const fetchPending = async () => (await (await fetch(`${base}/api/pending`)).json()) as unknown;
  expect(await fetchPending()).toEqual({ pending: 0 });
  const { id } = await newReview({ sessionId: "menubar-a", plan: "# A v1" });
  await newReview({ sessionId: "menubar-b", plan: "# B" });
  expect(await fetchPending()).toEqual({ pending: 2 });
  await resolve(id, { behavior: "deny", feedback: "rework" });
  expect(await fetchPending()).toEqual({ pending: 1 });
  const { id: revised } = await newReview({ sessionId: "menubar-a", plan: "# A v2" });
  expect(revised).toBe(id);
  expect(await fetchPending()).toEqual({ pending: 2 });
});

test("GET /api/stats answers with the running version and the review tally", async () => {
  await boot({ reviewStats: servedStats });
  const res = await fetch(`${base}/api/stats`);
  expect(await res.json()).toEqual({
    version: VERSION,
    approved: 3,
    rejected: 1,
    revisions: 4,
    comments: 7,
  });
});

test("GET /api/stats is 404 when unwired", async () => {
  await boot();
  expect((await fetch(`${base}/api/stats`)).status).toBe(404);
});

const dracula = { light: "#8839ef", dark: "#bd93f9" };
const putAccent = (body: unknown) =>
  fetch(`${base}/api/accent`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const statsAccent = async () =>
  ((await (await fetch(`${base}/api/stats`)).json()) as { accent?: unknown }).accent;

test("GET /api/stats serves the accents the review page last reported", async () => {
  await boot({
    reviewStats: servedStats,
    accentStore: createAccentStore(join(dir, "accent.json")),
  });
  expect(await statsAccent()).toBeUndefined();
  expect((await putAccent(dracula)).status).toBe(204);
  expect(await statsAccent()).toEqual(dracula);
});

test("a reported accent survives a daemon restart", async () => {
  const file = join(dir, "accent.json");
  await boot({ accentStore: createAccentStore(file) });
  await putAccent(dracula);
  d.stop();
  await boot({ reviewStats: servedStats, accentStore: createAccentStore(file) });
  expect(await statsAccent()).toEqual(dracula);
});

test.each([{ light: "rebeccapurple", dark: "#bd93f9" }, { light: "#8839ef" }])(
  "PUT /api/accent refuses %j and keeps the last report",
  async (body) => {
    await boot({
      reviewStats: servedStats,
      accentStore: createAccentStore(join(dir, "accent.json")),
    });
    await putAccent({ light: "#c2490d", dark: "#ff8f3d" });
    expect((await putAccent(body)).status).toBe(400);
    expect(await statsAccent()).toEqual({ light: "#c2490d", dark: "#ff8f3d" });
  },
);

test("PUT /api/accent is 404 when unwired", async () => {
  await boot();
  expect((await putAccent(dracula)).status).toBe(404);
});

test.each(MENUBAR_READS)("reading %s does not read as an open review tab", async (path) => {
  await boot({ reviewStats: servedStats });
  const res = await fetch(`${base}${path}`);
  expect(res.status).toBe(200);
  const r = await postReviewRaw();
  expect(r.hasLiveClient).toBe(false);
});

test.each(MENUBAR_READS)("reading %s leaves the idle countdown running", async (path) => {
  let arms = 0;
  const sig = shutdownSignal();
  const timer = manualTimer();
  await boot({
    idleMs: 30,
    onShutdown: sig.onShutdown,
    setIdleTimer: (fn, ms) => {
      arms += 1;
      return timer.setTimer(fn, ms);
    },
    clearIdleTimer: timer.clearTimer,
    reviewStats: servedStats,
  });
  const before = arms;
  for (let i = 0; i < 3; i++) {
    expect((await fetch(`${base}${path}`)).status).toBe(200);
  }
  expect(arms).toBe(before);
  expect(timer.pending()).toBe(true);
  timer.fire();
  await sig.shutdown;
});

test.each(MENUBAR_READS)("%s sits behind the Host and token gates", async (path) => {
  await boot({ tokenFile: join(dir, "daemon.token"), reviewStats: servedStats });
  expect((await fetch(`${base}${path}`, { headers: { Host: "evil.com" } })).status).toBe(403);
  expect((await fetch(`${base}${path}`)).status).toBe(401);
});

// EXC-562: the EXC-559 liveness window keyed on the 2s reviews poll is defeated
// by browser background-tab timer throttling — a hidden tab's poll is slowed to
// ~1/min, so a backgrounded-but-open tab read as not-live and the hook opened a
// redundant tab anyway. Three changes harden it: the window must comfortably
// exceed the throttle floor; an explicit close beacon (POST /api/ui/gone)
// retracts presence so a *closed* tab stops counting at once (which is what lets
// the window be long); and idle shutdown is gated on presence so the daemon
// doesn't die between throttled polls and forget the tab on respawn.

test("the live-client window covers Chrome's ~1/min background-throttle floor (EXC-562)", () => {
  // Contract, not the exact value: the window must exceed a minute so a hidden
  // tab throttled to ~one poll/min still reads as live rather than gone.
  expect(LIVE_CLIENT_WINDOW_MS).toBeGreaterThanOrEqual(60_000);
});

test("POST /api/ui/gone retracts presence so the next create reports hasLiveClient=false (EXC-562)", async () => {
  await boot();
  await fetch(`${base}/api/reviews`); // a tab polled → would otherwise read live
  const gone = await fetch(`${base}/api/ui/gone`, { method: "POST" });
  expect(gone.status).toBe(204);
  // The tab announced it is closing, so the hook must foreground the next plan.
  const r = await postReviewRaw();
  expect(r.hasLiveClient).toBe(false);
});

test("a present UI tab keeps the daemon alive past idle; /api/ui/gone lets it shut down (EXC-562)", async () => {
  const { sig, timer } = await bootWithManualIdle();
  await fetch(`${base}/api/reviews`); // a live tab is present
  // A present tab must hold the daemon open even when idle fires while it's still
  // around (it can poll slower than idle) — otherwise the daemon dies and forgets
  // the tab on respawn. Firing the idle timer here must re-arm, not shut down.
  timer.fire();
  expect(sig.fired()).toBe(false);
  expect(timer.pending()).toBe(true); // re-armed, still watching
  // Once the tab announces it closed, presence is gone and the next idle fires.
  await fetch(`${base}/api/ui/gone`, { method: "POST" });
  timer.fire();
  await sig.shutdown;
});

test("resolve's 200 flushes BEFORE the long-poll resolves (one-tick defer)", async () => {
  const park = decisionParked();
  await boot({ onDecisionAwaited: park.onDecisionAwaited });
  const { id } = await newReview();

  const events: string[] = [];
  const longPoll = fetch(`${base}/api/reviews/${id}/decision`).then(async (r) => {
    const d = await r.json();
    events.push("longpoll");
    return d;
  });
  await park.parked;

  const resolve = fetch(`${base}/api/reviews/${id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ behavior: "allow" }),
  }).then(() => events.push("resolve"));

  const [, decision] = await Promise.all([resolve, longPoll]);
  expect(events).toEqual(["resolve", "longpoll"]);
  expect(decision).toMatchObject({ behavior: "allow" });
});

test("GET /decision returns 204 when no decision arrives within the heartbeat window", async () => {
  await boot({ heartbeatMs: 30 });
  const { id } = await newReview();
  const res = await fetch(`${base}/api/reviews/${id}/decision`);
  expect(res.status).toBe(204);
});

test("GET /decision serves a persisted deny decision on reconnect", async () => {
  await boot({ heartbeatMs: 30 });
  const { id } = await newReview();
  await resolve(id, { behavior: "deny", feedback: "rephrase" });
  // A hook that dropped its long-poll reconnects and re-requests the decision.
  const res = await fetch(`${base}/api/reviews/${id}/decision`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ behavior: "deny", feedback: "rephrase" });
});

test("GET /decision serves a persisted allow decision after approve removed it from memory", async () => {
  await boot({ heartbeatMs: 30 });
  const { id } = await newReview();
  await resolve(id, { behavior: "allow" });
  expect(store.get(id)).toBeUndefined(); // approve drops it from memory
  const res = await fetch(`${base}/api/reviews/${id}/decision`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ behavior: "allow" });
});

// EXC-590: a revision resubmit must NOT receive the prior decision. After a
// request-changes deny, handleResolve's one-tick-deferred resolveDecision settles
// a registry entry; with no hook long-polling it settles a fresh entry nobody is
// awaiting — an orphan. When the agent resubmits, routeIncomingPlan appends a
// version onto the same id, re-pends the review, and clears the STORE decision —
// but the in-memory registry orphan must be cleared too, or the revision's
// long-poll reads it and re-serves the stale deny before any human decides.
test("a revision append clears the orphaned registry decision so /decision heartbeats instead of serving the stale deny (EXC-590)", async () => {
  await boot({ heartbeatMs: 30 });
  const { id } = await newReview({ sessionId: "stale-decision-s", plan: "# v1\n\nfirst" });
  await resolve(id, { behavior: "deny", feedback: "needs a rollout plan" });
  // Let the deferred resolveDecision fire and form the orphan registry entry.
  await Bun.sleep(20);
  // Same session + the review is now rejected → this APPENDS v2 onto the same id.
  const { id: appended } = await newReview({
    sessionId: "stale-decision-s",
    plan: "# v2\n\nrevised",
  });
  expect(appended).toBe(id);
  const review = (await (await fetch(`${base}/api/reviews/${id}`)).json()) as {
    version: number;
    status: string;
  };
  expect(review.version).toBe(2);
  expect(review.status).toBe("pending");
  // The re-pended revision has no decision yet, so the long-poll must block to the
  // heartbeat (204) — never 200 carrying the prior deny from a stale registry entry.
  const res = await fetch(`${base}/api/reviews/${id}/decision`);
  expect(res.status).toBe(204);
});

test("approve removes the review from the active set; deny keeps it as rejected", async () => {
  await boot();

  const { id: a } = await newReview();
  await resolve(a, { behavior: "allow" });
  expect(store.get(a)).toBeUndefined();

  const { id: d } = await newReview();
  await resolve(d, { behavior: "deny", feedback: "fix it" });
  expect(store.get(d)?.status).toBe("rejected");
});

const ANNS = [
  {
    id: "an1",
    blockId: "b0",
    startOffset: 0,
    endOffset: 4,
    quote: "Titl",
    comment: "hm",
  },
];

async function putDraft(id: string, body: Record<string, unknown>) {
  return d.draft(id, body);
}

test("PUT draft updates the current version's annotations", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { annotations: ANNS });
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  // ANNS carries no prefix/suffix — the old on-disk shape round-trips unchanged.
  expect(one.annotations).toEqual(ANNS);
});

test("PUT draft round-trips the optional prefix/suffix anchor context", async () => {
  await boot();
  const { id } = await newReview();
  const withContext = [{ ...ANNS[0], id: "an2", prefix: "before ", suffix: " after" }];
  await putDraft(id, { annotations: withContext });
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual(withContext);
});

test("PUT draft persists and restores the general comment draft", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { generalCommentDraft: "rethink the rollout" });
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.generalCommentDraft).toBe("rethink the rollout");
});

const SCRATCHES = [
  { startLine: 3, endLine: 5, text: "tighten this range" },
  { startLine: 12, endLine: 12, text: "stray todo here?" },
];

test("PUT draft persists and restores composer scratches (round-trips through GET)", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { composerScratches: SCRATCHES });
  // The seam's full public round-trip: PUT /draft -> store -> GET /reviews/:id.
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.composerScratches).toEqual(SCRATCHES);
});

test("GET defaults composerScratches to [] when a record predates the field", async () => {
  await boot();
  const { id } = await newReview();
  // A review that never received a scratch write still serves the total wire shape.
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.composerScratches).toEqual([]);
});

test("PUT draft degrades a malformed composerScratches entry (no clobber, no 400)", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { composerScratches: SCRATCHES });
  // A bad entry (text missing) trips the schema; like every other draft field it
  // degrades to absent rather than rejecting, so the prior scratches survive.
  const res = await putDraft(id, { composerScratches: [{ startLine: 1, endLine: 1 }] });
  expect(res.status).toBe(200);
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.composerScratches).toEqual(SCRATCHES);
});

test("PUT draft drops composerScratches composed against a stale version", async () => {
  await boot();
  const { id } = await newReview(); // pending at v1
  // A scratch save whose debounce fired after a new version arrived carries the
  // version it was composed against; when that version is no longer current, its
  // stale line anchors must not land on the current version's text.
  await putDraft(id, { composerScratches: SCRATCHES, version: 99 });
  let one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.composerScratches).toEqual([]);
  // A matching version (or an omitted version, as the existing tests cover) writes.
  await putDraft(id, { composerScratches: SCRATCHES, version: 1 });
  one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.composerScratches).toEqual(SCRATCHES);
});

test("PUT draft naming a superseded version drops its annotations but keeps the general draft", async () => {
  await boot();
  const { id } = await newReview();
  expect((await newReview({ plan: "# v2\n\nrevised" })).id).toBe(id);
  await putDraft(id, { annotations: ANNS, generalCommentDraft: "x", version: 1 });
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual([]);
  expect(one.generalCommentDraft).toBe("x");
});

test("PUT draft does not clobber the other field (either direction)", async () => {
  await boot();
  const { id } = await newReview();
  // annotations-only write, then draft-only write: the draft must not wipe annotations.
  await putDraft(id, { annotations: ANNS });
  await putDraft(id, { generalCommentDraft: "keep both" });
  let one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual(ANNS);
  expect(one.generalCommentDraft).toBe("keep both");

  // The reverse: an annotations-only write must not wipe the existing draft.
  await putDraft(id, { annotations: [] });
  one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual([]);
  expect(one.generalCommentDraft).toBe("keep both");
});

test("PUT draft treats an explicit null field as absent (not a clobber)", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { annotations: ANNS, generalCommentDraft: "keep me" });
  // A malformed null payload must not null out a typed field — annotations
  // would otherwise reach the client as null and crash its `.map`.
  await putDraft(id, { annotations: null, generalCommentDraft: null });
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual(ANNS);
  expect(one.generalCommentDraft).toBe("keep me");
});

const LINE_ANNS = [{ id: "ln1", startLine: 3, endLine: 5, comment: "tighten this range" }];

test("PUT draft persists a line-anchored annotation", async () => {
  await boot();
  const { id } = await newReview();
  const res = await putDraft(id, { annotations: LINE_ANNS });
  expect(res.status).toBe(200);
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual(LINE_ANNS);
});

test("PUT draft round-trips a line annotation's optional ReviewStatus state", async () => {
  await boot();
  const { id } = await newReview();
  // The per-comment state rides the line-anchored shape; the schema preserves it
  // (rather than stripping it as an unknown key) so a stated comment persists.
  const stated = [{ id: "s1", startLine: 2, endLine: 2, comment: "ok now", state: "approved" }];
  await putDraft(id, { annotations: stated });
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual(stated);
});

test("PUT draft persists a mixed legacy + line array, preserving both shapes", async () => {
  await boot();
  const { id } = await newReview();
  const mixed = [...ANNS, ...LINE_ANNS];
  await putDraft(id, { annotations: mixed });
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual(mixed);
});

test("PUT draft rejects a line anchor with startLine < 1 (400, nothing persisted)", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { annotations: ANNS });
  const res = await putDraft(id, {
    annotations: [{ id: "bad", startLine: 0, endLine: 2, comment: "x" }],
  });
  expect(res.status).toBe(400);
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual(ANNS);
});

test("PUT draft rejects a line anchor with endLine < startLine (400, nothing persisted)", async () => {
  await boot();
  const { id } = await newReview();
  const res = await putDraft(id, {
    annotations: [{ id: "bad", startLine: 5, endLine: 3, comment: "x" }],
  });
  expect(res.status).toBe(400);
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual([]);
});

test("PUT draft keeps the degrade tolerance for non-line-shaped junk", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { annotations: ANNS });
  // A junk body that claims neither shape degrades to a no-op, exactly as a
  // malformed legacy body always has — never a 400, never a clobber.
  const res = await putDraft(id, { annotations: [{ nonsense: true }] });
  expect(res.status).toBe(200);
  const one = await (await fetch(`${base}/api/reviews/${id}`)).json();
  expect(one.annotations).toEqual(ANNS);
});

test("resolve clears the draft on the deny/rejected path", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { generalCommentDraft: "unsent feedback" });
  await resolve(id, { behavior: "deny", feedback: "fix it" });
  // Deny keeps the review on disk as rejected — it must not retain a stale draft,
  // and the plan text survives for the revision.
  expect(store.get(id)?.status).toBe("rejected");
  expect(store.get(id)?.generalCommentDraft).toBe("");
  expect(store.get(id)?.versions.at(-1)?.plan).toBe("# Title\n\nbody\n");
});

test("resolve clears composer scratches on the deny/rejected path", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { composerScratches: SCRATCHES });
  await resolve(id, { behavior: "deny", feedback: "fix it" });
  // Same terminal invariant as the general-comment draft: a resolved record keeps
  // no unsent scratches on its current version.
  expect(store.get(id)?.versions.at(-1)?.composerScratches).toEqual([]);
});

test("resolve clears the draft on the approve path", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { generalCommentDraft: "unsent feedback" });
  await resolve(id, { behavior: "allow" });
  // Approve removes the review from memory; store.remove flushes the cleared
  // draft to disk first, so the persisted record carries an empty draft.
  expect(store.get(id)).toBeUndefined();
  expect((await store.persisted(id))?.generalCommentDraft).toBe("");
});

test("deny keeps the general comment on the version it was written against", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { generalCommentDraft: "rethink the rollout" });
  // Request changes composes the general comment into the feedback it sends —
  // its first section, verbatim — so the submitted text carries it.
  await resolve(id, {
    behavior: "deny",
    feedback: "rethink the rollout\n\nInline comments:\n\n1. Line 3:\n   fix it",
  });
  // The feedback outlives the draft: it stays readable against the version it
  // reviewed, while the review-scoped draft still clears.
  expect(store.get(id)?.versions.at(-1)?.generalComment).toBe("rethink the rollout");
  expect(store.get(id)?.generalCommentDraft).toBe("");
});

test("a deny that did not carry the general comment records nothing", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { generalCommentDraft: "rethink the rollout" });
  // The Reject path sends a canned message rather than the composed feedback,
  // and the reviewer confirmed past a guard saying the draft would not be sent —
  // so there is nothing submitted to keep against the version.
  await resolve(id, { behavior: "deny", feedback: "Plan rejected. Wait for the user." });
  expect(store.get(id)?.versions.at(-1)?.generalComment).toBeUndefined();
  expect(store.get(id)?.generalCommentDraft).toBe("");
});

test("deny with a blank general comment draft records nothing", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { generalCommentDraft: "   " });
  await resolve(id, { behavior: "deny", feedback: "fix it" });
  expect(store.get(id)?.versions.at(-1)?.generalComment).toBeUndefined();
});

test("approve records no general comment on the version", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { generalCommentDraft: "unsent feedback" });
  await resolve(id, { behavior: "allow" });
  // Approve is terminal — the review leaves memory, so a retained comment could
  // never be listed.
  expect((await store.persisted(id))?.versions.at(-1)?.generalComment).toBeUndefined();
});

test("an approval whose notes carried the general comment keeps it on the version", async () => {
  await boot();
  const { id } = await newReview();
  await putDraft(id, { generalCommentDraft: "watch the migration" });
  await resolve(id, { behavior: "allow", feedback: "Reviewer notes:\n\nwatch the migration" });
  expect((await store.persisted(id))?.versions.at(-1)?.generalComment).toBe("watch the migration");
});

test("resolving stamps the version with the reviewer's verdict", async () => {
  await boot();
  const verdictAfter = async (body: Record<string, unknown>) => {
    const { id } = await newReview();
    await resolve(id, body);
    return (await store.persisted(id))?.versions.at(-1)?.verdict;
  };
  expect(await verdictAfter({ behavior: "allow" })).toBe("approve");
  expect(await verdictAfter({ behavior: "deny", feedback: "split step 2" })).toBe(
    "request-changes",
  );
  expect(await verdictAfter({ behavior: "deny", feedback: PLAN_REJECTED_MESSAGE })).toBe("reject");
});

test("cross-origin mutating requests are blocked (CSRF guard)", async () => {
  await boot();
  const foreign = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://evil.com" },
    body: JSON.stringify({ sessionId: "S", plan: "# x" }),
  });
  expect(foreign.status).toBe(403);
  // Same-origin (loopback) origin is allowed.
  const local = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: `http://localhost:${srv.port}`,
    },
    body: JSON.stringify({ sessionId: "S", plan: "# x" }),
  });
  expect(local.ok).toBe(true);
});

test("caret.localhost vanity origin is allowed; other *.localhost hosts are not (EXC-426)", async () => {
  await boot();
  const vanity = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: `http://caret.localhost:${srv.port}`,
    },
    body: JSON.stringify({ sessionId: "S", plan: "# x" }),
  });
  expect(vanity.ok).toBe(true);
  // Only the exact vanity host is allowlisted — a sibling *.localhost is not.
  const sibling = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: `http://other.localhost:${srv.port}`,
    },
    body: JSON.stringify({ sessionId: "S2", plan: "# x" }),
  });
  expect(sibling.status).toBe(403);
});

test("a cross-origin non-safe method is blocked even off the POST/PUT list (CSRF guard)", async () => {
  // The guard gates every non-safe verb, not a fixed POST/PUT allowlist, so a
  // mutating method the route table doesn't serve is still 403 at the wrapper —
  // never reaching dispatch's uniform 404. This pins that a future mutating verb
  // (DELETE/PATCH) is CSRF-protected by default.
  await boot();
  const { id } = await newReview();
  for (const method of ["DELETE", "PATCH"]) {
    const res = await fetch(`${base}/api/reviews/${id}`, {
      method,
      headers: { Origin: "http://evil.com" },
    });
    // 403 from the guard, NOT the 404 the same-origin method-mismatch matrix gets.
    expect(res.status).toBe(403);
  }
});

test("a foreign Host is rejected on every method (DNS rebinding, EXC-1203)", async () => {
  // A page on evil.com whose DNS re-resolves to 127.0.0.1 becomes same-origin
  // with the daemon, so its Origin and Sec-Fetch-Site clear the CSRF guard
  // structurally. The only header still naming the attacker is Host, and the
  // GET half is the load-bearing case: it is what a rebound page issues to read
  // plan bodies, and a non-safe-method-only gate would let it through.
  await boot();
  const read = await fetch(`${base}/api/reviews`, { headers: { Host: "evil.com" } });
  expect(read.status).toBe(403);
  const write = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "evil.com" },
    body: JSON.stringify({ sessionId: "S", plan: "# x" }),
  });
  expect(write.status).toBe(403);
});

test("a Host on an allowed hostname but the wrong port is rejected (EXC-1203)", async () => {
  // The check is authority-exact — an own hostname AND this daemon's bound port
  // — not a hostname allowlist wearing a new name. Only `localhost` may carry
  // another port, a tunnel's.
  await boot();
  const res = await fetch(`${base}/api/reviews`, { headers: { Host: "127.0.0.1:1" } });
  expect(res.status).toBe(403);
});

test("an unrelated localhost port is not same-origin (EXC-1203)", async () => {
  // Any other http://localhost:<port> — a Vite dev server, a locally-hosted
  // app, a dev server a malicious npm package started — is a different origin.
  // It cannot read the reply, but a write's side effect lands regardless.
  await boot();
  const res = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: JSON.stringify({ sessionId: "S", plan: "# x" }),
  });
  expect(res.status).toBe(403);
});

test("behind a tunnel on another port, only the tunnel's own localhost origin can write", async () => {
  await boot();
  const writeFrom = (origin: string) =>
    fetch(`${base}/api/reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "localhost:8080", Origin: origin },
      body: JSON.stringify({ sessionId: "S", plan: "# x" }),
    });
  expect((await writeFrom("http://localhost:8080")).ok).toBe(true);
  expect((await writeFrom("http://127.0.0.1:8080")).status).toBe(403);
});

// ---- read-confidentiality posture (EXC-540) ----
//
// The daemon's read-confidentiality (a foreign page must not read plan bodies)
// rests on the loopback bind plus the browser same-origin policy — NOT on the
// CSRF guard, which gates only non-safe methods. These tests pin the two halves
// of that posture so a future "fix" can't silently erode it: the daemon emits no
// Access-Control-* header on any route (so SOP keeps blocking cross-origin
// reads), and a cross-origin GET is deliberately allowed *through* the guard
// (the read-confidentiality tax — the asymmetry on the allow side, not just the
// block side).
describe("read-confidentiality posture", () => {
  const CORS_HEADERS = [
    "access-control-allow-origin",
    "access-control-allow-methods",
    "access-control-allow-headers",
  ];

  // Assert a response carries no CORS-grant header at all. Checks the three named
  // grant headers explicitly, then sweeps every header for an "access-control-"
  // prefix so a future credentials/expose/max-age header trips the same wire too.
  function expectNoCorsHeaders(res: Response, where: string) {
    for (const h of CORS_HEADERS) {
      expect(res.headers.get(h), `${where} must not emit ${h}`).toBeNull();
    }
    for (const [name] of res.headers) {
      expect(
        name.toLowerCase().startsWith("access-control-"),
        `${where} must emit no Access-Control-* header (saw ${name})`,
      ).toBe(false);
    }
  }

  test("no route family emits an Access-Control-* header", async () => {
    // A representative request to every route family. A future permissive-CORS
    // 'fix' on any handler would fail loudly here rather than silently breaking
    // read confidentiality.
    // Short heartbeat so the /decision long-poll returns its 204 promptly.
    await boot({
      heartbeatMs: 30,
      listSkills: async () => [{ name: "git", origin: "user" }],
      readSkillDescription: async () => "a description",
      diagnostics: fakeDiagnostics,
      updateReport: () => ({
        install: "binary" as const,
        version: "0.13.0",
        commit: "abc1234",
        checkEnabled: true,
        status: { kind: "current" as const },
      }),
      updateChanges: async () => ({ kind: "commits" as const, commits: [], more: 0 }),
      reviewStats: servedStats,
      accentStore: createAccentStore(join(dir, "accent.json")),
      assets: fakeAssets({
        "/index.html": '<!doctype html><html><body><div id="app"></div></body></html>',
        "/assets/index-AB12.js": "export const x = 1;\n",
      }),
    });
    const { id } = await newReview();
    const cases: Array<[string, () => Promise<Response>]> = [
      ["GET /api/health", () => fetch(`${base}/api/health`)],
      ["GET /api/pending", () => fetch(`${base}/api/pending`)],
      ["GET /api/stats", () => fetch(`${base}/api/stats`)],
      [
        "PUT /api/accent",
        () =>
          fetch(`${base}/api/accent`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ light: "#c2490d", dark: "#ff8f3d" }),
          }),
      ],
      ["GET /api/reviews", () => fetch(`${base}/api/reviews`)],
      ["GET /api/reviews/:id", () => fetch(`${base}/api/reviews/${id}`)],
      ["GET /api/reviews/:id/decision", () => fetch(`${base}/api/reviews/${id}/decision`)],
      ["GET /api/reviews/:id/file", () => fetch(`${base}/api/reviews/${id}/file?path=x.ts`)],
      [
        "POST /api/reviews/:id/file-refs",
        () =>
          fetch(`${base}/api/reviews/${id}/file-refs`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paths: [] }),
          }),
      ],
      ["GET /api/reviews/:id/skills", () => fetch(`${base}/api/reviews/${id}/skills`)],
      [
        "GET /api/reviews/:id/skill-description",
        () => fetch(`${base}/api/reviews/${id}/skill-description?name=git&origin=user`),
      ],
      [
        "POST /api/config",
        () =>
          fetch(`${base}/api/config`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ updates: { check: true } }),
          }),
      ],
      ["GET /api/diagnostics", () => fetch(`${base}/api/diagnostics`)],
      ["GET /api/themes", () => fetch(`${base}/api/themes`)],
      [
        "POST /api/themes",
        () =>
          fetch(`${base}/api/themes`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: themeFileText("nightly"),
          }),
      ],
      ["GET /api/update", () => fetch(`${base}/api/update`)],
      ["GET /api/update/changes", () => fetch(`${base}/api/update/changes`)],
      ["GET /api/update/notes", () => fetch(`${base}/api/update/notes?since=1.0.0`)],
      ["GET / (index)", () => fetch(`${base}/`)],
      ["GET /assets/* (asset)", () => fetch(`${base}/assets/index-AB12.js`)],
      [
        "PUT /api/reviews/:id/draft",
        () =>
          fetch(`${base}/api/reviews/${id}/draft`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ generalCommentDraft: "x" }),
          }),
      ],
      [
        "POST /api/logs",
        () =>
          fetch(`${base}/api/logs`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ events: [{ level: "info", step: "ui", msg: "x" }] }),
          }),
      ],
      ["a 404 fallthrough", () => fetch(`${base}/api/nope`)],
    ];
    // /resolve and /expire are terminal (they consume the pending review), so
    // give each its own seeded id and run them last.
    for (const [label, send] of cases) {
      const res = await send();
      expectNoCorsHeaders(res, label);
    }
    const { id: rid } = await newReview();
    expectNoCorsHeaders(
      await d.resolve(rid, { behavior: "allow" }),
      "POST /api/reviews/:id/resolve",
    );
    const { id: eid } = await newReview();
    expectNoCorsHeaders(
      await fetch(`${base}/api/reviews/${eid}/expire`, { method: "POST" }),
      "POST /api/reviews/:id/expire",
    );
    // /api/retire is terminal for the *daemon*, not just a review: handleRetire
    // steps down through drain(), so every later request races that shutdown. It
    // must therefore be the last request this test makes.
    expectNoCorsHeaders(await fetch(`${base}/api/retire`, { method: "POST" }), "POST /api/retire");
  });

  test("a cross-origin GET is allowed through (the read-confidentiality tax)", async () => {
    // The CSRF guard does NOT block safe methods, so a foreign page's GET reaches
    // the handler and returns 200 — read protection is the browser's same-origin
    // policy (no CORS header above), not this guard. This documents the asymmetry
    // on the allow side: cross-origin writes 403, cross-origin reads pass.
    await boot();
    const { id } = await newReview();
    const res = await fetch(`${base}/api/reviews/${id}`, {
      headers: { Origin: "http://evil.com" },
    });
    expect(res.status).toBe(200);
    expectNoCorsHeaders(res, "cross-origin GET /api/reviews/:id");
  });
});

// ---- UI serving (index document + hashed sibling assets) ----
//
// The daemon serves the injected UiAssets by exact URL-path match: the index
// document with no-cache (so a redeploy never references stale hashed names),
// hashed siblings with Bun.file's MIME and a long immutable cache. With no
// assets injected (the bare daemon) it serves only the built-in placeholder at /
// and 404s every other UI path.
describe("UI serving", () => {
  // A representative built UI: an index that references its hashed siblings, a JS
  // chunk, and a CSS chunk under /assets/.
  const INDEX = '<!doctype html><html><body><div id="app"></div></body></html>';
  const JS = "export const x = 1;\n";
  const CSS = ":root{--paper:#fff}\n";
  // Stands in for buildHash(assets) so these tests pin the wire behaviour the
  // digest drives rather than the digest itself.
  const DIGEST = "deadbeef1234";
  const ETAG = `"${DIGEST}"`;
  function bootUi() {
    return boot({
      assetDigest: DIGEST,
      assets: fakeAssets({
        "/index.html": INDEX,
        "/assets/index-AB12.js": JS,
        "/assets/index-CD34.css": CSS,
      }),
    });
  }

  /** GET `path`, assert the 200/text-html/no-cache envelope every index
   * response shares, and return the body for the caller's own content check. */
  async function expectNoCacheHtml(path: string): Promise<string> {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    return res.text();
  }

  test("GET / serves the placeholder with no-cache when no UI is built", async () => {
    await boot();
    expect(await expectNoCacheHtml("/")).toContain('<div id="app">');
  });

  test("GET / serves the built index document with no-cache", async () => {
    await bootUi();
    expect(await expectNoCacheHtml("/")).toBe(INDEX);
  });

  test("GET /index.html serves the same index document as GET /", async () => {
    await bootUi();
    expect(await expectNoCacheHtml("/index.html")).toBe(INDEX);
  });

  test("GET a hashed JS asset returns 200 with the JS MIME and an immutable cache", async () => {
    await bootUi();
    const res = await fetch(`${base}/assets/index-AB12.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await res.text()).toBe(JS);
  });

  test("GET a hashed CSS asset returns 200 with the CSS MIME and an immutable cache", async () => {
    await bootUi();
    const res = await fetch(`${base}/assets/index-CD34.css`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await res.text()).toBe(CSS);
  });

  test("a non-/assets root asset (not content-hashed) is served with no-cache", async () => {
    // A public/-copied file (e.g. favicon.ico) lands as a root manifest key, not
    // under /assets/, and is NOT content-addressed. Only /assets/* names earn the
    // immutable year-long cache; this one must stay re-fetchable across redeploys.
    await boot({
      assets: fakeAssets({
        "/index.html": INDEX,
        "/favicon.ico": "icon-bytes",
      }),
    });
    const res = await fetch(`${base}/favicon.ico`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  test("GET an asset path that isn't a manifest key is a clean 404", async () => {
    await bootUi();
    const res = await fetch(`${base}/assets/missing-ZZ99.js`);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("not found");
  });

  test("a bare daemon 404s asset paths (only the placeholder index is served)", async () => {
    await boot();
    const res = await fetch(`${base}/assets/index-AB12.js`);
    expect(res.status).toBe(404);
  });

  // Traversal-shaped requests over HTTP are a uniform 404. By the time a path
  // reaches handleAsset, new URL().pathname has already collapsed every ".." and
  // "%2e%2e" segment, so the allowlist only ever sees a normalized path (e.g.
  // "/src/cli.ts") — just another unknown key. This pins the runtime's
  // normalization + the dispatcher's fall-through, not caret's allowlist guard
  // itself; the falsifiable exact-match-vs-filesystem-join assertion lives at the
  // resolver layer (test/core/ui/assets.test.ts), where no URL normalization
  // runs first.
  test("traversal-shaped requests are a clean 404", async () => {
    await bootUi();
    for (const path of [
      "/../src/cli.ts",
      "/assets/../../src/cli.ts",
      "/assets/%2e%2e/%2e%2e/src/cli.ts",
      "/etc/passwd",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(404);
    }
  });

  // ---- conditional GET (ETag / If-None-Match) ----
  //
  // Every asset response carries the UI asset-set digest as a strong validator,
  // and a matching If-None-Match is answered with a bodiless 304.

  test("GET / carries the asset digest as an ETag", async () => {
    await bootUi();
    const res = await fetch(`${base}/`);
    expect(res.headers.get("etag")).toBe(ETAG);
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  test("GET /index.html carries the same ETag as GET /", async () => {
    await bootUi();
    const res = await fetch(`${base}/index.html`);
    expect(res.headers.get("etag")).toBe(ETAG);
  });

  test("a hashed asset carries the same ETag alongside its immutable cache", async () => {
    await bootUi();
    const res = await fetch(`${base}/assets/index-AB12.js`);
    expect(res.headers.get("etag")).toBe(ETAG);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  test("a matching If-None-Match makes the index a bodiless 304", async () => {
    await bootUi();
    const res = await fetch(`${base}/index.html`, { headers: { "If-None-Match": ETAG } });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe("");
    expect(res.headers.get("etag")).toBe(ETAG);
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  test("a matching If-None-Match makes a hashed asset a bodiless 304", async () => {
    await bootUi();
    const res = await fetch(`${base}/assets/index-AB12.js`, {
      headers: { "If-None-Match": ETAG },
    });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe("");
    expect(res.headers.get("etag")).toBe(ETAG);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  test("a stale If-None-Match returns the full 200", async () => {
    await bootUi();
    const res = await fetch(`${base}/index.html`, {
      headers: { "If-None-Match": '"stale0000000"' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX);
  });

  test("If-None-Match matches inside a candidate list and through a W/ prefix", async () => {
    await bootUi();
    for (const header of [`"other1234567", ${ETAG}`, `W/${ETAG}`]) {
      const res = await fetch(`${base}/index.html`, { headers: { "If-None-Match": header } });
      expect(res.status).toBe(304);
    }
  });

  test("a daemon with no asset digest emits no ETag and ignores If-None-Match", async () => {
    await boot({ assets: fakeAssets({ "/index.html": INDEX }) });
    const plain = await fetch(`${base}/index.html`);
    expect(plain.headers.get("etag")).toBeNull();
    const conditional = await fetch(`${base}/index.html`, { headers: { "If-None-Match": ETAG } });
    expect(conditional.status).toBe(200);
    expect(await conditional.text()).toBe(INDEX);
  });

  test("the placeholder is served unvalidated even when a digest is wired", async () => {
    await boot({ assetDigest: DIGEST });
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBeNull();
  });

  test("an asset set carrying no index leaves the placeholder unvalidated", async () => {
    // assetsFromDist builds a handle from any non-empty tree, so a set without an
    // /index.html still wires a digest — which describes the set, not the placeholder.
    await boot({ assetDigest: DIGEST, assets: fakeAssets({ "/assets/index-AB12.js": JS }) });
    expect((await fetch(`${base}/`)).headers.get("etag")).toBeNull();
    expect((await fetch(`${base}/assets/index-AB12.js`)).headers.get("etag")).toBe(ETAG);
  });

  // ---- HEAD (the other half of the cache vocabulary) ----
  //
  // isSafeMethod already admits HEAD through both guards and Bun strips the body
  // from a response returned to one, so only dispatch has to match it — the
  // handlers need no HEAD-specific path. `curl -I` is how anyone reads an ETag
  // off a live daemon, and it 404'd before.

  test("HEAD / returns the index headers with no body", async () => {
    await bootUi();
    const res = await fetch(`${base}/`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("etag")).toBe(ETAG);
    expect(await res.text()).toBe("");
  });

  test("HEAD on a hashed asset returns its headers with no body", async () => {
    await bootUi();
    const res = await fetch(`${base}/assets/index-AB12.js`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("etag")).toBe(ETAG);
    expect(await res.text()).toBe("");
  });

  test("a matching If-None-Match makes a HEAD a 304 too", async () => {
    await bootUi();
    const res = await fetch(`${base}/index.html`, {
      method: "HEAD",
      headers: { "If-None-Match": ETAG },
    });
    expect(res.status).toBe(304);
  });

  test("HEAD on an unknown asset path is still a clean 404", async () => {
    await bootUi();
    expect((await fetch(`${base}/assets/missing-ZZ99.js`, { method: "HEAD" })).status).toBe(404);
  });

  // Bun answers a Range over a BunFile body itself. Pinned so a future rewrite
  // of these handlers cannot drop it silently.
  test("a hashed asset answers a Range request with a 206", async () => {
    await bootUi();
    const res = await fetch(`${base}/assets/index-AB12.js`, { headers: { Range: "bytes=0-3" } });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe(JS.slice(0, 4));
  });
});

// ---- routing fallthrough (the dispatcher's default response) ----
//
// The route table in src/daemon/server.ts branches on method+path and falls through to
// notFound() for everything else: there is no 405. Pinning these edges makes the
// contract a future client or second adapter exercises explicit rather than
// incidental — every unmatched request is a uniform 404 "not found".
describe("routing fallthrough", () => {
  test("an unknown path is a clean 404", async () => {
    await boot();
    for (const path of ["/api/nope", "/random", "/api/reviews/"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("not found");
    }
  });

  test("a wrong method on a known path falls through to 404 (no 405)", async () => {
    await boot({
      updateChanges: async () => ({ kind: "commits", commits: [], more: 0 }),
      releaseNotes: async () => [],
    });
    const { id } = await newReview();
    // Each pair is a real route under a method it does not serve, sent SAME-ORIGIN
    // (no Origin header) so the CSRF guard passes and the request reaches the
    // dispatcher. The dispatcher has no method-not-allowed branch, so all of these
    // are 404. (A cross-origin non-safe method 403s at the guard before dispatch —
    // see the CSRF-guard test in the read-confidentiality block above.)
    const cases: Array<[string, string]> = [
      ["DELETE", "/api/reviews"],
      ["GET", "/api/retire"],
      ["POST", "/api/health"],
      ["POST", "/api/diagnostics"], // /api/diagnostics is GET-only
      ["POST", "/api/update"], // /api/update is GET-only
      ["POST", "/api/update/changes"],
      ["POST", "/api/update/notes"],
      ["PUT", "/api/themes"],
      ["DELETE", "/api/config"],
      ["PUT", `/api/reviews/${id}/resolve`], // /resolve is POST-only
      ["GET", `/api/reviews/${id}/resolve`],
      ["DELETE", `/api/reviews/${id}/decision`],
      ["POST", `/api/reviews/${id}/draft`], // /draft is PUT-only
    ];
    for (const [method, path] of cases) {
      const res = await fetch(`${base}${path}`, { method });
      expect(res.status).toBe(404);
    }
  });

  test("GET /api/reviews/:id for a nonexistent id is 404", async () => {
    await boot();
    const res = await fetch(`${base}/api/reviews/does-not-exist`);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("not found");
  });

  test("GET /api/reviews/:id with a malformed escape is a 404 that logs no error", async () => {
    const { recs, log } = recordingLog();
    await boot({ log });
    const res = await fetch(`${base}/api/reviews/%E0`);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("not found");
    expect(recs.some((r) => r.level === "error")).toBe(false);
  });

  test("a malformed :id sub-path is 404 (not a partial match)", async () => {
    await boot();
    const { id } = await newReview();
    // /bogus is not one of the recognized sub-routes (decision/resolve/draft/
    // expire), so the id-route regex doesn't match and the request 404s rather
    // than dispatching to the wrong handler.
    for (const method of ["GET", "POST", "PUT"]) {
      const res = await fetch(`${base}/api/reviews/${id}/bogus`, { method });
      expect(res.status).toBe(404);
    }
  });

  test("the :id path segment is URL-decoded (a percent-encoded id round-trips)", async () => {
    await boot();
    const { id } = await newReview();
    // Percent-encode the id's first char; the dispatcher decodes the segment, so
    // the encoded form resolves to the same review (200), not a 404. This pins
    // the decodeURIComponent contract a client building URLs relies on.
    const encId = `%${id.charCodeAt(0).toString(16).toUpperCase()}${id.slice(1)}`;
    const res = await fetch(`${base}/api/reviews/${encId}`);
    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe(id);
  });

  test("oversize/malformed bodies on the zod routes stay lenient, not 400", async () => {
    await boot();
    const { id } = await newReview();
    // The /reviews, /resolve, /draft bodies are zod-validated but deliberately
    // lenient: a malformed body degrades to the schema fallback rather than
    // rejecting (the cast-and-trust behavior these schemas replaced). Confirm a
    // garbage body never turns into a 4xx on these routes.
    const garbage = "{not valid json at all";

    const create = await fetch(`${base}/api/reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: garbage,
    });
    // The plan input falls back to {}; the router still creates a review (200).
    expect(create.ok).toBe(true);

    const resolveRes = await fetch(`${base}/api/reviews/${id}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: garbage,
    });
    // behavior falls back to "allow" (fail-safe never denies on a garbled body),
    // so the still-pending review resolves with a 200 rather than a 400.
    expect(resolveRes.ok).toBe(true);

    const { id: id2 } = await newReview();
    const draftRes = await fetch(`${base}/api/reviews/${id2}/draft`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: garbage,
    });
    // Both draft fields fall back to undefined (left untouched), a no-op 200.
    expect(draftRes.ok).toBe(true);
  });
});

test("idle shutdown fires when empty, not while a review is pending", async () => {
  const { sig, timer } = await bootWithManualIdle();
  // A review is created before the idle timer would fire — keeps it alive.
  const { id } = await newReview();
  // Negative leg: a pending review must hold the daemon open. The invariant is
  // that idle is not even armed while a review pends, so firing it could never
  // shut the daemon down — assert that directly instead of sleeping past a delay.
  expect(timer.pending()).toBe(false);
  expect(sig.fired()).toBe(false);
  // Approve → removed → 1→0 transition arms idle → shutdown; fire it.
  await resolve(id, { behavior: "allow" });
  timer.fire();
  await sig.shutdown;
});

test("a superseded version's decision entry does not pin idle shutdown", async () => {
  const { sig, timer } = await bootWithManualIdle({ heartbeatMs: 20 });
  const { id } = await newReview();
  // v1's hook long-polled once, leaving an unsettled decision entry.
  expect((await fetch(`${base}/api/reviews/${id}/decision?version=1`)).status).toBe(204);
  // The session resubmits while v1 is still pending: v2 appends to the same review.
  expect((await newReview({ plan: "# v2\n\nrevised" })).id).toBe(id);
  // v1's hook re-polls and is told it has been superseded.
  expect((await fetch(`${base}/api/reviews/${id}/decision?version=1`)).status).toBe(409);
  await resolve(id, { behavior: "allow" });
  // Nothing pins openDecisionCount, so the armed idle timer shuts the daemon down.
  timer.fire();
  await sig.shutdown;
});

// ---- hook-initiated expire (EXC-454) ----

test("POST /expire ends a pending review: terminal on disk, gone from the queue", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const { id } = await newReview();
  const res = await fetch(`${base}/api/reviews/${id}/expire`, { method: "POST" });
  expect(res.status).toBe(200);
  expect(store.get(id)).toBeUndefined(); // dropped from memory
  const list = (await (await fetch(`${base}/api/reviews`)).json()) as unknown[];
  expect(list).toEqual([]);
  // Terminal on disk: a still-pending record would rehydrate as an orphan.
  const onDisk = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf-8")) as { status: string };
  expect(onDisk.status).toBe("expired");
  // The contract is the record's level/step/structured extra; the message prose
  // is deliberately mutable, so match it loosely on the stable id prefix.
  const expired = recs.find((r) => r.step === "review" && r.msg.includes(id.slice(0, 8)));
  expect(expired).toMatchObject({
    level: "info",
    step: "review",
    extra: { reviewId: id, sessionId: "S" },
  });
});

test.each([
  ["rejected in the UI", true],
  ["still pending (denied in the terminal)", false],
])(
  "an orphan v1 expire after v2 appended to a review %s leaves v2 pending",
  async (_shape, rejected) => {
    await boot();
    const { id } = await newReview();
    if (rejected) await resolve(id, { behavior: "deny", feedback: "redo" });
    expect((await newReview({ plan: "# v2\n\nrevised" })).id).toBe(id);
    const res = await fetch(`${base}/api/reviews/${id}/expire?version=1`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(store.get(id)?.status).toBe("pending");
    expect(store.get(id)?.versions).toHaveLength(2);
  },
);

// ---- version ownership (EXC-1421) ----
//
// A hook names the version it posted; a call naming an older one is an orphan hook
// acting on a review that has since moved on, so the daemon answers 409 and does
// nothing else. A call naming no version is taken as current.

async function appendedToV2(): Promise<string> {
  const { id } = await newReview();
  await resolve(id, { behavior: "deny", feedback: "redo" });
  await newReview({ plan: "# v2\n\nrevised" });
  return id;
}

test("a stale /expire after v2 was approved leaves v2's decision entry alone", async () => {
  await boot();
  const id = await appendedToV2();
  await d.resolve(id, { behavior: "allow", version: 2 });
  expect(store.get(id)).toBeUndefined();
  const res = await fetch(`${base}/api/reviews/${id}/expire?version=1`, { method: "POST" });
  expect(res.status).toBe(409);
});

test("a stale /decision poll is refused without parking on the decision pipe", async () => {
  let parks = 0;
  await boot({ heartbeatMs: 20, onDecisionAwaited: () => parks++ });
  const id = await appendedToV2();
  expect((await fetch(`${base}/api/reviews/${id}/decision?version=1`)).status).toBe(409);
  expect(parks).toBe(0);
});

test("a v1 long-poll in flight when v2 appends never receives v2's decision", async () => {
  const park = decisionParked();
  await boot({ heartbeatMs: 200, onDecisionAwaited: park.onDecisionAwaited });
  const { id } = await newReview();
  const v1Poll = fetch(`${base}/api/reviews/${id}/decision?version=1`);
  await park.parked;
  expect((await newReview({ plan: "# v2\n\nrevised" })).id).toBe(id);
  await d.resolve(id, { behavior: "deny", feedback: "again", version: 2 });
  expect((await v1Poll).status).toBe(204);
  const v2 = await fetch(`${base}/api/reviews/${id}/decision?version=2`);
  expect(await v2.json()).toMatchObject({ behavior: "deny", feedback: "again" });
});

test("a stale /resolve is logged as a refused decision", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const id = await appendedToV2();
  await d.resolve(id, { behavior: "allow", version: 1 });
  const refused = recs.filter((r) => r.step === "resolve").at(-1);
  expect(refused).toMatchObject({ level: "info", extra: { reviewId: id, version: 1 } });
});

test("a stale /resolve is refused and leaves the review pending", async () => {
  await boot();
  const id = await appendedToV2();
  const res = await d.resolve(id, { behavior: "allow", version: 1 });
  expect(res.status).toBe(409);
  expect(store.get(id)?.status).toBe("pending");
});

test("calls naming the current version act as calls naming none", async () => {
  await boot({ heartbeatMs: 30 });
  const id = await appendedToV2();
  expect((await fetch(`${base}/api/reviews/${id}/decision?version=2`)).status).toBe(204);
  expect((await d.resolve(id, { behavior: "deny", feedback: "x", version: 2 })).status).toBe(200);
  const { id: other } = await newReview({ sessionId: "other" });
  const res = await fetch(`${base}/api/reviews/${other}/expire?version=1`, { method: "POST" });
  expect(res.status).toBe(200);
});

test("POST /expire refuses a non-pending review", async () => {
  await boot();
  const { id } = await newReview();
  await resolve(id, { behavior: "deny", feedback: "no" });
  const res = await fetch(`${base}/api/reviews/${id}/expire`, { method: "POST" });
  expect(res.status).toBe(404);
  expect(store.get(id)?.status).toBe("rejected"); // untouched
});

test("POST /expire clears the decision entry even when the review is gone", async () => {
  const { sig, timer } = await bootWithManualIdle({ heartbeatMs: 20 });
  // A zombie hook polls a review that no longer exists, re-creating an
  // unsettled entry that would pin openDecisionCount forever.
  expect((await fetch(`${base}/api/reviews/ghost/decision`)).status).toBe(204);
  const res = await fetch(`${base}/api/reviews/ghost/expire`, { method: "POST" });
  expect(res.status).toBe(404);
  timer.fire();
  await sig.shutdown; // entry cleared → idle fired
});

test("idle shutdown fires after a pending review is expired", async () => {
  const { sig, timer } = await bootWithManualIdle({ heartbeatMs: 20 });
  const { id } = await newReview();
  // The hook long-polled once (unsettled entry), then timed out and expired.
  expect((await fetch(`${base}/api/reviews/${id}/decision`)).status).toBe(204);
  await fetch(`${base}/api/reviews/${id}/expire`, { method: "POST" });
  timer.fire();
  await sig.shutdown;
});

test("a poll on an expired review is denied at once and pins no idle shutdown", async () => {
  const { sig, timer } = await bootWithManualIdle({ heartbeatMs: 20 });
  const { id } = await newReview();
  await fetch(`${base}/api/reviews/${id}/expire`, { method: "POST" });
  const res = await fetch(`${base}/api/reviews/${id}/decision?version=1`);
  expect(res.status).toBe(200);
  const decision = (await res.json()) as { behavior: string; feedback?: string };
  expect(decision).toMatchObject({ behavior: "deny", failsafe: true });
  expect(decision.feedback).toBeTruthy();
  timer.fire();
  await sig.shutdown;
});

test("idle shutdown fires when the daemon boots with no reviews", async () => {
  const sig = shutdownSignal();
  await boot({ idleMs: 30, onShutdown: sig.onShutdown });
  await sig.shutdown;
});

test("lifecycle events are logged at info: listen, review created, resolved", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const created = await fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: "S", plan: "# x" }),
  });
  const { id } = (await created.json()) as { id: string };
  await resolve(id, { behavior: "deny", feedback: "no" });
  const info = recs.filter((r) => r.level === "info");
  expect(info.some((r) => r.step === "listen")).toBe(true);
  expect(
    info.some((r) => r.step === "review" && r.msg.includes(`review created: ${id.slice(0, 8)}`)),
  ).toBe(true);
  expect(info.some((r) => r.step === "resolve" && r.msg.includes("resolved: deny"))).toBe(true);
});

describe("review-text logging", () => {
  const plan = "# Title\n\nFirst line.\n\nSecond line.";
  const SENT = "SECRET FEEDBACK\n\nInline comments:\n\n1. Line 3:\n   > First line.\n   tighten";
  const extra = (r: RecordedEmit) => (r.extra ?? {}) as Record<string, unknown>;
  const commentRecord = (recs: RecordedEmit[]) =>
    recs.find((r) => r.step === "resolve" && extra(r).comment === "tighten") as RecordedEmit;

  async function denyWithComment(opts: BootOptions, feedback = SENT) {
    const { recs, log } = recordingLog();
    await boot({ log, ...opts });
    const { id } = await newReview({ plan });
    await d.draft(id, {
      annotations: [{ id: "a1", startLine: 3, endLine: 3, comment: "tighten" }],
    });
    await resolve(id, { behavior: "deny", feedback });
    return recs;
  }

  test("is off by default: a resolve never logs the text it sends the agent", async () => {
    const recs = await denyWithComment({});
    expectNeverLogsBody(recs, ["SECRET FEEDBACK", "First line.", "tighten"]);
  });

  test("logs the text a resolve sends the agent at info, line by line", async () => {
    const recs = await denyWithComment({ logReviewText: true });
    const sent = recs.find((r) => r.step === "resolve" && extra(r).text !== undefined);
    expect(sent?.level).toBe("info");
    expect(extra(sent as RecordedEmit).text).toEqual(SENT.split("\n"));
  });

  test("logs each inline comment's stored lines at debug", async () => {
    const comment = commentRecord(await denyWithComment({ logReviewText: true }));
    expect(comment.level).toBe("debug");
    expect(extra(comment)).toMatchObject({ lines: ["First line."], cited: true, quoted: true });
  });

  test("marks a comment the sent text does not cite", async () => {
    const recs = await denyWithComment({ logReviewText: true }, "Changes requested.");
    expect(extra(commentRecord(recs)).cited).toBe(false);
  });
});

/** A routePlan that always throws, for the handler-exception tests below. */
async function throwingRoutePlan(): Promise<never> {
  throw new Error("kaboom");
}

/** POST a minimal, valid review body — enough to reach routePlan. */
function postTriggeringRoutePlan(): Promise<Response> {
  return fetch(`${base}/api/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: "S", plan: "# x" }),
  });
}

test("a handler exception is logged at error level before returning the 500", async () => {
  const { recs, log } = recordingLog();
  await boot({ log, routePlan: throwingRoutePlan });
  const res = await postTriggeringRoutePlan();
  expect(res.status).toBe(500);
  const rec = recs.find((r) => r.level === "error");
  expect(rec?.step).toBe("request");
  expect(rec?.code).toBe("request-failed");
  expect(rec?.msg).toContain("kaboom");
});

test("a throwing review route logs its failure against that review", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const { id } = await newReview();
  store.update = () => Promise.reject(new Error("disk full"));
  expect((await d.draft(id, { generalCommentDraft: "x" })).status).toBe(500);
  expect(recs.find((r) => r.level === "error")).toMatchObject({
    step: "request",
    code: "request-failed",
    extra: { reviewId: id },
  });
});

test("a failing review create logs its failure against the posting session", async () => {
  const { recs, log } = recordingLog();
  await boot({ log, routePlan: throwingRoutePlan });
  expect((await postTriggeringRoutePlan()).status).toBe(500);
  expect(recs.find((r) => r.level === "error")).toMatchObject({
    code: "request-failed",
    extra: { sessionId: "S" },
  });
});

test("a throwing log sink during a handler error still returns the clean 500", async () => {
  const { log } = recordingLog();
  await boot({
    // Only the handler-error log throws; the lifecycle logs at startup are fine.
    log: {
      ...log,
      error: () => {
        throw new Error("log sink broken");
      },
    },
    routePlan: throwingRoutePlan,
  });
  const res = await postTriggeringRoutePlan();
  expect(res.status).toBe(500);
  expect(await res.text()).toBe("internal error");
});

test("a rejected (changes-requested) review does NOT keep the daemon alive", async () => {
  const { sig, timer } = await bootWithManualIdle();
  const { id } = await newReview();
  await resolve(id, { behavior: "deny", feedback: "redo" });
  expect(store.get(id)?.status).toBe("rejected"); // kept on disk for the revision
  timer.fire();
  await sig.shutdown; // but idle still fires
});

test("resolving an already-resolved review is rejected (double-resolve guard)", async () => {
  await boot();
  const { id } = await newReview();
  const first = await d.resolve(id, { behavior: "deny", feedback: "x" });
  expect(first.ok).toBe(true);
  const second = await d.resolve(id, { behavior: "allow" });
  expect(second.status).toBe(404); // already rejected — not pending
  expect(store.get(id)?.status).toBe("rejected"); // unchanged by the 2nd resolve
});

test("a revision re-pends the review and clears the prior decision (no stale re-serve)", async () => {
  const park = decisionParked();
  // Long enough that only the resolve round-trip runs inside the poll's window; short
  // enough that the closing poll's real 204 stays cheap.
  await boot({ heartbeatMs: 200, onDecisionAwaited: park.onDecisionAwaited });
  const { id } = await newReview();
  // The driver/hook is already long-polling when the browser requests changes,
  // so the deny is delivered through the decision pipe (which drains it).
  const poll = fetch(`${base}/api/reviews/${id}/decision`);
  await park.parked;
  await resolve(id, { behavior: "deny", feedback: "redo" });
  expect(await (await poll).json()).toMatchObject({ behavior: "deny" });
  // Agent posts a revision in the same session → appends v2, re-pends to pending.
  await newReview({ plan: "# v2" });
  expect(store.get(id)?.status).toBe("pending");
  expect(store.get(id)?.decision).toBeUndefined(); // the old deny must not linger
  // The next long-poll must wait (204), not re-serve the stale deny.
  const res = await fetch(`${base}/api/reviews/${id}/decision`);
  expect(res.status).toBe(204);
});

// ---- POST /api/config (EXC-1206) ----
//
// The route the settings toggles write through, and the one schema in the daemon that
// REJECTS where its neighbours degrade: a loopback write endpoint into the user's
// config.toml must not become a general write primitive, so an unrecognized key is a
// 400 rather than a stripped field. A rewrite the writer refuses is a 409.
describe("POST /api/config", () => {
  const configPath = () => join(dir, "config.toml");
  const configOnDisk = () => readFileSync(configPath(), "utf-8");

  async function setConfig(body: unknown): Promise<Response> {
    return fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("a valid patch answers 200 and lands in config.toml", async () => {
    await boot();
    const res = await setConfig({ updates: { check: false } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(configOnDisk()).toContain("check = false");
  });

  test("a landed flip-to-on re-runs the update check, and nothing else does (EXC-1210)", async () => {
    // The toggle is the user action the 24h-throttle constraint names, so turning the
    // check back on is allowed to spend a call — otherwise a reviewer who opted out
    // months ago would wait a whole daemon lifetime for a verdict.
    let calls = 0;
    await boot({ onUpdatesEnabled: () => calls++ });
    expect((await setConfig({ updates: { check: false } })).status).toBe(200);
    expect(calls).toBe(0);
    expect((await setConfig({ updates: { check: true } })).status).toBe(200);
    expect(calls).toBe(1);
    // A rejected patch never reaches the callback.
    expect((await setConfig({ updates: { check: "yes" } })).status).toBe(400);
    expect(calls).toBe(1);
  });

  test("a rejected body writes nothing and answers 400", async () => {
    await boot();
    for (const body of [
      { nope: 1 }, // unknown top-level key
      { updates: { check: false, extra: 1 } }, // unknown key under updates
      { updates: { check: "no" } }, // wrong-typed value
      "not an object",
    ]) {
      const res = await setConfig(body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBeTruthy();
    }
    // Not one of them created the file.
    expect(existsSync(configPath())).toBe(false);
  });

  test("daemon keys cannot be written over the wire", async () => {
    await boot();
    const before = "[updates]\ncheck = true\n";
    await Bun.write(configPath(), before);
    for (const body of [{ daemon: { auth: "none" } }, { daemon: { host: "0.0.0.0" } }]) {
      expect((await setConfig(body)).status).toBe(400);
      expect(configOnDisk()).toBe(before);
    }
  });

  test("an empty patch is a success that writes nothing", async () => {
    // ConfigPatchSchema calls this out as deliberate: a body asking for nothing is
    // honoured in full by writing nothing.
    await boot();
    const res = await setConfig({});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(existsSync(configPath())).toBe(false);
  });

  test("a config.toml the rewrite refuses answers 409 and stays byte-identical", async () => {
    const { recs, log } = recordingLog();
    await boot({ log });
    const original = "updates.check = true\n";
    await Bun.write(configPath(), original);
    const res = await setConfig({ updates: { check: false } });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBeTruthy();
    expect(configOnDisk()).toBe(original);
    // The toast names no key, so the daemon log is the only place the refusal's reason
    // survives for the user who has to go hand-edit the file.
    expect(recs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        step: "settings",
        extra: { reason: "unverifiable" },
      }),
    );
  });

  test("is CSRF-guarded and Host-guarded like every other write (AC #2)", async () => {
    // The guards run in handle() around every dispatch, so the route inherits them
    // the moment it exists.
    await boot();
    const body = JSON.stringify({ updates: { check: false } });
    const foreignOrigin = await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.com" },
      body,
    });
    expect(foreignOrigin.status).toBe(403);
    const foreignHost = await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "evil.com" },
      body,
    });
    expect(foreignHost.status).toBe(403);
    // Neither reached the handler.
    expect(existsSync(configPath())).toBe(false);
  });

  test("a review patch lands in config.toml", async () => {
    await boot();
    expect((await setConfig({ review: { band: false } })).status).toBe(200);
    expect(configOnDisk()).toBe("[review]\nband = false\n");
  });

  test("a malformed review patch answers 400", async () => {
    await boot();
    for (const body of [{ review: { band: "no" } }, { review: { band: false, timeout_s: 1 } }]) {
      expect((await setConfig(body)).status).toBe(400);
    }
    expect(existsSync(configPath())).toBe(false);
  });
});

describe("GET /api/config", () => {
  const values = { updates: { check: true }, review: { band: false } };

  test("answers the injected values", async () => {
    await boot({ configValues: () => values });
    expect(await (await fetch(`${base}/api/config`)).json()).toEqual(values);
  });

  test("404s when unwired", async () => {
    await boot();
    expect((await fetch(`${base}/api/config`)).status).toBe(404);
  });

  test("a POSTed value reads back from config.toml", async () => {
    const configPath = join(dir, "config.toml");
    await boot({
      configValues: () => configValuesOf(loadSettings(configPath)),
    });
    await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ review: { band: false } }),
    });
    const got = await (await fetch(`${base}/api/config`)).json();
    expect(got.review).toEqual({ band: false });
  });
});

// ---- instrumentation (EXC-444) ----

test("the review record is emitted once, by the router, with threading extras", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const { id } = await newReview();
  const review = recs.filter((r) => r.step === "review");
  expect(review).toHaveLength(1);
  // Pin level + structured extra (the contract); the message is mutable prose,
  // so assert only that it carries the stable id prefix.
  expect(review[0]).toMatchObject({
    level: "info",
    extra: { reviewId: id, sessionId: "S", action: "new", version: 1 },
  });
  expect(review[0]?.msg).toContain(id.slice(0, 8));
});

test("the resolve record carries reviewId, sessionId, and acceptMode extras", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const { id } = await newReview({ approveVariants: VARIANTS });
  await resolve(id, { behavior: "allow", acceptMode: "yolo" });
  const rec = recs.find((r) => r.step === "resolve");
  expect(rec).toMatchObject({
    level: "info",
    extra: { reviewId: id, sessionId: "S", acceptMode: "yolo" },
  });
  // The behavior rides only in the message prose (no `behavior` extra), so match
  // it loosely: the stable id prefix plus the resolved behavior token.
  expect(rec?.msg).toContain(id.slice(0, 8));
  expect(rec?.msg).toMatch(/\ballow\b/);
});

test("the listen record carries the build fingerprint and version", async () => {
  const { recs, log } = recordingLog();
  await boot({ log, buildId: "b123" });
  const rec = recs.find((r) => r.step === "listen");
  expect(rec?.extra).toMatchObject({ build: "b123", version: VERSION });
});

test("the listen record carries the commit the server runs from", async () => {
  const { recs, log } = recordingLog();
  await boot({ log, commit: "c0ffee0123456789abcdef0123456789abcdef01" });
  const rec = recs.find((r) => r.step === "listen");
  expect(rec?.extra).toMatchObject({ commit: "c0ffee0123456789abcdef0123456789abcdef01" });
});

test("a draft autosave is logged at debug with the review id only", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const { id } = await newReview();
  await fetch(`${base}/api/reviews/${id}/draft`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      generalCommentDraft: "secret draft text",
      composerScratches: [{ startLine: 1, endLine: 1, text: "secret scratch text" }],
    }),
  });
  // Level + step + reviewId are the contract; the message is mutable prose,
  // matched loosely on the id prefix.
  const saved = recs.find((r) => r.step === "draft" && r.msg.includes(id.slice(0, 8)));
  expect(saved).toMatchObject({ level: "debug", step: "draft", extra: { reviewId: id } });
  // Draft text — the general comment and the composer scratches alike — is
  // reviewer prose; it must never appear in any record.
  expectNeverLogsBody(recs, ["secret draft text", "secret scratch text"]);
});

test("a decision served from disk after a memory miss is logged at debug", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const { id } = await newReview();
  await resolve(id, { behavior: "allow" }); // approve removes it from memory
  const res = await fetch(`${base}/api/reviews/${id}/decision`);
  expect(((await res.json()) as { behavior: string }).behavior).toBe("allow");
  // Level + step + reviewId are the contract; match the mutable message loosely.
  const served = recs.find((r) => r.step === "decision" && r.msg.includes(id.slice(0, 8)));
  expect(served).toMatchObject({ level: "debug", step: "decision", extra: { reviewId: id } });
});

// ---- POST /api/logs UI log bridge (EXC-445) ----

async function postLogs(
  events: unknown,
  init: { origin?: string; rawBody?: string; contentLength?: string } = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (init.origin) headers.Origin = init.origin;
  if (init.contentLength) headers["Content-Length"] = init.contentLength;
  return fetch(`${base}/api/logs`, {
    method: "POST",
    headers,
    body: init.rawBody ?? JSON.stringify({ events }),
  });
}

test("POST /api/logs accepts a mixed-level batch (204) and records each event", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const res = await postLogs([
    { level: "info", step: "ui", msg: "panel opened" },
    { level: "warn", step: "render", msg: "slow frame", extra: { ms: 50 } },
  ]);
  expect(res.status).toBe(204);
  const ui = recs.filter((r) => r.step === "ui" || r.step === "render");
  expect(ui.find((r) => r.msg === "panel opened")).toMatchObject({
    level: "info",
    step: "ui",
    extra: { source: "ui" },
  });
  expect(ui.find((r) => r.msg === "slow frame")).toMatchObject({
    level: "warn",
    step: "render",
    extra: { ms: 50, source: "ui" },
  });
});

test("a client-forged extra.source is overwritten with 'ui'", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  await postLogs([{ level: "info", step: "ui", msg: "x", extra: { source: "hook" } }]);
  expect(recs.find((r) => r.msg === "x")).toMatchObject({ extra: { source: "ui" } });
});

test("POST /api/logs rejects structurally invalid batches with 400", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });

  // bad level (not in the 4-value enum)
  expect((await postLogs([{ level: "trace", step: "ui", msg: "x" }])).status).toBe(400);
  // bad step: uppercase
  expect((await postLogs([{ level: "info", step: "UI", msg: "x" }])).status).toBe(400);
  // bad step: spaces
  expect((await postLogs([{ level: "info", step: "a b", msg: "x" }])).status).toBe(400);
  // non-array events
  expect((await postLogs(undefined, { rawBody: JSON.stringify({ events: "no" }) })).status).toBe(
    400,
  );
  // non-object envelope
  expect((await postLogs(undefined, { rawBody: "[]" })).status).toBe(400);
  // malformed JSON body
  expect((await postLogs(undefined, { rawBody: "{not json" })).status).toBe(400);

  // No forwarded events — only the per-batch rejection warns landed.
  expect(recs.every((r) => r.step === "ui" || r.step === "listen")).toBe(true);
  expect(recs.some((r) => r.msg === "x")).toBe(false);
});

test("POST /api/logs caps event count and body size with 413", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });

  // 101 events exceeds MAX_EVENTS (100).
  const many = Array.from({ length: 101 }, () => ({ level: "info", step: "ui", msg: "x" }));
  expect((await postLogs(many)).status).toBe(413);

  // A body over 64 KiB exceeds MAX_BODY_BYTES (measured from the read text).
  const big = "y".repeat(70 * 1024);
  const res = await postLogs([{ level: "info", step: "ui", msg: big }]);
  expect(res.status).toBe(413);

  // Nothing forwarded — only the rejection warns landed.
  expect(recs.some((r) => r.msg === "x" || r.msg.startsWith("y"))).toBe(false);
});

test("POST /api/logs strips control chars from msg but keeps TAB", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  // Newline (a C0 control) is stripped — NDJSON line-forging defense — but TAB
  // (U+0009) survives. Spaces are printable and are NOT stripped.
  await postLogs([{ level: "info", step: "ui", msg: "a\nb\tc" }]);
  const rec = recs.find((r) => r.step === "ui" && r.msg.includes("a"));
  expect(rec?.msg).toBe("ab\tc");
});

test("POST /api/logs truncates an over-length msg to 256 chars (still 204)", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const long = "z".repeat(300);
  const res = await postLogs([{ level: "info", step: "ui", msg: long }]);
  expect(res.status).toBe(204);
  const rec = recs.find((r) => r.step === "ui" && r.msg.startsWith("z"));
  expect(rec?.msg.length).toBe(256);
});

test("POST /api/logs drops extra keys that collide with record fields", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  await postLogs([
    {
      level: "info",
      step: "ui",
      msg: "collide",
      extra: { step: "forged", pid: 999, keep: "me" },
    },
  ]);
  const extra = recs.find((r) => r.msg === "collide")?.extra as Record<string, unknown>;
  // Reserved keys (step/pid) are stripped; unreserved keys survive; source forced.
  expect(extra.step).toBeUndefined();
  expect(extra.pid).toBeUndefined();
  expect(extra.keep).toBe("me");
  expect(extra.source).toBe("ui");
});

test("POST /api/logs drops a client-forged extra.caller", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  await postLogs([
    {
      level: "info",
      step: "ui",
      msg: "forge caller",
      extra: { caller: "src/evil.ts:1", keep: "me" },
    },
  ]);
  const extra = recs.find((r) => r.msg === "forge caller")?.extra as Record<string, unknown>;
  // caller is a structural field stamped by src/lib/log.ts; a client-sent one is a
  // forgery and must be stripped, while the innocent key survives and source forced.
  expect(extra.caller).toBeUndefined();
  expect(extra.keep).toBe("me");
  expect(extra.source).toBe("ui");
});

test("POST /api/logs forwards an error-level event at level 'error'", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  // CaretLogger.error takes err: unknown; passing the sanitized string makes the
  // record's msg the string (a non-Error is stringified).
  await postLogs([{ level: "error", step: "ui", msg: "render failed" }]);
  expect(recs.find((r) => r.msg === "render failed")).toMatchObject({
    level: "error",
    step: "ui",
    code: "ui-error",
    extra: { source: "ui" },
  });
});

test("POST /api/logs from a foreign origin is blocked (403, nothing recorded)", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  const res = await postLogs([{ level: "info", step: "ui", msg: "should not record" }], {
    origin: "https://evil.example",
  });
  expect(res.status).toBe(403);
  // The CSRF guard runs before the route body, so neither a forward nor a
  // rejection warn is emitted.
  expect(recs.some((r) => r.msg === "should not record")).toBe(false);
  expect(recs.some((r) => r.step === "ui")).toBe(false);
});

test("POST /api/logs does not permanently defer idle shutdown", async () => {
  const { sig, timer } = await bootWithManualIdle();
  // A log POST defers idle while in flight (like any request); once it returns
  // and no reviews are pending, the idle timer must re-arm and fire.
  const res = await postLogs([{ level: "info", step: "ui", msg: "heartbeat" }]);
  expect(res.status).toBe(204);
  timer.fire();
  await sig.shutdown;
});

test("a rejected log batch logs exactly one warn under step 'ui'", async () => {
  const { recs, log } = recordingLog();
  await boot({ log });
  await postLogs([{ level: "trace", step: "ui", msg: "x" }]); // bad level → 400
  const warns = recs.filter((r) => r.level === "warn" && r.step === "ui");
  expect(warns).toHaveLength(1);
  // The contract is one warn under step 'ui' carrying the rejected status; the
  // message itself is mutable prose.
  expect(warns[0]).toMatchObject({
    level: "warn",
    step: "ui",
    extra: { status: 400 },
  });
});

test("a real daemon logger censors a forged plan body on the wire path", async () => {
  // recordingLog captures extra BEFORE wrap()'s scrub, so this is the one
  // end-to-end assertion that wire → CaretLogger → scrubValue censors a
  // DENY_KEYS body — the bridge's core redaction promise.
  const dest = join(dir, "daemon-e2e.log");
  await boot({ log: createDaemonLogger(() => "info", dest) });
  const res = await postLogs([
    { level: "info", step: "ui", msg: "m", extra: { plan: "secret plan body" } },
  ]);
  expect(res.status).toBe(204);
  const text = readFileSync(dest, "utf-8");
  expect(text).toContain('"source":"ui"');
  expect(text).toContain('"plan":"<redacted>"');
  expectNeverLogsBody(text, "secret plan body");
});

// ---- cmux unread marks (EXC-961) ----
//
// A plan submitted from a cmux pane leaves that pane unread. The daemon clears
// it once the reviewer has decided on the plan, or has demonstrably read it
// (POST /seen). The effect is a spawn of an external binary, so these tests
// inject a recorder in its place and assert on the argv it would have run.
describe("cmux unread marks", () => {
  const pane = { workspaceId: "w1", surfaceId: "s1" };

  /** Boot with a recorder standing in for the real mark-read spawn. */
  async function bootWithRecorder(opts: BootOptions = {}) {
    const marked: Array<{ workspaceId: string; surfaceId: string }> = [];
    await boot({ markPaneRead: (p) => marked.push(p), ...opts });
    return marked;
  }

  test("an approval clears the submitting pane's mark", async () => {
    const marked = await bootWithRecorder();
    const { id } = await newReview({ cmux: pane });
    await resolve(id, { behavior: "allow" });
    expect(marked).toEqual([pane]);
  });

  test("a rejection clears the submitting pane's mark", async () => {
    const marked = await bootWithRecorder();
    const { id } = await newReview({ cmux: pane });
    await resolve(id, { behavior: "deny", feedback: "no" });
    expect(marked).toEqual([pane]);
  });

  test("a review submitted outside cmux clears nothing", async () => {
    const marked = await bootWithRecorder();
    const { id } = await newReview();
    await resolve(id, { behavior: "allow" });
    expect(marked).toEqual([]);
  });

  test("POST /seen clears the submitting pane's mark and answers 204", async () => {
    const marked = await bootWithRecorder();
    const { id } = await newReview({ cmux: pane });
    const res = await fetch(`${base}/api/reviews/${id}/seen`, { method: "POST" });
    expect(res.status).toBe(204);
    expect(marked).toEqual([pane]);
  });

  test("POST /seen for a review with no pane still answers 204", async () => {
    const marked = await bootWithRecorder();
    const { id } = await newReview();
    const res = await fetch(`${base}/api/reviews/${id}/seen`, { method: "POST" });
    expect(res.status).toBe(204);
    expect(marked).toEqual([]);
  });

  test("POST /seen for an unknown id is 404", async () => {
    const marked = await bootWithRecorder();
    const res = await fetch(`${base}/api/reviews/does-not-exist/seen`, { method: "POST" });
    expect(res.status).toBe(404);
    expect(marked).toEqual([]);
  });

  test("the pane never reaches the browser's ClientReview", async () => {
    // The ids are of no use to the UI, so they are deliberately absent from
    // toClientReview. Pinned here so a future spread-shaped flatten can't leak
    // them into the bundle silently.
    await bootWithRecorder();
    const { id } = await newReview({ cmux: pane });
    expect(await d.getReview(id)).not.toHaveProperty("cmux");
  });

  test("POST /seen is CSRF-guarded like every other write", async () => {
    await bootWithRecorder();
    const { id } = await newReview({ cmux: pane });
    const res = await fetch(`${base}/api/reviews/${id}/seen`, {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
  });
});

// GET /api/reviews/:id/skills — the names the reviewing agent can reach, for the
// feedback editors' `/` completion (EXC-1176). The enumeration itself belongs to
// the active adapter, so the capability arrives as an injected dep and this suite
// never reaches into src/adapters/ (test-layout: no agent vocabulary in core).
describe("skills route", () => {
  const SKILLS = [
    { name: "git", origin: "user" },
    { name: "superpowers:brainstorming", origin: "plugin" },
  ];

  test("serves the active adapter's skills for the review's cwd", async () => {
    const seen: string[] = [];
    await boot({
      listSkills: async (cwd: string) => {
        seen.push(cwd);
        return SKILLS;
      },
    });
    const id = await d.seed({ cwd: "/w/caret" });
    const res = await fetch(`${base}/api/reviews/${id}/skills`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(SKILLS);
    // The review's own cwd, so a second review elsewhere gets its own project skills.
    expect(seen).toEqual(["/w/caret"]);
  });

  test("asks for the skills of the agent that submitted the review", async () => {
    // One daemon serves every agent on the machine, so the review's own agent — not
    // whichever started the daemon — decides whose skills a reviewer is offered.
    const seen: Array<string | undefined> = [];
    await boot({
      listSkills: async (_cwd: string, agent: string | undefined) => {
        seen.push(agent);
        return SKILLS;
      },
    });
    const id = await d.seed({ agent: "agent-b" });
    await fetch(`${base}/api/reviews/${id}/skills`);
    expect(seen).toEqual(["agent-b"]);
  });

  test("adds the skills the review's own session reported, after the ones on disk", async () => {
    await boot({ listSkills: async () => SKILLS });
    const reported = await d.seed({
      sessionSkills: [
        { name: "git", origin: "session" },
        { name: "update-config", origin: "session", description: "Configure the harness" },
      ],
    });
    const plain = await d.seed({ sessionId: "other" });
    const list = async (id: string) => (await fetch(`${base}/api/reviews/${id}/skills`)).json();
    // A name the disk already offers keeps its disk row; the list carries no descriptions.
    expect(await list(reported)).toEqual([...SKILLS, { name: "update-config", origin: "session" }]);
    expect(await list(plain)).toEqual(SKILLS);
  });

  test("404s when the daemon wires no skill capability", async () => {
    await boot();
    const id = await d.seed();
    expect((await fetch(`${base}/api/reviews/${id}/skills`)).status).toBe(404);
  });

  test("404s for an unknown review id", async () => {
    await boot({ listSkills: async () => SKILLS });
    expect((await fetch(`${base}/api/reviews/does-not-exist/skills`)).status).toBe(404);
  });

  test("logs the count and never the names", async () => {
    const { recs, log } = recordingLog();
    await boot({ listSkills: async () => SKILLS, log });
    const id = await d.seed();
    await fetch(`${base}/api/reviews/${id}/skills`);
    const record = recs.find((r) => r.msg.includes("skills"));
    expect(record?.extra).toMatchObject({ count: 2 });
    // The names are the reviewer's own config; only the count reaches the log.
    expect(JSON.stringify(recs)).not.toContain("brainstorming");
  });
});
