// The `caret install` orchestrator: the selection policy (chooser on a TTY, detected
// agents otherwise) and dispatch to the injected target runners.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { manifest, rootAt, runnableRoot } from "@test/support/caret-root.ts";
import { setupTempConfigFile, setupTempStateDir, withEnv } from "@test/support/env.ts";
import { fakeLaunchctl } from "@test/support/launchctl.ts";
import { fakeServiceTarget } from "@test/support/service-manager.ts";
import type { AnswersStore, InstallAnswers } from "@/commands/install/answers.ts";
import {
  type InstallDeps,
  installExitCode,
  runInstallSubcommand,
} from "@/commands/install/index.ts";
import { installLauncher, prodLauncherRoot } from "@/commands/install/launcher.ts";
import { answersSummary } from "@/commands/install/prompt.ts";
import { INSTALL_TARGET_IDS, type InstallTarget } from "@/commands/install/targets.ts";
import { recordingUI, silentUI } from "@/commands/install/ui.ts";
import { ownedRootsDir, stateDir } from "@/config/paths.ts";
import { RUMDL_VERSION } from "@/plan/rumdl.ts";
import { createMenubarAgent, MENUBAR_LABEL } from "@/service/menubar-agent.ts";

/** Keep a test off the real rumdl download: without this seam the command falls through
 * to the production acquisition, which reaches the network and writes to the state dir. */
const noRumdl = async () => ({ bin: "/tmp/rumdl", installed: false });

// An interactive run with no injected answers store reads and writes this per-test dir.
setupTempStateDir("caret-install-index-");

/** The resolved local checkout every `--from-local` case installs from, sharing one ref. */
const resolvedCheckout = () => ({ repoDir: "/checkout", ref: "ref" });
const devMarketplaceDir = () => "/dev-mp";
const bothAgents = (): InstallTarget[] => ["claude", "opencode"];

/** The plain install invocation options every rumdl-step case starts from. Pair it with
 * `CLAUDE_ONLY` — without those seams a case reaches the machine's real agents and can
 * run a real installer against the developer's own config dir. */
const PLAIN_INSTALL = { uninstall: false, dryRun: false };

/** Selection seams pinning a case to Claude Code alone, so a run is driven by the test
 * rather than by whichever agents the machine running it happens to have. */
const CLAUDE_ONLY = { detect: (): InstallTarget[] => ["claude"], isInteractive: () => false };

/** Deps that just record which target ran, in order — the recording pair
 * nearly every dispatch test in this file shares. */
function recordingRunners(calls: string[]): {
  runOpencode: () => void;
  runClaude: () => void;
  runPi: () => void;
} {
  return {
    runOpencode: () => void calls.push("opencode"),
    runClaude: () => void calls.push("claude"),
    runPi: () => void calls.push("pi"),
  };
}

/** Claude-only selection with both the target run and the rumdl step recorded into
 * `calls`, so a case can assert the order the two happen in. */
function claudeThenRumdlDeps(calls: string[]) {
  return {
    ...CLAUDE_ONLY,
    ui: silentUI,
    runClaude: () => void calls.push("claude"),
    ensureRumdl: async () => {
      calls.push("rumdl");
      return { bin: "/x/rumdl", installed: false };
    },
  };
}

/** Deps shared by the two `--from-local` prewarm outcomes below — the Claude-only
 * selection seams, a resolved checkout, a no-op claude runner, and no rumdl download;
 * only `prewarm` differs. */
function fromLocalPrewarmDeps(ui: ReturnType<typeof recordingUI>, prewarm: () => Promise<void>) {
  return {
    ...CLAUDE_ONLY,
    ui,
    resolveLocal: resolvedCheckout,
    marketplaceDir: devMarketplaceDir,
    runClaude: () => {},
    ensureRumdl: noRumdl,
    prewarm,
  };
}

/** A chooser prompt that always cancels, recording whether it was ever invoked — the
 * fixture every "chooser not offered" and "chooser cancelled" case shares. */
function decliningPrompt(): { prompt: () => Promise<null>; wasPrompted: () => boolean } {
  let called = false;
  return {
    prompt: async () => {
      called = true;
      return null;
    },
    wasPrompted: () => called,
  };
}

test("every outcome maps to an exit code, and only a problem is non-zero", () => {
  expect(installExitCode("ok")).toBe(0);
  expect(installExitCode("refused")).toBe(2);
  expect(installExitCode("failed")).toBe(1);
});

test("runInstallSubcommand dispatches to each selected target with the same opts", async () => {
  const calls: string[] = [];
  await runInstallSubcommand(
    { uninstall: false, dryRun: true },
    {
      detect: () => ["opencode", "claude"],
      isInteractive: () => false,
      ui: silentUI,
      runOpencode: (o) => void calls.push(`opencode:${o.uninstall}:${o.dryRun}`),
      runClaude: (o) => void calls.push(`claude:${o.uninstall}:${o.dryRun}`),
    },
  );
  expect(calls).toEqual(["opencode:false:true", "claude:false:true"]);
});

