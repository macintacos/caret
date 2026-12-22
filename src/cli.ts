#!/usr/bin/env bun
// caret CLI.
//
// This file is only the composition point: it assembles the Commander tree and
// threads each subcommand's parsed options into its run function (the actions in
// src/commands/). The review orchestration core (src/review/orchestrate.ts), daemon
// takeover/lifecycle (src/daemon/lifecycle.ts), the HTTP client
// (src/daemon/client.ts), and build/commit fingerprinting (src/lib/build-id.ts) live
// in their own modules and are imported by the commands.
//
// FAIL-SAFE = DENY: shipping an unreviewed plan is the one outcome we never
// allow. Every abnormal path (bad stdin, unreachable daemon, timeout, signal,
// daemon death) emits a deny — never an allow.

import { release } from "node:os";

import type { Command } from "@commander-js/extra-typings";

import { fatalDeny } from "@/adapters/index.ts";
import { runBandLinkSubcommand } from "@/commands/band-link.ts";
import { runConvertTheme } from "@/commands/convert-theme.ts";
import { runDaemon } from "@/commands/daemon.ts";
import { runDoctorSubcommand } from "@/commands/doctor.ts";
import { installExitCode, runInstallSubcommand } from "@/commands/install/index.ts";
import { prodLauncherRoot } from "@/commands/install/launcher.ts";
import { prodServiceWatch } from "@/commands/install/service.ts";
import { runLoginLink } from "@/commands/login-link.ts";
import { runPrewarm } from "@/commands/prewarm.ts";
import { runReconcileSubcommand } from "@/commands/reconcile.ts";
import { runRedactSubcommand } from "@/commands/redact.ts";
import { runReviewSubcommand } from "@/commands/review.ts";
import { runRexStatusSubcommand } from "@/commands/rex-status.ts";
import { runServe } from "@/commands/serve.ts";
import { prodService } from "@/commands/service-target.ts";
import { runSteerSubcommand } from "@/commands/steer.ts";
import { logFile } from "@/config/paths.ts";
import { VERSION } from "@/lib/build-id.ts";
import { logError } from "@/lib/log.ts";
import { createProgram, runProgram } from "@/lib/program.ts";
import { isSupervised } from "@/service/manager.ts";
import { createMenubarAgent, menubarSupported } from "@/service/menubar-agent.ts";

// The CLI command tree (EXC-472). The daemon self-spawn vector (selfCommand)
// and runReviewSubcommand's fail-safe are independent of this layer.
function buildProgram(): Command {
  const program = createProgram("caret", "caret CLI").version(VERSION);

  program
    .command("daemon")
    .description("run the review daemon")
    .option("--ephemeral", "bind an OS-assigned port instead of the configured one")
    .action(async (opts) => {
      await runDaemon({ ephemeral: opts.ephemeral ?? false, resident: isSupervised() });
    });

  program
    .command("serve")
    .description("keep the review UI up in this terminal until Ctrl+C")
    .action(() => runServe());

  program
    .command("login-link")
    .description("print the link that logs a browser into the review UI")
    .action(() => runLoginLink());

  program
    .command("prewarm")
    .description("warm-start the daemon")
    .action(() => runPrewarm());

  program
    .command("review")
    .description("review a plan from stdin (ExitPlanMode hook)")
    .action(() => runReviewSubcommand());

  program
    .command("mcp")
    .description("serve caret's plan-review tool over MCP stdio (Claude Code plugin)")
    .action(async () => (await import("@/commands/mcp.ts")).runMcpSubcommand());

  program
    .command("reconcile")
    .description(
      "reconcile a terminal plan approval into the daemon (ExitPlanMode PostToolUse hook)",
    )
    .action(() => runReconcileSubcommand());

  program
    .command("band-link")
    .description(
      "print or open the link to a session's pending review, else caret's home page (Claude Code's band, OpenCode's /caret)",
    )
    .option("--session <id>", "the Claude Code or OpenCode session whose review to link")
    .option("--open", "open the link in a browser instead of printing it")
    .action((opts) => runBandLinkSubcommand(opts));

  program
    .command("rex-status")
    .description("flag this Rex pane as waiting on a plan review (Claude Code's band)")
    .option("--clear", "clear the flag instead")
    .action((opts) => runRexStatusSubcommand(opts));

  program
    .command("steer")
    .description(
      "steer the model to title its plan (EnterPlanMode PostToolUse / UserPromptSubmit hook)",
    )
    .action(() => runSteerSubcommand());

  program
    .command("redact")
    .description("write redacted copies of the logs")
    .action(() => runRedactSubcommand());

  program
    .command("convert-theme")
    .description("convert a VS Code color theme into a caret theme file")
    .argument("<file>", "the VS Code theme JSON to convert")
    .option("-o, --out <file>", "write the theme file here instead of to stdout")
    .action((file, opts) => runConvertTheme(file, { out: opts.out }));

  program
    .command("doctor")
    .description("diagnose this caret install")
    .option("--json", "emit the machine-readable JSON document")
    .option("--bundle", "also write a zip of the raw logs and review records, to share")
    .option("--yes", "write the bundle without asking — it holds unredacted content")
    .option("--no-color", "print without color")
    .action((opts) =>
      runDoctorSubcommand({
        json: opts.json ?? false,
        bundle: opts.bundle ?? false,
        yes: opts.yes ?? false,
        noColor: !opts.color,
      }),
    );

  program
    .command("install")
    .description(
      "install caret into a coding agent, plus the rumdl plan formatter, and choose whether the review UI runs as a service and, on macOS, whether caret shows in the menu bar",
    )
    .option(
      "--uninstall",
      "remove caret from every agent on this machine, with its service and menubar app, instead of installing",
    )
    .option("--dry-run", "print what would change without writing")
    .option(
      "--refresh",
      "take the published caret in every target without asking — clears OpenCode's cached copy, or bumps a pinned entry (Claude Code always takes an update) — and cycles caret's service onto the newest caret installed, this one included",
    )
    .option(
      "--from-local",
      "dev loop: install the built caret checkout this binary runs from, then hand it the daemon",
    )
    .option("--no-color", "print without color")
    .action(async (opts) => {
      const outcome = await runInstallSubcommand(
        {
          uninstall: opts.uninstall ?? false,
          dryRun: opts.dryRun ?? false,
          refresh: opts.refresh ?? false,
          fromLocal: opts.fromLocal ?? false,
          noColor: !opts.color,
        },
        {
          service: prodService,
          watch: prodServiceWatch(),
          launcherRoot: prodLauncherRoot,
          menubar: menubarSupported(process.platform, release()) ? createMenubarAgent() : undefined,
        },
      );
      // The command reports every problem itself; this is the only place one becomes an
      // exit code.
      process.exitCode = installExitCode(outcome);
    });

  return program;
}

if (import.meta.main) {
  // KEEP the guard: the command modules and cores are imported by the test
  // suites for their internal functions; the parse must run only when this file
  // is the entrypoint, never on import (it would parse the test runner's argv and
  // exit 1, killing tests).
  runProgram(buildProgram(), (err) => {
    // Last-resort fail-safe for the review path; harmless noise elsewhere.
    // fatalDeny resolves the active adapter and renders its deny, degrading to a
    // dependency-free deny line if selection or rendering throws — so the
    // truly-fatal path always ships a deny rather than emitting nothing.
    logError("fatal", "unexpected", err);
    const reason = `caret: fatal ${err} — denying to fail safe. See ${logFile()}.`;
    process.stdout.write(`${fatalDeny(reason)}\n`);
    process.exit(0);
  });
}
