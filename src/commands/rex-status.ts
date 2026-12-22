// `caret rex-status`: flags the Rex pane the agent runs in as waiting on a plan review, or
// clears that flag. The Claude Code mod (mod/hooks/band.tsx) runs it beside the band. It
// gates nothing, so any failure is a silent no-op, never the CLI's fatal handler, which
// would emit a deny. It skips logging and the config read: the mod runs it only for a
// band that `caret band-link` already allowed.

import { reportPlanStatus } from "@/lib/rex.ts";
import { runCommand } from "@/lib/run.ts";

export async function runRexStatusSubcommand(opts: { clear?: boolean }): Promise<void> {
  try {
    const { env, pid } = process;
    await reportPlanStatus(opts.clear ? "clear" : "waiting", {
      env,
      pid,
      run: runCommand,
      devDir: "/dev",
    });
  } catch {
    // Any failure: the pane goes unflagged.
  }
  process.exit(0);
}