test("--refresh reaches every target runner, and defaults to off", async () => {
  const seen: (boolean | undefined)[] = [];
  const deps = {
    ui: silentUI,
    ensureRumdl: noRumdl,
    isInteractive: () => false,
    runOpencode: (o: { refresh: boolean }) => void seen.push(o.refresh),
    runClaude: (o: { refresh: boolean }) => void seen.push(o.refresh),
  };
  await runInstallSubcommand(
    { uninstall: false, dryRun: false, refresh: true },
    { ...deps, detect: bothAgents },
  );
  await runInstallSubcommand(
    { uninstall: false, dryRun: false },
    { ...deps, detect: () => ["opencode"] },
  );
  expect(seen).toEqual([true, true, false]);
});

test("on a TTY, the chooser sees the detected agents and drives dispatch", async () => {
  const calls: string[] = [];
  let offered: InstallTarget[] = [];
  await runInstallSubcommand(
    { uninstall: false, dryRun: false },
    {
      detect: () => ["claude"],
      isInteractive: () => true,
      prompt: async (detected) => {
        offered = detected;
        return ["claude", "opencode"];
      },
      promptService: async () => "always-on",
      ui: silentUI,
      ...recordingRunners(calls),
      ensureRumdl: noRumdl,
    },
  );
  expect(offered).toEqual(["claude"]);
  expect(calls).toEqual(["claude", "opencode"]);
});

test("a cancelled chooser installs nothing", async () => {
  const calls: string[] = [];
  const chooser = decliningPrompt();
  await runInstallSubcommand(
    { uninstall: false, dryRun: false },
    {
      detect: bothAgents,
      isInteractive: () => true,
      prompt: chooser.prompt,
      ui: silentUI,
      ...recordingRunners(calls),
    },
  );
  expect(chooser.wasPrompted()).toBe(true);
  expect(calls).toEqual([]);
});

test("with no TTY, every detected agent is installed without prompting", async () => {
  const calls: string[] = [];
  const chooser = decliningPrompt();
  await runInstallSubcommand(
    { uninstall: false, dryRun: false },
    {
      detect: bothAgents,
      isInteractive: () => false,
      prompt: chooser.prompt,
      ui: silentUI,
      ...recordingRunners(calls),
      ensureRumdl: noRumdl,
    },
  );
  expect(chooser.wasPrompted()).toBe(false);
  expect(calls).toEqual(["claude", "opencode"]);
});

test("with no TTY and no agent detected, it falls back to Claude Code", async () => {
  const calls: string[] = [];
  await runInstallSubcommand(
    { uninstall: false, dryRun: false },
    {
      detect: () => [],
      isInteractive: () => false,
      prompt: async () => null,
      ui: silentUI,
      ...recordingRunners(calls),
      ensureRumdl: noRumdl,
    },
  );
  expect(calls).toEqual(["claude"]);
});

test("--uninstall removes caret from every agent in the registry, without asking", async () => {
  const calls: string[] = [];
  const chooser = decliningPrompt();
  await runInstallSubcommand(
    { uninstall: true, dryRun: false },
    {
      // A TTY with one agent detected: neither fact may narrow what an uninstall removes.
      detect: () => ["claude"],
      isInteractive: () => true,
      prompt: chooser.prompt,
      promptService: chooser.prompt,
      ui: silentUI,
      runOpencode: (o) => void calls.push(`opencode:${o.uninstall}`),
      runClaude: (o) => void calls.push(`claude:${o.uninstall}`),
      runPi: (o) => void calls.push(`pi:${o.uninstall}`),
    },
  );
  expect(chooser.wasPrompted()).toBe(false);
  expect(calls).toEqual(INSTALL_TARGET_IDS.map((id) => `${id}:true`));
});

test("installing ensures rumdl once, after the targets", async () => {
  const calls: string[] = [];
  await runInstallSubcommand(PLAIN_INSTALL, claudeThenRumdlDeps(calls));
  expect(calls).toEqual(["claude", "rumdl"]);
});

test("the service is registered after the targets, so a refresh cycles the new build", async () => {
  const calls: string[] = [];
  await runInstallSubcommand(PLAIN_INSTALL, {
    ...claudeThenRumdlDeps(calls),
    service: fakeServiceTarget({ calls, status: { installed: true } }).target,
    installLauncher: () => ({ unpinned: false }),
  });
  expect(calls).toEqual(["claude", "rumdl", "install"]);
});

test("on a TTY, the service question follows the targets and its answer reaches the service", async () => {
  const calls: string[] = [];
  await runInstallSubcommand(PLAIN_INSTALL, {
    ...claudeThenRumdlDeps(calls),
    isInteractive: () => true,
    prompt: async () => {
      calls.push("targets");
      return ["claude"];
    },
    promptService: async () => {
      calls.push("service");
      return "always-on";
    },
    // Nothing registered, so only the always-on answer installs one.
    service: fakeServiceTarget({ calls }).target,
    installLauncher: () => ({ unpinned: false }),
  });
  expect(calls).toEqual(["targets", "service", "claude", "rumdl", "install"]);
});

