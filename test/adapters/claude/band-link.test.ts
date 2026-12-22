// `caret band-link`: the link to a session's pending review, else caret's home page.
// Covers the bounded poll for the session's review, the CLI's off switch, the no-session
// home link, and where --open opens it under Rex.

import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { drainProcess } from "@test/support/cli-process.ts";
import { setupTempStateDir } from "@test/support/env.ts";
import { caretLogRecords } from "@test/support/ndjson.ts";
import { waitFor } from "@test/support/poll.ts";
import { awaitPendingReview, type BandLinkDeps } from "@/commands/band-link.ts";

function deps(answers: Array<string | undefined | Error>, sleeps: number[] = []): BandLinkDeps {
  return {
    pendingReviewId: async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
}

test("awaitPendingReview returns the review found on the first poll", async () => {
  const sleeps: number[] = [];
  expect(await awaitPendingReview(deps(["r1"], sleeps))).toBe("r1");
  expect(sleeps).toEqual([]);
});

test("awaitPendingReview keeps polling through rejections and empty answers", async () => {
  const sleeps: number[] = [];
  const found = await awaitPendingReview(
    deps([new Error("no daemon"), undefined, "r2"], sleeps),
    25,
    200,
  );
  expect(found).toBe("r2");
  expect(sleeps).toEqual([200, 200]);
});

test("awaitPendingReview gives up after its attempt budget", async () => {
  const sleeps: number[] = [];
  const found = await awaitPendingReview(deps([], sleeps), 3, 50);
  expect(found === undefined).toBe(true);
  expect(sleeps).toEqual([50, 50]);
});

const stateDir = setupTempStateDir("caret-band-link-");

test("caret band-link prints nothing and exits 0 with the band turned off", async () => {
  const configFile = join(stateDir(), "config.toml");
  await writeFile(configFile, "[review]\nband = false\n");
  const r = await drainProcess(
    Bun.spawn([process.execPath, "src/cli.ts", "band-link", "--session", "x"], {
      env: { ...process.env, CARET_CONFIG_FILE: configFile },
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  expect(r.exit).toBe(0);
  expect(r.stdout).toBe("");
});

test("caret band-link without --session prints caret's home page", async () => {
  const configFile = join(stateDir(), "config.toml");
  await writeFile(configFile, "[review]\nband = true\n");
  const r = await drainProcess(
    Bun.spawn([process.execPath, "src/cli.ts", "band-link"], {
      env: { ...process.env, CARET_CONFIG_FILE: configFile },
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  expect(r.exit).toBe(0);
  expect(r.stdout).toMatch(/^http:\/\/\S+\/\n$/);
  expect(r.stdout).not.toContain("review=");
});

// ---- --open under Rex ----

/** Stand-ins for the programs --open can run, first on PATH. Each logs its opens to `calls`;
 * `rex` also answers the ownership lookups, naming an app on this platform, or fails them
 * with `lookupExit`, and exits `openExit` on `rex open`. */
async function fakePrograms(opts: { transport: string; lookupExit?: number; openExit?: number }) {
  const bin = join(stateDir(), "bin");
  const calls = join(stateDir(), "calls.log");
  await mkdir(bin, { recursive: true });
  const script = (body: string) => `#!/bin/sh\n${body}\n`;
  const client = {
    info: { platform: process.platform === "darwin" ? "macos" : process.platform },
    principal: { transport: opts.transport },
  };
  const lookupExit = opts.lookupExit ?? 0;
  const rex = script(`if [ "$1" != open ] && [ ${lookupExit} != 0 ]; then
  echo "lookup refused" >&2; exit ${lookupExit}
fi
case "$1" in
  block) echo '{"block":{"owner":"client:c1"}}' ;;
  client) echo '${JSON.stringify({ client })}' ;;
  open) echo "rex $*" >> "${calls}"; echo "Error: $2 refused" >&2; exit ${opts.openExit ?? 0} ;;
esac`);
  const browser = script(`echo "browser $*" >> "${calls}"`);
  await writeFile(join(bin, "rex"), rex, { mode: 0o755 });
  for (const name of ["open", "xdg-open"]) {
    await writeFile(join(bin, name), browser, { mode: 0o755 });
  }
  return { path: `${bin}:${process.env.PATH}`, calls };
}

async function openHome(env: Record<string, string | undefined>) {
  return await drainProcess(
    Bun.spawn([process.execPath, "src/cli.ts", "band-link", "--open"], {
      env: { ...process.env, CARET_CONFIG_FILE: join(stateDir(), "none.toml"), ...env },
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
}

/** The calls log, once the detached program --open left behind has written it. */
async function loggedCalls(file: string): Promise<string> {
  // The shell creates the file before `echo` fills it, so existing is not enough.
  return await waitFor(async () => (await readFile(file, "utf8").catch(() => "")) || undefined);
}

test("band-link --open tunnels the link through Rex when another device shows the pane", async () => {
  const { path, calls } = await fakePrograms({ transport: "tailscale" });
  const r = await openHome({ PATH: path, REX_BLOCK: "block:b1" });
  expect(r).toMatchObject({ exit: 0, stdout: "" });
  expect(await loggedCalls(calls)).toMatch(/^rex open http:\/\/localhost:\d+\/ --timeout 4s\n$/);
});

test("band-link --open says what to check when Rex cannot open the link, without the link", async () => {
  const { path } = await fakePrograms({ transport: "tailscale", openExit: 1 });
  const r = await openHome({ PATH: path, REX_BLOCK: "block:b1" });
  expect(r.exit).toBe(0);
  expect(r.stdout).toContain("Remote Control");
  expect(r.stdout + r.stderr).not.toContain("http");
});

test("band-link --open uses this machine's browser when its own app shows the pane", async () => {
  const { path, calls } = await fakePrograms({ transport: "unix" });
  await openHome({ PATH: path, REX_BLOCK: "block:b1" });
  expect(await loggedCalls(calls)).toMatch(/^browser http:\/\/caret\.localhost:\d+\/\n$/);
});

test("band-link --open uses this machine's browser outside Rex", async () => {
  const { path, calls } = await fakePrograms({ transport: "tailscale" });
  await openHome({ PATH: path, REX_BLOCK: undefined });
  expect(await loggedCalls(calls)).toMatch(/^browser http:\/\/caret\.localhost:\d+\/\n$/);
});

test("band-link --open still opens the link when Rex cannot say who shows the pane", async () => {
  const { path, calls } = await fakePrograms({ transport: "unix", lookupExit: 1 });
  await openHome({ PATH: path, REX_BLOCK: "block:b1" });
  expect(await loggedCalls(calls)).toMatch(
    process.platform === "linux" ? /^rex open / : /^browser /,
  );

  const warnings = caretLogRecords().filter((r) => r.level === 40);
  expect(warnings).toEqual([
    expect.objectContaining({ step: "band", reason: expect.stringContaining("exited 1") }),
  ]);
  expect(JSON.stringify(warnings)).not.toContain("lookup refused");
});
