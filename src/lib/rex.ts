// Rex terminal integration. A Rex pane can be on screen on another device while the agent
// runs here, where neither a browser this machine opens nor its loopback address reaches
// the reader. This module says whether the pane is remote, spells caret's link the way Rex
// tunnels it, and reports a waiting plan as the pane's program status, which Rex turns into
// tab badges and notifications. Opportunistic throughout, like cmux.ts: inert outside Rex.

import { constants } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { VANITY_HOST } from "@/config/constants.ts";
import type { CommandResult } from "@/lib/run.ts";

type Env = Record<string, string | undefined>;
type Run = (argv: string[]) => Promise<CommandResult>;

const BlockSchema = z.object({ block: z.object({ owner: z.string().nullish() }) });
const ClientSchema = z.object({
  client: z.object({
    info: z.object({ platform: z.string().nullish() }).nullish(),
    principal: z.object({ transport: z.string() }),
  }),
});

/** Run `rex` with a bound shorter than its own 10 s, so a slow server cannot hold a press. */
function runRex(run: Run, args: string[]): Promise<CommandResult> {
  return run(["rex", ...args, "--timeout", "4s"]);
}

/** What `rex <noun> <verb> <id> --json` answered. Rejects when it failed or answered
 * otherwise, with an error that never quotes rex's output. */
async function askRex<T>(
  run: Run,
  schema: z.ZodType<T>,
  [noun, verb, id]: [string, string, string],
): Promise<T> {
  const { code, stdout } = await runRex(run, [noun, verb, id, "--json"]);
  if (code !== 0) throw new Error(`rex ${noun} ${verb} exited ${code}`);
  try {
    return schema.parse(JSON.parse(stdout));
  } catch {
    // The parser's own error can quote the answer, so it is not attached as a cause.
    throw new Error(`rex ${noun} ${verb} gave an unreadable answer`);
  }
}

/** Whether to treat a pane as remote when Rex names no app showing it: a Linux host is
 * usually headless, a Mac is not. */
export function assumeRemote(platform: string): boolean {
  return platform === "linux";
}

export interface PaneIsRemoteDeps {
  env: Env;
  platform: string;
  run: Run;
}

/** Whether the Rex pane this process runs in is shown on another device; rejects when Rex
 * does not answer. Asked at each press, because a pane's owner changes as the reader moves
 * between devices. Not left to `rex open`, which picks the same device: on this machine it
 * would need Remote Control, and would open another origin than `caret.localhost`. */
export async function paneIsRemote(deps: PaneIsRemoteDeps): Promise<boolean> {
  const { env, platform, run } = deps;
  if (!env.REX_BLOCK) return false;

  const pane = await askRex(run, BlockSchema, ["block", "inspect", env.REX_BLOCK]);
  const owner = pane.block.owner;
  if (!owner) return assumeRemote(platform);

  const { client } = await askRex(run, ClientSchema, ["client", "inspect", owner]);
  const thisPlatform = platform === "darwin" ? "macos" : platform;
  const appPlatform = client.info?.platform ?? thisPlatform;
  // ponytail: an app of this same platform that connects over ssh:// may read as unix, so as
  // local; tell the two apart by the principal's process if that turns up.
  return client.principal.transport !== "unix" || appPlatform !== thisPlatform;
}

/** Open `url` on the device showing this pane; the result's stderr can quote the link. */
export function openOnDevice(run: Run, url: string): Promise<CommandResult> {
  return runRex(run, ["open", tunnelUrl(url)]);
}

/** `url` spelled so `rex open` tunnels it: Rex forwards `localhost` but not
 * `caret.localhost`; any other host passes through unchanged. */
export function tunnelUrl(url: string): string {
  const u = new URL(url);
  if (u.hostname === VANITY_HOST) u.hostname = "localhost";
  return u.href;
}

/** The terminal of `pid` or its nearest ancestor that has one, from
 * `ps -A -o pid=,ppid=,tty=` output, where `?` or `??` means none. */
export function agentTty(processes: string, pid: number): string | undefined {
  const byPid = new Map<number, { parent: number; tty: string }>();
  for (const row of processes.split("\n")) {
    const [child, parent, tty] = row.trim().split(/\s+/);
    if (tty) byPid.set(Number(child), { parent: Number(parent), tty });
  }

  let current = byPid.get(pid);
  // Deleting each visited pid ends the walk on a cycle, which a racing ps can print.
  for (let currentPid = pid; current; current = byPid.get(currentPid)) {
    if (!/^\?+$/.test(current.tty)) return current.tty;
    byPid.delete(currentPid);
    currentPid = current.parent;
  }
  return undefined;
}

export type PlanStatus = "waiting" | "clear";

/** The OSC 7501 program status record for `status`, under an id of caret's own so the
 * agent's root record stands. Keep it under 100 bytes: macOS takes terminal output in
 * chunks of that size, and the agent's own output can land between two of them. */
export function statusRecord(status: PlanStatus): string {
  const body =
    status === "waiting"
      ? `state=blocked:kind=permission:id=caret:msg=${btoa("Plan ready for review")}`
      : "state=clear:id=caret";
  return `\x1b]7501;${body}\x1b\\`;
}

export interface ReportPlanStatusDeps {
  env: Env;
  run: Run;
  pid: number;
  devDir: string;
}

/** Report `status` on the Rex pane the agent runs in; does nothing outside Rex, and rejects
 * when the pane's terminal cannot be found or written. The record goes to the terminal by
 * device path because Claude Code starts a mod's processes without a controlling terminal. */
export async function reportPlanStatus(
  status: PlanStatus,
  deps: ReportPlanStatusDeps,
): Promise<void> {
  if (!deps.env.REX_BLOCK) return;

  const { code, stdout } = await deps.run(["ps", "-A", "-o", "pid=,ppid=,tty="]);
  if (code !== 0) throw new Error(`ps exited ${code}`);
  const tty = agentTty(stdout, deps.pid);
  if (!tty) throw new Error("no terminal above this process");

  const flag = constants.O_WRONLY | constants.O_NOCTTY;
  await writeFile(join(deps.devDir, tty), statusRecord(status), { flag });
}