test("a cancelled service question installs nothing", async () => {
  const calls: string[] = [];
  const outcome = await runInstallSubcommand(PLAIN_INSTALL, {
    ...claudeThenRumdlDeps(calls),
    isInteractive: () => true,
    prompt: async () => ["claude"],
    promptService: async () => null,
    service: fakeServiceTarget({ calls }).target,
  });
  expect(outcome).toBe("ok");
  expect(calls).toEqual([]);
});

test("with no TTY or under --dry-run, the service question is never asked", async () => {
  const question = decliningPrompt();
  const deps = { ...CLAUDE_ONLY, ui: silentUI, runClaude: () => {}, ensureRumdl: noRumdl };
  await runInstallSubcommand(PLAIN_INSTALL, { ...deps, promptService: question.prompt });
  await runInstallSubcommand(
    { uninstall: false, dryRun: true },
    { ...deps, isInteractive: () => true, promptService: question.prompt },
  );
  expect(question.wasPrompted()).toBe(false);
});

describe("the menubar question", () => {
  setupTempConfigFile(setupTempStateDir("caret-install-index-menubar-"));

  let agents: string;
  let pkg: string;
  let launchctl: ReturnType<typeof fakeLaunchctl>;

  beforeEach(() => {
    agents = mkdtempSync(join(tmpdir(), "caret-install-index-agents-"));
    pkg = mkdtempSync(join(tmpdir(), "caret-install-index-pkg-"));
    launchctl = fakeLaunchctl();
  });

  afterEach(() => {
    rmSync(agents, { recursive: true, force: true });
    rmSync(pkg, { recursive: true, force: true });
  });

  /** A run whose menubar question is recorded into `calls`, answering `answer`. */
  function menubarDeps(calls: string[], answer: boolean | null = false) {
    return {
      ...claudeThenRumdlDeps(calls),
      ui: recordingUI(),
      isInteractive: () => true,
      prompt: async (): Promise<InstallTarget[]> => ["claude"],
      promptService: async () => {
        calls.push("service");
        return "run-yourself" as const;
      },
      promptMenubar: async () => {
        calls.push("menubar");
        return answer;
      },
      service: fakeServiceTarget({ calls }).target,
      installLauncher: () => ({ unpinned: false }),
      ...fakeMenubar(agents, pkg, launchctl),
    };
  }

  test("is asked after the service question", async () => {
    const calls: string[] = [];
    await runInstallSubcommand(PLAIN_INSTALL, menubarDeps(calls));
    expect(calls.filter((c) => c === "service" || c === "menubar")).toEqual(["service", "menubar"]);
  });

  test("is not asked without an agent, under --dry-run or --uninstall, or without a TTY", async () => {
    const calls: string[] = [];
    await runInstallSubcommand(PLAIN_INSTALL, { ...menubarDeps(calls), menubar: undefined });
    await runInstallSubcommand({ uninstall: false, dryRun: true }, menubarDeps(calls));
    await runInstallSubcommand({ uninstall: true, dryRun: false }, menubarDeps(calls));
    await runInstallSubcommand(PLAIN_INSTALL, {
      ...menubarDeps(calls),
      isInteractive: () => false,
    });
    expect(calls.includes("menubar")).toBe(false);
  });

  test("a cancelled menubar question installs nothing", async () => {
    const calls: string[] = [];
    const outcome = await runInstallSubcommand(PLAIN_INSTALL, menubarDeps(calls, null));
    expect(outcome).toBe("ok");
    expect(calls).toEqual(["service", "menubar"]);
  });

  test("a yes reaches the menubar step", async () => {
    const deps = menubarDeps([], true);
    await runInstallSubcommand(PLAIN_INSTALL, deps);
    expect(deps.ui.events.some((e) => e.startsWith("warn:No menubar app at"))).toBe(true);
  });

  test("--uninstall removes the menubar app", async () => {
    await runInstallSubcommand(
      { uninstall: true, dryRun: false },
      {
        ...menubarDeps([]),
        runOpencode: () => {},
        runPi: () => {},
      },
    );
    expect(launchctl.calls).toContainEqual(["bootout", `gui/501/${MENUBAR_LABEL}`]);
  });
});

test.each([
  ["a fresh download, naming the binary", true, "installed at"],
  ["an already-cached binary as present, not downloaded", false, "already present at"],
])("the rumdl step reports %s", async (_label, installed, phrase) => {
  const ui = recordingUI();
  await runInstallSubcommand(PLAIN_INSTALL, {
    ...CLAUDE_ONLY,
    ui,
    runClaude: () => {},
    ensureRumdl: async () => ({ bin: "/x/rumdl", installed }),
  });
  expect(ui.events).toContain(`settled:rumdl ${RUMDL_VERSION} ${phrase} /x/rumdl`);
});

test("uninstalling and --dry-run never download rumdl", async () => {
  const calls: string[] = [];
  const deps = {
    ...CLAUDE_ONLY,
    runClaude: () => {},
    runOpencode: () => {},
    runPi: () => {},
    ui: silentUI,
    ensureRumdl: async () => {
      calls.push("rumdl");
      return { bin: "/x/rumdl", installed: false };
    },
  };
  await runInstallSubcommand({ uninstall: true, dryRun: false }, deps);
  await runInstallSubcommand({ uninstall: false, dryRun: true }, deps);
  expect(calls).toEqual([]);
});

