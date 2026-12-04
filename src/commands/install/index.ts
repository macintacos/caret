// The `caret install` command: install caret into one or more coding agents. Each target
// owns its own mechanism (OpenCode: a `plugins`/`plugin` entry + command files; Claude
// Code: the `claude` plugin CLI). caret detects the agents on this machine and asks — on
// a TTY through the chooser, otherwise by installing into everything it detected (Claude
// Code when it detected nothing), so CI never hangs on a prompt. The same TTY is then
// asked whether caret keeps the review UI running and, on macOS 13 or later, whether to
// show caret in the menu bar; without one, the service and the menubar app are left as
// found. Where an earlier interactive install finished, the TTY is first offered its saved
// answers, and a finished interactive install saves its own. Every install ends by acquiring the rumdl plan formatter: it is part of a
// working caret, not a step anyone can skip or forget. `--uninstall` is machine-wide — it
// removes caret from every agent in the registry, with the service and the menubar app,
// since the residency it tears down alongside them is one per machine. Neither it nor
// `--dry-run` acquires rumdl.

import {
  type AnswersStore,
  agentAnswers,
  createAnswersStore,
  type InstallAnswers,
  installFrom,
  nextAnswers,
  planQuestions,
  type QuestionDefaults,
  type QuestionPlan,
  type RunAnswers,
} from "@/commands/install/answers.ts";
import { runInstallClaudeTarget } from "@/commands/install/claude.ts";
import {
  devMarketplaceDir,
  type LocalInstall,
  prewarmLocalBuild,
  resolveLocalCheckout,
} from "@/commands/install/local.ts";
import {
  type MenubarChoice,
  type MenubarStepDeps,
  reconcileMenubar,
  uninstallMenubar,
} from "@/commands/install/menubar.ts";
import { runInstallOpencodeTarget } from "@/commands/install/opencode.ts";
import { runInstallPiTarget } from "@/commands/install/pi.ts";
import {
  type AskedServiceChoice,
  answersSummary,
  promptForMenubar,
  promptForNewAgent,
  promptForServiceChoice,
  promptForTargets,
  promptUseRecorded,
} from "@/commands/install/prompt.ts";
import {
  reconcileService,
  type ServiceChoice,
  type ServiceStepDeps,
  uninstallService,
} from "@/commands/install/service.ts";
import {
  detectTargets,
  INSTALL_TARGET_IDS,
  type InstallTarget,
  targetLabel,
} from "@/commands/install/targets.ts";
import { createInstallUI, type InstallUI, isTerminal } from "@/commands/install/ui.ts";
import { installAnswersFile } from "@/config/paths.ts";
import { errorMessage } from "@/lib/types.ts";
import { ensureRumdl, RUMDL_VERSION } from "@/plan/rumdl.ts";

/** Injection seam for tests: override detection, the chooser, the service and
 * menubar questions, TTY-ness, each target runner, and — through ServiceStepDeps and
 * MenubarStepDeps — the supervisor and the menubar agent, to assert
 * selection and dispatch without touching a real config dir, the `claude` or `pi` CLI,
 * launchd, or a terminal. */
export interface InstallDeps extends ServiceStepDeps, MenubarStepDeps {
  /** A runner returns false to report "this target failed" (it has already said why);
   * returning nothing means it got through. */
  runOpencode?: (opts: TargetOpts, deps: { ui: InstallUI }) => unknown;
  runClaude?: (opts: TargetOpts, deps: { ui: InstallUI }) => unknown;
  runPi?: (opts: TargetOpts, deps: { ui: InstallUI }) => unknown;
  detect?: () => InstallTarget[];
  prompt?: (detected: InstallTarget[], checked: InstallTarget[]) => Promise<InstallTarget[] | null>;
  promptService?: (initial: AskedServiceChoice | undefined) => Promise<AskedServiceChoice | null>;
  promptMenubar?: (initial: boolean) => Promise<boolean | null>;
  promptUseRecorded?: () => Promise<boolean | null>;
  promptNewAgent?: (target: InstallTarget) => Promise<boolean | null>;
  answers?: AnswersStore;
  isInteractive?: () => boolean;
  /** Narrowed to what the step reports — the real `ensureRumdl` satisfies it, and a test
   * can describe an outcome without the config path it never reads. */
  ensureRumdl?: () => Promise<{ bin: string; installed: boolean }>;
  /** `--from-local` seams: which checkout is being installed, where its generated
   * marketplace goes, and the daemon hand-off. */
  resolveLocal?: (opts: { requireArtifacts: boolean }) => { repoDir: string; ref: string };
  marketplaceDir?: () => string;
  prewarm?: (repoDir: string) => Promise<void>;
  ui?: InstallUI;
}

