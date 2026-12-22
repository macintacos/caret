// `caret rex-status`: the waiting flag the Claude Code mod puts on the Rex pane, and its
// removal, run as the real CLI against a stand-in `ps` that names the terminal.

import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { drainProcess } from "@test/support/cli-process.ts";
import { setupTempStateDir } from "@test/support/env.ts";
import { caretLogRecords } from "@test/support/ndjson.ts";
import { statusRecord } from "@/lib/rex.ts";

const stateDir = setupTempStateDir("caret-rex-status-");

/** Run `caret rex-status` with a `ps` that puts caret itself on terminal `tty`. */
async function rexStatus(args: string[], tty: string) {
  const bin = join(stateDir(), "bin");
  await mkdir(bin, { recursive: true });
  // The script's parent is the caret process that ran it.
  await writeFile(join(bin, "ps"), `#!/bin/sh\necho "$PPID 0 ${tty}"\n`, { mode: 0o755 });

  return await drainProcess(
    Bun.spawn([process.execPath, "src/cli.ts", "rex-status", ...args], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        REX_BLOCK: "block:b1",
        CARET_CONFIG_FILE: join(stateDir(), "none.toml"),
      },
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
}

for (const [args, status] of [
  [[], "waiting"],
  [["--clear"], "clear"],
] as const) {
  test(`caret ${["rex-status", ...args].join(" ")} writes the ${status} record to the terminal`, async () => {
    const terminal = join(stateDir(), "terminal");
    await writeFile(terminal, "");
    const r = await rexStatus([...args], relative("/dev", terminal));
    expect(r).toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(await readFile(terminal, "utf8")).toBe(statusRecord(status));
  });
}

test("caret rex-status exits 0, prints nothing and logs a warning when the terminal cannot be opened", async () => {
  const r = await rexStatus([], "nowhere");
  expect(r).toEqual({ exit: 0, stdout: "", stderr: "" });
  expect(caretLogRecords()).toEqual([
    expect.objectContaining({
      level: 40,
      step: "band",
      reason: expect.stringContaining("ENOENT"),
    }),
  ]);
});