test("a failing rumdl download leaves the install successful", async () => {
  const calls: string[] = [];
  const outcome = await runInstallSubcommand(PLAIN_INSTALL, {
    ...CLAUDE_ONLY,
    ui: silentUI,
    runClaude: () => void calls.push("claude"),
    ensureRumdl: () => Promise.reject(new Error("offline")),
  });
  expect(calls).toEqual(["claude"]);
  expect(outcome).toBe("ok");
});

test("the reporter reaches the real target runners, not just the orchestrator", async () => {
  // Dry-run so the Claude target only previews (no `claude` spawn). With no runner
  // overrides this exercises production dispatch — the wiring that silently fell back
  // to the no-op UI when the reporter was passed in the runner's deps position.
  const ui = recordingUI();
  await runInstallSubcommand({ uninstall: false, dryRun: true }, { ...CLAUDE_ONLY, ui });
  expect(ui.events).toContain("note:Claude Code — would run");
});

test("--from-local hands every target the resolved checkout and prewarms once, last", async () => {
  const calls: string[] = [];
  let handed: unknown;
  await runInstallSubcommand(
    { uninstall: false, dryRun: false, fromLocal: true },
    {
      ...CLAUDE_ONLY,
      ui: silentUI,
      resolveLocal: () => ({ repoDir: "/checkout", ref: "v0.7.2-dirty" }),
      marketplaceDir: devMarketplaceDir,
      runClaude: (o) => {
        calls.push("claude");
        handed = o.local;
      },
      ensureRumdl: async () => {
        calls.push("rumdl");
        return { bin: "/x/rumdl", installed: false };
      },
      prewarm: async () => void calls.push("prewarm"),
    },
  );
  expect(handed).toEqual({ repoDir: "/checkout", marketplaceDir: "/dev-mp" });
  expect(calls).toEqual(["claude", "rumdl", "prewarm"]);
});

test("without --from-local nothing prewarms and no target sees a checkout", async () => {
  const calls: string[] = [];
  let handed: unknown = "untouched";
  await runInstallSubcommand(PLAIN_INSTALL, {
    ...CLAUDE_ONLY,
    ui: silentUI,
    runClaude: (o) => {
      handed = o.local;
    },
    ensureRumdl: noRumdl,
    prewarm: async () => void calls.push("prewarm"),
  });
  expect(handed).toBeUndefined();
  expect(calls).toEqual([]);
});

test("--from-local outside a built checkout installs nothing and is refused", async () => {
  const calls: string[] = [];
  const ui = recordingUI();
  const outcome = await runInstallSubcommand(
    { uninstall: false, dryRun: false, fromLocal: true },
    {
      ui,
      resolveLocal: () => {
        throw new Error("run `mise run build` first");
      },
      runClaude: () => void calls.push("claude"),
      ensureRumdl: noRumdl,
      prewarm: async () => void calls.push("prewarm"),
    },
  );
  expect(calls).toEqual([]);
  expect(outcome).toBe("refused");
  expect(ui.events.some((e) => e.includes("mise run build"))).toBe(true);
});

test("--from-local --uninstall is refused: local mode only installs", async () => {
  const calls: string[] = [];
  const outcome = await runInstallSubcommand(
    { uninstall: true, dryRun: false, fromLocal: true },
    {
      ui: silentUI,
      resolveLocal: resolvedCheckout,
      runClaude: () => void calls.push("claude"),
    },
  );
  expect(calls).toEqual([]);
  expect(outcome).toBe("refused");
});

test("--from-local --dry-run previews without prewarming", async () => {
  const calls: string[] = [];
  await runInstallSubcommand(
    { uninstall: false, dryRun: true, fromLocal: true },
    {
      ...CLAUDE_ONLY,
      ui: silentUI,
      resolveLocal: resolvedCheckout,
      marketplaceDir: devMarketplaceDir,
      runClaude: () => void calls.push("claude"),
      prewarm: async () => void calls.push("prewarm"),
    },
  );
  expect(calls).toEqual(["claude"]);
});

test("--from-local hands the checkout to the service step as its pinned root", async () => {
  let pinnedRoot: string | undefined;
  const dir = await mkdtemp(join(tmpdir(), "caret-install-index-"));
  await withEnv({ CARET_CONFIG_FILE: join(dir, "config.toml"), XDG_STATE_HOME: dir }, () =>
    runInstallSubcommand(
      { uninstall: false, dryRun: false, fromLocal: true },
      {
        ...fromLocalPrewarmDeps(recordingUI(), async () => {}),
        service: fakeServiceTarget({ status: { installed: true } }).target,
        installLauncher: (deps) => {
          pinnedRoot = deps.pinnedRoot;
          return { unpinned: false };
        },
      },
    ),
  );
  expect(pinnedRoot).toBe("/checkout");
});