interface TargetOpts {
  uninstall: boolean;
  dryRun: boolean;
  /** Set by `--refresh`: pre-answer the upgrade prompt a stale OpenCode raises, so a
   * non-interactive run can take the published caret without being asked. Only the
   * OpenCode target reads it — Claude Code's plugin cache is managed by Claude's own CLI,
   * so that target always updates and has no prompt to pre-answer. */
  refresh: boolean;
  /** Set by `--from-local`: install this checkout rather than the published caret. Only
   * the Claude and pi targets read it — OpenCode's command files already resolve to the
   * running binary, so installing from a local caret is local by construction. */
  local?: LocalInstall;
}

/** How an install run ended. `ok` covers every run that got through without a reported
 * failure, a chooser the user cancelled included — cancelling changes nothing and is not
 * an error. `refused` is an invocation the run would not act on at all; `failed` is one
 * that acted and stopped partway. `src/cli.ts` maps these onto exit codes. */
export type InstallOutcome = "ok" | "refused" | "failed";

/** The exit code an outcome earns. Separate from the `process.exitCode` write in
 * `src/cli.ts` so the mapping is assertable without spawning the CLI. */
export function installExitCode(outcome: InstallOutcome): number {
  return { ok: 0, refused: 2, failed: 1 }[outcome];
}

/** Run the install command: resolve the targets (the chooser or detection) and the service
 * and menubar choices (the saved answers or the questions, or the machine as found), then
 * dispatch to each target. An interactive install offers the saved answers first and saves
 * its answers once it finishes. Reports every problem through `ui` and returns how the run ended — never
 * throws, and never writes `process.exitCode` itself. */
