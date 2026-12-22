import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { setupTempStateDir } from "@test/support/env.ts";
import { agentTty, paneIsRemote, reportPlanStatus, statusRecord, tunnelUrl } from "@/lib/rex.ts";
import type { CommandResult } from "@/lib/run.ts";

const BLOCK = "block:b1";
const OWNER = "client:c1";
const ok = (body: unknown): CommandResult => ({
  code: 0,
  stdout: JSON.stringify(body),
  stderr: "",
});

/** A `rex` that answers the two ownership lookups, recording each argv. The owning app
 * leaves its `info` out when `platform` is undefined, as Rex does for some clients. */
function fakeRex(owner: string | null, transport: string, platform?: string) {
  const calls: string[][] = [];
  const info = platform === undefined ? undefined : { kind: "app", platform };
  const run = async (argv: string[]): Promise<CommandResult> => {
    calls.push(argv);
    return argv[1] === "block"
      ? ok({ block: { owner } })
      : ok({ client: { info, principal: { transport } } });
  };
  return { calls, run };
}

const mac = { env: { REX_BLOCK: BLOCK }, platform: "darwin" };

// ---- paneIsRemote ----

test("a pane shown by an app over the network is remote", async () => {
  const { calls, run } = fakeRex(OWNER, "tailscale");
  expect(await paneIsRemote({ ...mac, run })).toBe(true);
  expect(calls).toEqual([
    ["rex", "block", "inspect", BLOCK, "--json", "--timeout", "4s"],
    ["rex", "client", "inspect", OWNER, "--json", "--timeout", "4s"],
  ]);
});

test("a pane shown over the unix socket is remote only when the app is on another platform", async () => {
  const cases = [
    ["darwin", "macos", false],
    ["linux", "linux", false],
    ["linux", "macos", true],
    ["darwin", "linux", true],
    ["darwin", undefined, false],
    ["linux", undefined, false],
  ] as const;
  for (const [platform, appPlatform, remote] of cases) {
    const { run } = fakeRex(OWNER, "unix", appPlatform);
    expect([platform, appPlatform, await paneIsRemote({ ...mac, platform, run })]).toEqual([
      platform,
      appPlatform,
      remote,
    ]);
  }
});

test("a pane no app owns is remote only on Linux, whose hosts are usually headless", async () => {
  const { run } = fakeRex(null, "unix");
  expect(await paneIsRemote({ ...mac, run })).toBe(false);
  expect(await paneIsRemote({ ...mac, platform: "linux", run })).toBe(true);
});

test("outside Rex nothing is remote, and rex never runs", async () => {
  const { calls, run } = fakeRex(OWNER, "tailscale");
  expect(await paneIsRemote({ env: {}, platform: "darwin", run })).toBe(false);
  expect(calls).toEqual([]);
});

test("a failed lookup rejects with the command and its exit code, never rex's output", async () => {
  const run = async () => ({ code: 3, stdout: "secret", stderr: "secret" });
  const err = await paneIsRemote({ ...mac, run }).catch(String);
  expect(err).toContain("rex block inspect exited 3");
  expect(err).not.toContain("secret");
});

test("an unreadable lookup rejects without quoting the answer", async () => {
  for (const stdout of ["secret", '{"block":"secret"}']) {
    const run = async () => ({ code: 0, stdout, stderr: "" });
    const err = await paneIsRemote({ ...mac, run }).catch(String);
    expect(err).toContain("rex block inspect");
    expect(err).not.toContain("secret");
  }
});

// ---- tunnelUrl ----

test("tunnelUrl names localhost, which Rex forwards, and keeps the rest", () => {
  expect(tunnelUrl("http://caret.localhost:42718/?review=r1&token=t")).toBe(
    "http://localhost:42718/?review=r1&token=t",
  );
});

test("tunnelUrl passes any other host through unchanged", () => {
  expect(tunnelUrl("http://192.168.1.5:42718/?review=r1")).toBe(
    "http://192.168.1.5:42718/?review=r1",
  );
});

// ---- agentTty ----

const PS =
  "    1     0 ??\n  100     1 ttys009\n  200   100 ttys009\n  300   200 ??\n  400   300 ??\n";

test("agentTty finds the nearest ancestor's terminal", () => {
  expect(agentTty(PS, 400)).toBe("ttys009");
});

test("agentTty reads Linux's single ? as no terminal", () => {
  expect(agentTty("100 1 pts/3\n200 100 ?\n", 200)).toBe("pts/3");
});

test("agentTty finds nothing for a process whose ancestors have no terminal", () => {
  expect(agentTty("300 1 ??\n400 300 ??\n", 400)).toBeUndefined();
  expect(agentTty("", 400)).toBeUndefined();
});

test("agentTty stops at a parent cycle", () => {
  expect(agentTty("300 400 ??\n400 300 ??\n", 400)).toBeUndefined();
});

// ---- the status record ----

test("the waiting record is a blocked permission under caret's own id, with a message", () => {
  const record = statusRecord("waiting");
  expect([record.slice(0, 7), record.slice(-2)]).toEqual(["\x1b]7501;", "\x1b\\"]);
  const body = record.slice(7, -2);
  const pairs = Object.fromEntries(body.split(":").map((p) => p.split(/=(.*)/s).slice(0, 2)));
  expect(pairs).toMatchObject({ state: "blocked", kind: "permission", id: "caret" });
  expect(atob(pairs.msg)).toBe("Plan ready for review");
});

test("the clear record names only caret's id, so the agent's own status stays", () => {
  expect(statusRecord("clear")).toBe("\x1b]7501;state=clear:id=caret\x1b\\");
});

test("both records fit the 100-byte chunk a macOS terminal takes in one piece", () => {
  expect(statusRecord("waiting").length).toBeLessThan(100);
  expect(statusRecord("clear").length).toBeLessThan(100);
});

const dir = setupTempStateDir("caret-rex-");

test("reportPlanStatus writes the record to the agent's terminal", async () => {
  await writeFile(join(dir(), "ttys009"), "");
  const run = async () => ({ code: 0, stdout: PS, stderr: "" });
  await reportPlanStatus("waiting", { env: mac.env, run, pid: 400, devDir: dir() });
  expect(await readFile(join(dir(), "ttys009"), "utf8")).toBe(statusRecord("waiting"));
});

test("reportPlanStatus rejects when ps fails or no ancestor has a terminal", async () => {
  const report = (result: CommandResult) =>
    reportPlanStatus("waiting", {
      env: mac.env,
      run: async () => result,
      pid: 400,
      devDir: dir(),
    });
  await expect(report({ code: 127, stdout: "", stderr: "ENOENT" })).rejects.toThrow(
    "ps exited 127",
  );
  await expect(report({ code: 0, stdout: "400 1 ??\n", stderr: "" })).rejects.toThrow(
    "no terminal",
  );
});

test("reportPlanStatus writes nothing outside Rex", async () => {
  await writeFile(join(dir(), "ttys009"), "");
  const run = async () => ({ code: 0, stdout: PS, stderr: "" });
  await reportPlanStatus("waiting", { env: {}, run, pid: 400, devDir: dir() });
  expect(await readFile(join(dir(), "ttys009"), "utf8")).toBe("");
});