test("the prewarm step reports that prewarm ran, not that the daemon was swapped", async () => {
  // prewarm retires a retireable daemon but reuses a legacy one, and can't report which
  // happened — so the step must not claim the fresh build is now serving.
  const ui = recordingUI();
  await runInstallSubcommand(
    { uninstall: false, dryRun: false, fromLocal: true },
    fromLocalPrewarmDeps(ui, async () => {}),
  );
  expect(ui.events).toContain("settled:Ran the fresh build's prewarm");
});

test("an install into pi closes by asking for a pi /reload", async () => {
  const ui = recordingUI();
  await runInstallSubcommand(PLAIN_INSTALL, {
    detect: () => ["pi"],
    isInteractive: () => false,
    ui,
    ...recordingRunners([]),
    ensureRumdl: noRumdl,
  });
  expect(ui.events).toContain("outro:caret is installed in pi. Run /reload in pi, or restart it.");
});

test("an uninstall names all three agents as a list", async () => {
  const ui = recordingUI();
  await runInstallSubcommand({ uninstall: true, dryRun: false }, { ui, ...recordingRunners([]) });
  expect(ui.events).toContain("outro:caret removed from Claude Code, OpenCode, and pi.");
});

test("a failing pi target stops the run", async () => {
  const ui = recordingUI();
  const outcome = await runInstallSubcommand(PLAIN_INSTALL, {
    detect: () => ["pi"],
    isInteractive: () => false,
    ui,
    ...recordingRunners([]),
    runPi: () => false,
    ensureRumdl: noRumdl,
  });
  expect(outcome).toBe("failed");
  expect(ui.events).toContain("outro:Stopped — pi was not set up. Nothing further was run.");
});

test("a dry run closes by saying nothing was changed", async () => {
  const ui = recordingUI();
  await runInstallSubcommand({ uninstall: false, dryRun: true }, { ...CLAUDE_ONLY, ui });
  expect(ui.events).toContain("outro:Dry run complete — nothing was changed.");
});

test("a target that reports failure exits non-zero and never claims caret was installed", async () => {
  // A green `mise run build --install` over a dev loop that installed nothing is what
  // this pins against: the exit code is the task's exit code.
  const calls: string[] = [];
  const ui = recordingUI();
  const outcome = await runInstallSubcommand(
    { uninstall: false, dryRun: false, fromLocal: true },
    {
      ...CLAUDE_ONLY,
      ui,
      resolveLocal: resolvedCheckout,
      marketplaceDir: devMarketplaceDir,
      runClaude: () => false,
      ensureRumdl: async () => {
        calls.push("rumdl");
        return { bin: "/x/rumdl", installed: false };
      },
      prewarm: async () => void calls.push("prewarm"),
    },
  );
  expect(outcome).toBe("failed");
  expect(ui.events.some((e) => e.startsWith("outro:caret"))).toBe(false);
  // Nothing downstream runs: the build never landed, so there is nothing to warm.
  expect(calls).toEqual([]);
});

test("a throwing target is reported and fails the run rather than escaping the command", async () => {
  // An escaping throw reaches the CLI's fail-safe handler, which prints a hook deny line
  // and exits 0 — nonsense from an install command.
  const ui = recordingUI();
  const outcome = await runInstallSubcommand(PLAIN_INSTALL, {
    ...CLAUDE_ONLY,
    ui,
    runClaude: () => {
      throw new Error("EACCES");
    },
    ensureRumdl: noRumdl,
  });
  expect(outcome).toBe("failed");
  expect(ui.events.some((e) => e.includes("EACCES"))).toBe(true);
});

test("--from-local --dry-run previews from a checkout that was never built", async () => {
  // The artifact guard is what makes a real run fail early; a preview changes nothing, so
  // it must still render (docs/DEVELOPMENT.md points readers at exactly this command).
  let askedFor: boolean | undefined;
  await runInstallSubcommand(
    { uninstall: false, dryRun: true, fromLocal: true },
    {
      ...CLAUDE_ONLY,
      ui: silentUI,
      resolveLocal: (opts) => {
        askedFor = opts?.requireArtifacts;
        return resolvedCheckout();
      },
      marketplaceDir: devMarketplaceDir,
      runClaude: () => {},
    },
  );
  expect(askedFor).toBe(false);
});

test("a failing prewarm still leaves the install successful", async () => {
  const ui = recordingUI();
  const outcome = await runInstallSubcommand(
    { uninstall: false, dryRun: false, fromLocal: true },
    fromLocalPrewarmDeps(ui, () => Promise.reject(new Error("daemon busy"))),
  );
  expect(outcome).toBe("ok");
  expect(ui.events.some((e) => e.startsWith("outro:"))).toBe(true);
});

test("--dry-run previews the detected agents instead of prompting", async () => {
  const calls: string[] = [];
  const chooser = decliningPrompt();
  await runInstallSubcommand(
    { uninstall: false, dryRun: true },
    {
      detect: () => ["opencode"],
      isInteractive: () => true,
      prompt: chooser.prompt,
      ui: silentUI,
      ...recordingRunners(calls),
    },
  );
  expect(chooser.wasPrompted()).toBe(false);
  expect(calls).toEqual(["opencode"]);
});

