// `caret rex-status`: flags the Rex pane the agent runs in as waiting on a plan review, or
// clears that flag. The Claude Code mod (mod/hooks/band.tsx) runs it beside the band. It
// gates nothing, so any failure is logged and exits 0 with no output, never the CLI's fatal
// handler, which would emit a deny. It skips the band setting: the mod runs it only for a
// band that `caret band-link` already allowed.

import { bootHookLogging } from "@/commands/boot.ts";
import { loadSettings } from "@/config/settings.ts";
import { logWarn } from "@/lib/log.ts";
import { reportPlanStatus } from "@/lib/rex.ts";
import { runCommand } from "@/lib/run.ts";

export async function runRexStatusSubcommand(opts: { clear?: boolean }): Promise<void> {
  try {
    bootHookLogging(loadSettings());
    const { env, pid } = process;
    await reportPlanStatus(opts.clear ? "clear" : "waiting", {
      env,
      pid,
      run: runCommand,
      devDir: "/dev",
    });
  } catch (err) {
    logWarn("band", "pane status not reported", { reason: String(err) });
  }
  process.exit(0);
}