export async function runInstallSubcommand(
  opts: {
    uninstall: boolean;
    dryRun: boolean;
    fromLocal?: boolean;
    refresh?: boolean;
    noColor?: boolean;
  },
  deps: InstallDeps = {},
): Promise<InstallOutcome> {
  const ui = deps.ui ?? (await createInstallUI({ noColorFlag: opts.noColor ?? false }));
  const verb = opts.uninstall ? "uninstall" : "install";
  ui.intro(`${verb}${opts.fromLocal ? " (local build)" : ""}${opts.dryRun ? " (dry run)" : ""}`);

  let local: LocalInstall | undefined;
  if (opts.fromLocal) {
    const resolved = resolveLocal(opts, deps, ui);
    if (resolved === null) return "refused";
    local = resolved;
  }

  const answers = deps.answers ?? createAnswersStore(installAnswersFile());
  const selection = await selectAnswers(opts, deps, answers, ui);
  if (selection === null) return "ok";
  const { targets, choice, menubarChoice } = selection;

  const runOpencode = deps.runOpencode ?? runInstallOpencodeTarget;
  const runClaude = deps.runClaude ?? runInstallClaudeTarget;
  const runPi = deps.runPi ?? runInstallPiTarget;
  const targetOpts = {
    uninstall: opts.uninstall,
    dryRun: opts.dryRun,
    refresh: opts.refresh ?? false,
    local,
  };
  for (const target of targets) {
    let ok: unknown;
    try {
      switch (target) {
        case "opencode":
          ok = await runOpencode(targetOpts, { ui });
          break;
        case "claude":
          ok = await runClaude(targetOpts, { ui });
          break;
        case "pi":
          ok = await runPi(targetOpts, { ui });
          break;
        // Exhaustive on purpose: a new registry descriptor without a runner here is a
        // type error, not a silent install into the wrong agent.
        default:
          target satisfies never;
      }
    } catch (e) {
      // A target that throws instead of reporting would otherwise escape to the CLI's
      // fail-safe handler, which renders a hook deny line — nonsense from an install.
      ui.error(`${targetLabel(target)}: ${errorMessage(e)}`);
      ok = false;
    }
    // A runner signals a reported failure by returning false; anything else (including
    // the void the OpenCode target returns) means it got through. One failure stops the
    // run: the remaining work all assumes caret is installed.
    if (ok === false) {
      ui.outro(`Stopped — ${targetLabel(target)} was not set up. Nothing further was run.`);
      return "failed";
    }
  }

  await rumdlStep(opts, deps, ui);
  // After the target runners, so --refresh's restart, and the root the step names, see the
  // agent caches those runners just updated.
  if (opts.uninstall) {
    await uninstallService({ dryRun: opts.dryRun }, deps, ui);
    await uninstallMenubar({ dryRun: opts.dryRun }, deps, ui);
  } else {
    await reconcileService(
      {
        dryRun: opts.dryRun,
        refresh: opts.refresh ?? false,
        choice,
        pinnedRoot: local?.repoDir,
      },
      deps,
      ui,
    );
    await reconcileMenubar(
      { dryRun: opts.dryRun, choice: menubarChoice, localRoot: local?.repoDir },
      deps,
      ui,
    );
  }
  if (local && !opts.dryRun) await prewarmStep(local.repoDir, deps, ui);
  if (selection.record) await saveAnswers(selection.record, answers, ui);
  ui.outro(closingLine(targets, opts, local !== undefined));
  return "ok";
}

/** Resolve the checkout `--from-local` installs, or report why it can't and return null,
 * which the caller turns into a `refused` run that installs nothing. Runs before target
 * selection so a published binary — or a checkout nobody built — never reaches a target
 * runner. */
function resolveLocal(
  opts: { uninstall: boolean; dryRun: boolean },
  deps: InstallDeps,
  ui: InstallUI,
): LocalInstall | null {
  if (opts.uninstall) {
    ui.error(
      "--from-local installs the checkout caret is running from; it has no uninstall. Run `caret install --uninstall` to remove caret from an agent.",
    );
    return null;
  }
  try {
    // A preview changes nothing, so it does not need the artifacts a real run reuses —
    // `--from-local --dry-run` stays usable in a checkout nobody has built yet.
    const { repoDir, ref } = (deps.resolveLocal ?? resolveLocalCheckout)({
      requireArtifacts: !opts.dryRun,
    });
    ui.info(`Installing the local build at ${repoDir} (${ref}).`);
    return { repoDir, marketplaceDir: (deps.marketplaceDir ?? devMarketplaceDir)() };
  } catch (e) {
    ui.error(errorMessage(e));
    return null;
  }
}

/** Warm the daemon on the freshly built binary. On a resident machine the service step has
 * already cycled onto the checkout, so this only attaches to that daemon; it is the whole
 * hand-off only where nothing is resident (run yourself, unsupported, or disabled).
 * Best-effort either way: a hiccup here leaves an otherwise-clean install standing, and
 * the next review spawns the daemon anyway. The step reports only that prewarm ran — it
 * cannot know whether the running daemon was retired or merely reused (see local.ts). */
async function prewarmStep(repoDir: string, deps: InstallDeps, ui: InstallUI): Promise<void> {
  try {
    await ui.step(
      "Prewarming the daemon on the fresh build",
      () => (deps.prewarm ?? prewarmLocalBuild)(repoDir),
      () => "Ran the fresh build's prewarm",
    );
  } catch (e) {
    ui.warn(`Could not prewarm (${errorMessage(e)}) — the next review starts the daemon.`);
  }
}