test("--refresh leaves the service a root at the installing caret that outlives the install", async () => {
  const stateHome = await mkdtemp(join(tmpdir(), "caret-install-index-"));
  const claudeDir = await mkdtemp(join(tmpdir(), "caret-install-claude-"));
  runnableRoot(join(claudeDir, "plugins/cache/caret/caret/1.0.2"), manifest("1.0.2"));
  const installing = rootAt("1.1.0");
  const launcherSource = join(stateHome, "caret-launcher");
  await Bun.write(launcherSource, "#!/usr/bin/env bash\n");
  const env = {
    XDG_STATE_HOME: stateHome,
    CARET_CONFIG_FILE: join(stateHome, "config.toml"),
    CLAUDE_CONFIG_DIR: claudeDir,
    XDG_CACHE_HOME: await mkdtemp(join(tmpdir(), "caret-install-cache-")),
    HOME: await mkdtemp(join(tmpdir(), "caret-install-home-")),
  };
  const install = (refresh: boolean) => {
    const service = fakeServiceTarget({ status: { installed: true } });
    const ui = recordingUI();
    return runInstallSubcommand(
      { ...PLAIN_INSTALL, refresh },
      {
        ...CLAUDE_ONLY,
        ...recordingRunners([]),
        ui,
        ensureRumdl: noRumdl,
        service: service.target,
        installLauncher: (d) =>
          installLauncher({
            ...d,
            source: () => launcherSource,
            bunPath: "/opt/bun/bin/bun",
            ownedRoot: () => ({ root: installing, version: "1.1.0" }),
          }),
        launcherRoot: prodLauncherRoot,
      },
    ).then(() => ({ calls: service.calls, transcript: ui.events.join("\n") }));
  };

  await withEnv(env, async () => {
    const { calls, transcript } = await install(true);
    expect(transcript).toContain("1.1.0");
    expect(transcript).not.toContain("1.0.2");
    expect(calls).toContain("restart");

    await rm(installing, { recursive: true, force: true });
    await install(false);
    expect(existsSync(join(ownedRootsDir(), "1.1.0"))).toBe(true);
    expect(prodLauncherRoot()?.version).toBe("1.1.0");
  });
});

