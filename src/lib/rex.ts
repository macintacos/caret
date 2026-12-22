// Rex terminal integration. A Rex pane can be on screen on another device while the agent
// runs here, where neither a browser this machine opens nor its loopback address reaches
// the reader. This module says whether the pane is remote, spells caret's link the way Rex
// tunnels it, and reports a waiting plan as the pane's program status, which Rex turns into
// tab badges and notifications. Opportunistic throughout, like cmux.ts: inert outside Rex.

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { VANITY_HOST } from "@/config/constants.ts";
import type { CommandResult } from "@/lib/run.ts";

type Env = Record<string, string | undefined>;
type Run = (argv: string[]) => Promise<CommandResult>;

const BlockSchema = z.object({ block: z.object({ owner: z.string().nullish() }) });
const ClientSchema = z.object({
  client: z.object({ principal: z.object({ transport: z.string() }) }),
});

/** What `rex <args> --json` answered, or undefined when it failed or answered otherwise. */
async function askRex<T>(run: Run, schema: z.ZodType<T>, args: string[]): Promise<T | undefined> {
  const { code, stdout } = await run(["rex", ...args, "--json"]);
  if (code !== 0) return undefined;
  try {
    return schema.parse(JSON.parse(stdout));
  } catch {
    return undefined;
  }
}

/** Whether the Rex pane this process runs in is shown on another device. Asked at each
 * press, because a pane's owner changes as the reader moves between devices. An answer
 * caret cannot read counts as this machine. */
export async function paneIsRemote(deps: {
  env: Env;
  platform: string;
  run: Run;
}): Promise<boolean> {
  const { env, platform, run } = deps;
  if (!env.REX_BLOCK) return false;
  // Rex has no app for Linux, so whoever reads a pane there is elsewhere.
  if (platform === "linux") return true;

  const pane = await askRex(run, BlockSchema, ["block", "inspect", env.REX_BLOCK]);
  const owner = pane?.block.owner;
  if (!owner) return false;

  const shown = await askRex(run, ClientSchema, ["client", "inspect", owner]);
  // ponytail: an app that reaches a Mac over ssh:// may read as unix, so as local; tell the
  // two apart by the principal's process if that turns up.
  return shown !== undefined && shown.client.principal.transport !== "unix";
}

/** `url` spelled so `rex open` tunnels it: Rex forwards `localhost` but not
 * `caret.localhost`, and any other host is an address the device may reach itself. */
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
  for (let at = pid; current; current = byPid.get(at)) {
    if (!/^\?+$/.test(current.tty)) return current.tty;
    byPid.delete(at);
    at = current.parent;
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

/** Report `status` on the Rex pane the agent runs in; does nothing outside Rex. The record
 * goes to the terminal by device path because Claude Code starts a mod's processes without
 * a controlling terminal. */
export async function reportPlanStatus(
  status: PlanStatus,
  deps: { env: Env; run: Run; pid: number; devDir: string },
): Promise<void> {
  if (!deps.env.REX_BLOCK) return;
  const { stdout } = await deps.run(["ps", "-A", "-o", "pid=,ppid=,tty="]);
  const tty = agentTty(stdout, deps.pid);
  if (!tty) return;

  const terminal = await open(join(deps.devDir, tty), constants.O_WRONLY | constants.O_NOCTTY);
  try {
    await terminal.write(statusRecord(status));
  } finally {
    await terminal.close();
  }
}
