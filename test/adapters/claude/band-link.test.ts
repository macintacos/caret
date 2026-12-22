// `caret band-link`: the link to a session's pending review, else caret's home page.
// Covers the bounded poll for the session's review, the CLI's off switch, the no-session
// home link, and where --open opens it under Rex. `caret rex-status`, the pane's waiting
// flag beside that link, is covered here too.

import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { drainProcess } from "@test/support/cli-process.ts";
import { setupTempStateDir } from "@test/support/env.ts";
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

/** Stand-ins for the programs --open can run, first on PATH. Each logs its argv to `calls`;
 * `rex` also answers the ownership lookups and exits `openExit` on `rex open`. */
async function fakePrograms(opts: { transport: string; openExit?: number }) {
  const bin = join(stateDir(), "bin");
  const calls = join(stateDir(), "calls.log");
  await mkdir(bin, { recursive: true });
  const script = (body: string) => `#!/bin/sh\n${body}\n`;
  const rex = script(`case "$1" in
  block) echo '{"block":{"owner":"client:c1"}}' ;;
  client) echo '{"client":{"principal":{"transport":"${opts.transport}"}}}' ;;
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
  for (let i = 0; i < 100 && !(await Bun.file(file).exists()); i++) await Bun.sleep(20);
  return await readFile(file, "utf8");
}

test("band-link --open tunnels the link through Rex when another device shows the pane", async () => {
  const { path, calls } = await fakePrograms({ transport: "tailscale" });
  const r = await openHome({ PATH: path, REX_BLOCK: "block:b1" });
  expect(r).toMatchObject({ exit: 0, stdout: "" });
  expect(await loggedCalls(calls)).toMatch(/^rex open http:\/\/localhost:\d+\/\n$/);
});

test("band-link --open says what to check when Rex cannot open the link, without the link", async () => {
  const { path } = await fakePrograms({ transport: "tailscale", openExit: 1 });
  const r = await openHome({ PATH: path, REX_BLOCK: "block:b1" });
  expect(r.exit).toBe(0);
  expect(r.stdout).toContain("Remote Control");
  expect(r.stdout + r.stderr).not.toContain("http");
});

// On Linux every Rex pane is remote, so only macOS has a local one to open here.
test.skipIf(process.platform !== "darwin")(
  "band-link --open uses this machine's browser when its own app shows the pane",
  async () => {
    const { path, calls } = await fakePrograms({ transport: "unix" });
    await openHome({ PATH: path, REX_BLOCK: "block:b1" });
    expect(await loggedCalls(calls)).toMatch(/^browser http:\/\/caret\.localhost:\d+\/\n$/);
  },
);

test("band-link --open uses this machine's browser outside Rex", async () => {
  const { path, calls } = await fakePrograms({ transport: "tailscale" });
  await openHome({ PATH: path, REX_BLOCK: undefined });
  expect(await loggedCalls(calls)).toMatch(/^browser http:\/\/caret\.localhost:\d+\/\n$/);
});

test("caret rex-status exits 0 and prints nothing, even when the terminal lookup fails", async () => {
  const { path } = await fakePrograms({ transport: "unix" });
  await writeFile(join(stateDir(), "bin", "ps"), "#!/bin/sh\necho '1 0 nowhere'\n", {
    mode: 0o755,
  });
  for (const args of [[], ["--clear"]]) {
    const r = await drainProcess(
      Bun.spawn([process.execPath, "src/cli.ts", "rex-status", ...args], {
        env: { ...process.env, PATH: path, REX_BLOCK: "block:b1" },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    expect(r).toEqual({ exit: 0, stdout: "", stderr: "" });
  }
});