describe("recorded answers", () => {
  const DETECTED: InstallTarget[] = ["claude", "opencode"];
  const RECORD: InstallAnswers = {
    agents: { claude: true, opencode: false },
    service: "run-yourself",
  };

  /** An in-memory record, logging every read and write into `calls`. */
  function memoryStore(calls: string[], record?: InstallAnswers) {
    const written: InstallAnswers[] = [];
    const store: AnswersStore = {
      read: () => {
        calls.push("read");
        return record;
      },
      write: async (a) => {
        calls.push("write");
        written.push(a);
      },
    };
    return { store, written };
  }

  let agentsDir: string;
  let pkgDir: string;

  beforeEach(() => {
    agentsDir = mkdtempSync(join(tmpdir(), "caret-install-answers-agents-"));
    pkgDir = mkdtempSync(join(tmpdir(), "caret-install-answers-pkg-"));
  });

  afterEach(() => {
    rmSync(agentsDir, { recursive: true, force: true });
    rmSync(pkgDir, { recursive: true, force: true });
  });

  const withMenubar = () => fakeMenubar(agentsDir, pkgDir);

  /** A TTY run, without a menubar app, whose every question, runner, and service call is
   * recorded into `calls`. Prompt entries carry their arguments; every question answers
   * yes, the chooser `claude`, the service "always-on". */
  function askedDeps(calls: string[], record?: InstallAnswers) {
    const { store, written } = memoryStore(calls, record);
    const notes: string[] = [];
    const cancels: string[] = [];
    const warns: string[] = [];
    const deps: InstallDeps = {
      ...recordingRunners(calls),
      detect: () => [...DETECTED],
      isInteractive: () => true,
      ensureRumdl: noRumdl,
      service: fakeServiceTarget({ calls }).target,
      installLauncher: () => ({ unpinned: false }),
      answers: store,
      ui: {
        ...silentUI,
        note: (body) => void notes.push(body),
        cancel: (m) => void cancels.push(m),
        warn: (m) => void warns.push(m),
      },
      prompt: async (detected, checked) => {
        calls.push(`prompt:${detected}|${checked}`);
        return ["claude"];
      },
      promptService: async (initial) => {
        calls.push(`service:${initial}`);
        return "always-on";
      },
      promptMenubar: async (initial) => {
        calls.push(`menubar:${initial}`);
        return true;
      },
      promptUseRecorded: async () => {
        calls.push("use");
        return true;
      },
      promptNewAgent: async (t) => {
        calls.push(`new:${t}`);
        return true;
      },
    };
    return { deps, written, notes, cancels, warns };
  }

  const runnersOnly = (calls: string[]) =>
    calls.filter((c) => INSTALL_TARGET_IDS.includes(c as InstallTarget));

  test("with no record, the three questions open on today's defaults and the answers are saved", async () => {
    const calls: string[] = [];
    const { deps, written } = askedDeps(calls);
    expect(await runInstallSubcommand(PLAIN_INSTALL, { ...deps, ...withMenubar() })).toBe("ok");
    expect(calls).toContain("prompt:claude,opencode|claude,opencode");
    expect(calls).toContain("service:undefined");
    expect(calls).toContain("menubar:true");
    expect(written).toEqual([
      { agents: { claude: true, opencode: false }, service: "always-on", menubar: true },
    ]);
  });

  test("a record is summarised and confirmed instead of the three questions", async () => {
    const calls: string[] = [];
    const { deps, notes } = askedDeps(calls, {
      ...RECORD,
      agents: { claude: true, opencode: true },
    });
    await runInstallSubcommand(PLAIN_INSTALL, deps);
    expect(notes).toEqual([
      answersSummary({ ...RECORD, agents: { claude: true, opencode: true } }, false),
    ]);
    expect(calls).toContain("use");
    expect(calls.some((c) => /^(prompt|service|menubar):/.test(c))).toBe(false);
  });

  test("a yes installs into a recorded agent detection no longer finds", async () => {
    const calls: string[] = [];
    const { deps } = askedDeps(calls, {
      ...RECORD,
      agents: { claude: true, opencode: false, pi: true },
    });
    await runInstallSubcommand(PLAIN_INSTALL, deps);
    expect(runnersOnly(calls)).toEqual(["claude", "pi"]);
  });

  test("a yes runs the same install as answering the three questions with the record", async () => {
    const record: InstallAnswers = {
      agents: { claude: true, opencode: true },
      service: "always-on",
    };
    const asked: string[] = [];
    const a = askedDeps(asked);
    await runInstallSubcommand(PLAIN_INSTALL, {
      ...a.deps,
      prompt: async () => ["opencode", "claude"],
    });
    const confirmed: string[] = [];
    await runInstallSubcommand(PLAIN_INSTALL, askedDeps(confirmed, record).deps);
    const strip = (c: string[]) => c.filter((x) => !x.includes(":") && x !== "use" && x !== "read");
    expect(strip(confirmed)).toEqual(strip(asked));
    expect(a.written).toEqual([record]);
  });

  test("a yes asks only about a detected agent the record lacks, and saves that answer", async () => {
    const calls: string[] = [];
    const { deps, written } = askedDeps(calls, { agents: { claude: true }, service: "always-on" });
    await runInstallSubcommand(PLAIN_INSTALL, deps);
    expect(calls.filter((c) => c.startsWith("new:"))).toEqual(["new:opencode"]);
    expect(runnersOnly(calls)).toEqual(["claude", "opencode"]);
    expect(written).toEqual([{ agents: { claude: true, opencode: true }, service: "always-on" }]);
  });

  test("a yes neither asks about nor installs an agent recorded as declined", async () => {
    const calls: string[] = [];
    const { deps } = askedDeps(calls, RECORD);
    await runInstallSubcommand(PLAIN_INSTALL, deps);
    expect(calls.some((c) => c.startsWith("new:"))).toBe(false);
    expect(runnersOnly(calls)).toEqual(["claude"]);
  });

  test("a yes asks the menubar question the record never answered", async () => {
    const calls: string[] = [];
    const { deps, notes } = askedDeps(calls, RECORD);
    await runInstallSubcommand(PLAIN_INSTALL, { ...deps, ...withMenubar() });
    expect(calls).toContain("menubar:true");
    expect(notes[0]).toBe(answersSummary(RECORD, true));
  });

  test("a yes to the menu bar question after a yes saves it and reaches the menubar step", async () => {
    const { deps, written, warns } = askedDeps([], RECORD);
    await runInstallSubcommand(PLAIN_INSTALL, { ...deps, ...withMenubar() });
    expect(written[0]?.menubar).toBe(true);
    expect(warns.some((w) => w.startsWith("No menubar app at"))).toBe(true);
  });

  test("without a menubar app, the summary has no menu bar line and nothing asks about it", async () => {
    const calls: string[] = [];
    const record = { ...RECORD, menubar: true };
    const { deps, notes } = askedDeps(calls, record);
    await runInstallSubcommand(PLAIN_INSTALL, deps);
    expect(notes[0]).not.toContain("Menu bar");
    expect(calls.some((c) => c.startsWith("menubar:"))).toBe(false);
  });

  test("a no asks the three questions opening on the record, and saves the new answers", async () => {
    const record: InstallAnswers = {
      agents: { opencode: true, pi: false },
      service: "run-yourself",
      menubar: false,
    };
    const calls: string[] = [];
    const { deps, written } = askedDeps(calls, record);
    await runInstallSubcommand(PLAIN_INSTALL, {
      ...deps,
      ...withMenubar(),
      promptUseRecorded: async () => false,
    });
    // claude is unanswered and detected, so it opens checked beside the recorded opencode.
    expect(calls).toContain("prompt:claude,opencode|claude,opencode");
    expect(calls).toContain("service:run-yourself");
    expect(calls).toContain("menubar:false");
    expect(written).toEqual([
      {
        agents: { claude: true, opencode: false, pi: false },
        service: "always-on",
        menubar: true,
      },
    ]);
  });

  test("a no that unchecks a recorded agent detection no longer finds skips and declines it", async () => {
    const calls: string[] = [];
    const { deps, written } = askedDeps(calls, {
      agents: { claude: true, pi: true },
      service: "always-on",
    });
    await runInstallSubcommand(PLAIN_INSTALL, {
      ...deps,
      detect: () => ["claude"],
      promptUseRecorded: async () => false,
    });
    expect(runnersOnly(calls)).toEqual(["claude"]);
    expect(written[0]?.agents).toEqual({ claude: true, pi: false });
  });

  test("--refresh with a yes refreshes every runner and restarts a kept-running service", async () => {
    const seen: boolean[] = [];
    const service = fakeServiceTarget({ status: { installed: true } });
    const { deps } = askedDeps([], {
      agents: { claude: true, opencode: true },
      service: "always-on",
    });
    await runInstallSubcommand(
      { ...PLAIN_INSTALL, refresh: true },
      {
        ...deps,
        service: service.target,
        runClaude: (o: { refresh: boolean }) => void seen.push(o.refresh),
        runOpencode: (o: { refresh: boolean }) => void seen.push(o.refresh),
      },
    );
    expect(seen).toEqual([true, true]);
    expect(service.calls).toContain("restart");
  });

  const cancelMenubar = (): InstallDeps => ({ ...withMenubar(), promptMenubar: async () => null });
  test.each<[string, InstallAnswers | undefined, () => InstallDeps]>([
    ["the confirm", RECORD, () => ({ promptUseRecorded: async () => null })],
    [
      "a new agent",
      { agents: { claude: true }, service: "always-on" },
      () => ({ promptNewAgent: async () => null }),
    ],
    ["the menubar question after a yes", RECORD, cancelMenubar],
    ["the chooser", undefined, () => ({ prompt: async () => null })],
    ["the service question", undefined, () => ({ promptService: async () => null })],
    ["the menubar question", undefined, cancelMenubar],
  ])("cancelling %s installs and saves nothing", async (_l, record, over) => {
    const calls: string[] = [];
    const { deps, cancels } = askedDeps(calls, record);
    const outcome = await runInstallSubcommand(PLAIN_INSTALL, { ...deps, ...over() });
    expect(outcome).toBe("ok");
    expect(runnersOnly(calls)).toEqual([]);
    expect(calls).not.toContain("write");
    expect(cancels).toEqual(["Cancelled — nothing was changed."]);
  });

  test("a failed runner saves nothing", async () => {
    const calls: string[] = [];
    const { deps } = askedDeps(calls, RECORD);
    const outcome = await runInstallSubcommand(PLAIN_INSTALL, { ...deps, runClaude: () => false });
    expect(outcome).toBe("failed");
    expect(calls).not.toContain("write");
  });

  test("--dry-run, non-interactive, and --uninstall runs never read or write the record", async () => {
    const touched: string[] = [];
    const answers: AnswersStore = {
      read: () => {
        throw new Error("read");
      },
      write: async () => void touched.push("write"),
    };
    const { deps } = askedDeps([], RECORD);
    const base = { ...deps, answers, runPi: () => {} };
    await runInstallSubcommand({ uninstall: false, dryRun: true }, base);
    await runInstallSubcommand(PLAIN_INSTALL, { ...base, isInteractive: () => false });
    await runInstallSubcommand({ uninstall: true, dryRun: false }, base);
    expect(touched).toEqual([]);
  });

  test("a write that fails warns and leaves the install ok", async () => {
    const ui = recordingUI();
    const { deps } = askedDeps([], RECORD);
    const outcome = await runInstallSubcommand(PLAIN_INSTALL, {
      ...deps,
      ui,
      answers: { read: () => RECORD, write: () => Promise.reject(new Error("disk full")) },
    });
    expect(outcome).toBe("ok");
    expect(ui.events).toContain(
      "warn:Couldn't save these settings (disk full), so the next install won't offer them.",
    );
  });

  test("without an injected store, a finished install is offered back on the next run", async () => {
    const calls: string[] = [];
    const { deps } = askedDeps(calls);
    const { answers: _, ...real } = deps;
    await runInstallSubcommand(PLAIN_INSTALL, real);
    expect(existsSync(join(stateDir(), "install-answers.json"))).toBe(true);
    await runInstallSubcommand(PLAIN_INSTALL, real);
    expect(calls).toContain("use");
  });
});

/** A real menubar agent over a fake launchctl, with an app-less package root, so the
 * menubar step runs and warns that there is no app. */
function fakeMenubar(launchAgentsDir: string, pkgDir: string, launchctl = fakeLaunchctl()) {
  return {
    menubar: createMenubarAgent({ launchctl: launchctl.launchctl, uid: 501, launchAgentsDir }),
    packageRoot: () => pkgDir,
  };
}
