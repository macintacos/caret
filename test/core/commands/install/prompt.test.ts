// The copy install owns: the chooser's rows and the upgrade question's wording. The
// multiselect and confirm calls themselves are clack's; what caret owns is which rows it
// offers, how it marks the agents detected on this machine, and what a stale OpenCode is
// told about the version gap.

import { describe, expect, test } from "bun:test";

import {
  answersSummary,
  chooserOptions,
  promptForMenubar,
  promptForNewAgent,
  promptUpgrade,
  promptUseRecorded,
  upgradePromptMessage,
} from "@/commands/install/prompt.ts";
import { INSTALL_TARGET_IDS, targetLabel } from "@/commands/install/targets.ts";

const STALE_CACHE = { kind: "stale-cache", cached: "0.2.0", published: "0.8.1" } as const;
const STALE_PIN = {
  kind: "stale-pin",
  entry: "@macintacos/caret@0.7.3",
  pinned: "0.7.3",
  published: "0.8.1",
} as const;

test("every registry target gets a row, in registry order", () => {
  expect(chooserOptions([]).map((o) => o.value)).toEqual([...INSTALL_TARGET_IDS]);
});

test("a detected agent's row says so; an undetected one's does not", () => {
  const rows = chooserOptions(["claude"]);
  const claude = rows.find((o) => o.value === "claude");
  const opencode = rows.find((o) => o.value === "opencode");
  expect(claude?.hint).toContain("detected");
  expect(opencode?.hint).not.toContain("detected");
});

test("a stale cache's question names both versions and offers the clear", () => {
  const msg = upgradePromptMessage(STALE_CACHE);
  expect(msg).toContain("0.2.0");
  expect(msg).toContain("0.8.1");
  expect(msg).toContain("Clear the cached copy");
});

test("a stale pin's question names the verbatim entry and offers the bump", () => {
  const msg = upgradePromptMessage(STALE_PIN);
  expect(msg).toContain("@macintacos/caret@0.7.3");
  expect(msg).toContain("0.8.1");
  expect(msg).toContain("Bump the pin");
});

test("a cancelled confirm answers null, so the caller changes nothing", async () => {
  const cancelled = Symbol("cancel");
  const answer = await promptUpgrade(STALE_CACHE, {
    confirm: async () => cancelled,
    isCancel: (v) => v === cancelled,
  });
  expect(answer).toBeNull();
});

test("the confirm is asked the verdict's question, and its answer is passed through", async () => {
  const asked: string[] = [];
  const answer = await promptUpgrade(STALE_PIN, {
    confirm: async (o: { message: string }) => {
      asked.push(o.message);
      return false;
    },
    isCancel: () => false,
  });
  expect(answer).toBe(false);
  expect(asked).toEqual([upgradePromptMessage(STALE_PIN)]);
  expect(
    await promptUpgrade(STALE_CACHE, { confirm: async () => true, isCancel: () => false }),
  ).toBe(true);
});

describe("the menubar question", () => {
  function recordingConfirm(answer: unknown = true) {
    const asked: { message: string; initialValue?: boolean }[] = [];
    return {
      asked,
      clack: {
        confirm: async (o: { message: string; initialValue?: boolean }) => {
          asked.push(o);
          return answer;
        },
        isCancel: (v: unknown) => typeof v === "symbol",
      },
    };
  }

  test("defaults to yes", async () => {
    const { asked, clack } = recordingConfirm();
    await promptForMenubar(undefined, clack);
    expect(asked[0]?.initialValue).toBe(true);
  });

  test("defaults to the answer it is given", async () => {
    const { asked, clack } = recordingConfirm();
    await promptForMenubar(false, clack);
    expect(asked[0]?.initialValue).toBe(false);
  });

  test("asks whether to show caret in the menu bar", async () => {
    const { asked, clack } = recordingConfirm();
    expect(await promptForMenubar(true, clack)).toBe(true);
    expect(asked[0]?.message).toBe("Show caret in the menu bar?");
  });

  test("a cancelled question answers null", async () => {
    expect(await promptForMenubar(true, recordingConfirm(Symbol("cancel")).clack)).toBeNull();
  });
});

describe("the recorded-settings question", () => {
  const cancelled = Symbol("cancel");
  const asked: { message: string; initialValue?: boolean }[] = [];
  const answering = (answer: unknown) => ({
    confirm: async (o: { message: string; initialValue?: boolean }) => {
      asked.push(o);
      return answer;
    },
    isCancel: (v: unknown) => v === cancelled,
  });

  test("asks to use the recorded settings, defaulting to yes", async () => {
    expect(await promptUseRecorded(answering(true))).toBe(true);
    expect(asked.at(-1)).toEqual({ message: "Use these settings?", initialValue: true });
  });

  test("no answers false and a cancel answers null", async () => {
    expect(await promptUseRecorded(answering(false))).toBe(false);
    expect(await promptUseRecorded(answering(cancelled))).toBeNull();
  });
});

describe("the new-agent question", () => {
  const cancelled = Symbol("cancel");

  test("names the agent and defaults to yes", async () => {
    const asked: { message: string; initialValue?: boolean }[] = [];
    const answer = await promptForNewAgent("pi", {
      confirm: async (o) => {
        asked.push(o);
        return true;
      },
      isCancel: () => false,
    });
    expect(answer).toBe(true);
    expect(asked[0]?.message).toContain("pi");
    expect(asked[0]?.initialValue).toBe(true);
  });

  test("a cancel answers null", async () => {
    const answer = await promptForNewAgent("pi", {
      confirm: async () => cancelled,
      isCancel: (v) => v === cancelled,
    });
    expect(answer).toBeNull();
  });
});

describe("the recorded-settings summary", () => {
  test("one aligned line per setting", () => {
    const summary = answersSummary(
      { agents: { claude: true, opencode: true }, service: "always-on", menubar: true },
      true,
    );
    expect(summary).toBe(
      "Agents:    Claude Code, OpenCode\nReview UI: kept running\nMenu bar:  shown",
    );
  });

  test("reads a self-run review UI and a hidden menu bar", () => {
    const summary = answersSummary(
      { agents: { claude: true }, service: "run-yourself", menubar: false },
      true,
    );
    expect(summary).toContain("Review UI: you run it");
    expect(summary).toContain("Menu bar:  hidden");
  });

  test("leaves the menu bar out when it is unavailable or was never answered", () => {
    const shown = { agents: { claude: true }, service: "always-on", menubar: true } as const;
    expect(answersSummary(shown, false)).not.toContain("Menu bar");
    expect(answersSummary({ ...shown, menubar: undefined }, true)).not.toContain("Menu bar");
  });

  test("lists chosen agents in registry order, leaving declined ones out", () => {
    const summary = answersSummary(
      { agents: { pi: true, opencode: false, claude: true }, service: "always-on" },
      false,
    );
    const agents = INSTALL_TARGET_IDS.filter((t) => t === "claude" || t === "pi").map(targetLabel);
    expect(summary.split("\n")[0]).toBe(`Agents:    ${agents.join(", ")}`);
  });
});