/** Acquire rumdl, the plan formatter every reviewed plan is reflowed through. Part of
 * installing caret rather than a step of its own: ensureRumdl puts the pinned version at
 * caret's own path, replacing an older binary a previous caret left there, so plans are
 * always reflowed by the rumdl caret expects. Doing it here keeps the first plan off the
 * download latency, so a failure is a warning rather than a failed install — the lazy
 * path stores the plan raw meanwhile, though a failure here also cools the daemon's own
 * acquisition down for RUMDL_RETRY_COOLDOWN_MS.
 * Uninstalls skip it (nothing is being set up), and dry-run only says it would run. */
async function rumdlStep(
  opts: { uninstall: boolean; dryRun: boolean },
  deps: InstallDeps,
  ui: InstallUI,
): Promise<void> {
  if (opts.uninstall) return;
  if (opts.dryRun) {
    ui.info("Would install the rumdl plan formatter.");
    return;
  }
  try {
    await ui.step(
      "Installing the rumdl plan formatter",
      () => (deps.ensureRumdl ?? ensureRumdl)(),
      // Name the version, not just the path: "already present" is a claim about which
      // rumdl will format your plans. `installed` is ensureRumdl's own signal, so it stays
      // honest across a fresh download, an already-pinned binary, and a CARET_RUMDL_BIN
      // override alike.
      ({ bin, installed }) =>
        `rumdl ${RUMDL_VERSION} ${installed ? "installed" : "already present"} at ${bin}`,
    );
  } catch (e) {
    ui.warn(
      `Could not install rumdl (${errorMessage(e)}) — plans are stored unformatted until it installs.`,
    );
  }
}

/** The closing line: what happened, to which agents, and the one thing each agent needs
 * the user to do next. */
function closingLine(
  targets: InstallTarget[],
  opts: { uninstall: boolean; dryRun: boolean },
  local = false,
): string {
  const names = new Intl.ListFormat("en", { type: "conjunction" }).format(targets.map(targetLabel));
  if (opts.dryRun) return `Dry run complete — nothing was changed.`;
  if (opts.uninstall) return `caret removed from ${names}.`;
  const restart = targets.includes("opencode")
    ? " Restart OpenCode once so it installs and loads the plugin."
    : "";
  // The local build lands in Claude's plugin cache at install time, so the running
  // Claude Code session keeps the previous copy until it reloads.
  const reload =
    local && targets.includes("claude")
      ? " Run /reload-plugins (or restart Claude Code) to pick it up."
      : "";
  const piReload = targets.includes("pi") ? " Run /reload in pi, or restart it." : "";
  return `caret${local ? " (local build)" : ""} is installed in ${names}.${reload}${restart}${piReload}`;
}

/** What the run acts on, and the answers to save once it finishes (absent when nobody
 * was asked). */
interface Selection {
  targets: InstallTarget[];
  choice: ServiceChoice;
  menubarChoice: MenubarChoice;
  record?: InstallAnswers;
}

/** Resolve the targets, service choice, and menubar choice. `null` means "do nothing" —
 * the user cancelled a question.
 *
 * An uninstall takes every registry target and asks nothing: residency is a single
 * machine-wide service, so removing caret from one agent while leaving it in another
 * would leave that agent's caret non-resident. The questions are skipped whenever they
 * can't be answered (no TTY) or shouldn't be asked: `--dry-run` previews the detected
 * agents instead of asking about a run that changes nothing. Only a run that asks reads
 * the recorded answers. */
async function selectAnswers(
  opts: { uninstall: boolean; dryRun: boolean },
  deps: InstallDeps,
  store: AnswersStore,
  ui: InstallUI,
): Promise<Selection | null> {
  if (opts.uninstall) {
    return { targets: [...INSTALL_TARGET_IDS], choice: "as-found", menubarChoice: "as-found" };
  }

  const detected = (deps.detect ?? detectTargets)();
  if (opts.dryRun || !(deps.isInteractive ?? isTerminal)()) {
    return { targets: unaskedTargets(detected, ui), choice: "as-found", menubarChoice: "as-found" };
  }

  const recorded = store.read();
  const menubarAvailable = deps.menubar !== undefined;
  const plan = planQuestions({ recorded, detected, menubarAvailable });
  const run = await askQuestions(plan, { detected, menubarAvailable }, deps, ui);
  if (run === null) {
    ui.cancel("Cancelled — nothing was changed.");
    return null;
  }

  const record = nextAnswers(recorded, run);
  return { ...installFrom(record, menubarAvailable), record };
}

/** Act on everything detected, defaulting to Claude Code when nothing was. Says which, so
 * a log explains the choice nobody was there to make. */
function unaskedTargets(detected: InstallTarget[], ui: InstallUI): InstallTarget[] {
  const targets: InstallTarget[] = detected.length > 0 ? detected : ["claude"];
  const names = targets.map(targetLabel).join(", ");
  ui.info(detected.length > 0 ? `Detected ${names}.` : `No agent detected — using ${names}.`);
  return targets;
}

interface AskContext {
  detected: InstallTarget[];
  menubarAvailable: boolean;
}

/** Ask what `plan` calls for: confirm a record (then only what it lacks), or the three
 * questions. `null` means the user cancelled. */
async function askQuestions(
  plan: QuestionPlan,
  ctx: AskContext,
  deps: InstallDeps,
  ui: InstallUI,
): Promise<RunAnswers | null> {
  if (plan.kind === "ask-all") return askAll(plan.defaults, undefined, ctx, deps);

  ui.note(answersSummary(plan.recorded, ctx.menubarAvailable), "Saved settings");
  const useRecorded = await (deps.promptUseRecorded ?? promptUseRecorded)();
  if (useRecorded === null) return null;
  return useRecorded ? askMissing(plan, deps) : askAll(plan.defaults, plan.recorded, ctx, deps);
}

/** After a yes: ask about each detected agent the record never answered, then the menu
 * bar question where it was never asked. */
async function askMissing(
  plan: Extract<QuestionPlan, { kind: "confirm" }>,
  deps: InstallDeps,
): Promise<RunAnswers | null> {
  const agents: RunAnswers["agents"] = {};
  for (const target of plan.missing.agents) {
    const answer = await (deps.promptNewAgent ?? promptForNewAgent)(target);
    if (answer === null) return null;
    agents[target] = answer;
  }

  if (!plan.missing.menubar) return { agents, service: plan.recorded.service };
  const menubar = await (deps.promptMenubar ?? promptForMenubar)(true);
  if (menubar === null) return null;
  return { agents, service: plan.recorded.service, menubar };
}

/** The chooser, the service question, and — where there is an app — the menubar
 * question, each opening on `defaults`. */
async function askAll(
  defaults: QuestionDefaults,
  recorded: InstallAnswers | undefined,
  { detected, menubarAvailable }: AskContext,
  deps: InstallDeps,
): Promise<RunAnswers | null> {
  const chosen = await (deps.prompt ?? promptForTargets)(detected, defaults.agents);
  if (chosen === null) return null;
  const service = await (deps.promptService ?? promptForServiceChoice)(defaults.service);
  if (service === null) return null;

  // Every agent detected, chosen, or answered before carries an answer, so an agent left
  // unchecked is not asked about again, while one installed later still is.
  const asked = [
    ...INSTALL_TARGET_IDS.filter((t) => recorded?.agents[t] !== undefined),
    ...detected,
    ...chosen,
  ];
  const agents = agentAnswers(asked, chosen);
  if (!menubarAvailable) return { agents, service };
  const menubar = await (deps.promptMenubar ?? promptForMenubar)(defaults.menubar);
  if (menubar === null) return null;
  return { agents, service, menubar };
}

/** Save the answers for the next install. A failed write must not fail an install that
 * worked, so it only warns. */
async function saveAnswers(record: InstallAnswers, store: AnswersStore, ui: InstallUI) {
  try {
    await store.write(record);
  } catch (e) {
    ui.warn(`Couldn't save your answers (${errorMessage(e)}), so the next install asks again.`);
  }
}
