import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APPROVE_VARIANTS, BUILD_VARIANT } from "@/adapters/opencode/approve.ts";
import { toWireDecision } from "@/adapters/opencode/feedback.ts";
import { opencodeAdapter } from "@/adapters/opencode/index.ts";
import type { Decision } from "@/lib/types.ts";

test("emitDecision serializes a deny to the caret OpenCode decision JSON", () => {
  const decision: Decision = { behavior: "deny", feedback: "tighten scope", decidedAt: 1 };
  expect(opencodeAdapter.emitDecision(decision)).toBe(JSON.stringify(toWireDecision(decision)));
  // Spot-check the wire shape so a serialization regression is visible here, not
  // only via the byte-identity check above. Both ends of this wire are
  // caret-owned (the plugin pipes to `caret review`, the adapter renders back to
  // the plugin), so the shape is a clean flat decision — no foreign hook envelope.
  expect(JSON.parse(opencodeAdapter.emitDecision(decision))).toEqual({
    behavior: "deny",
    feedback: "tighten scope",
  });
});

test("emitDecision renders a plain allow with no escalation (acceptMode dropped)", () => {
  const decision: Decision = { behavior: "allow", acceptMode: "default", decidedAt: 2 };
  expect(JSON.parse(opencodeAdapter.emitDecision(decision))).toEqual({ behavior: "allow" });
});

test("declares a single plain approve variant with the reviewer-facing label", () => {
  expect(opencodeAdapter.approveVariants).toEqual([
    { id: "default", label: "Approve", description: "Approve this plan" },
  ]);
});

test("parseHookInput maps the caret OpenCode envelope into a core PlanInput", () => {
  const stdin = JSON.stringify({
    session_id: "S",
    cwd: "/proj",
    tool_input: { plan: "# Plan", planFilePath: "/proj/plans/p.md" },
  });
  expect(opencodeAdapter.parseHookInput(stdin)).toEqual({
    sessionId: "S",
    cwd: "/proj",
    plan: "# Plan",
    planFilePath: "/proj/plans/p.md",
  });
});

test("parseHookInput offers approve & build when the envelope declares it", () => {
  const parse = (approve_variants?: unknown) =>
    opencodeAdapter.parseHookInput(JSON.stringify({ approve_variants })).approveVariants;
  expect(parse(["build"])).toEqual([...APPROVE_VARIANTS, BUILD_VARIANT]);
  expect(parse()).toBe(undefined);
  expect(parse(["warp"])).toBe(undefined);
});

test("parseHookInput carries the skills the session reported, dropping malformed rows", () => {
  const skills = [
    { name: "init", origin: "command", description: "Create AGENTS.md" },
    { name: "opencode", origin: "built-in" },
    { name: "", origin: "skill" },
    { origin: "skill" },
    "git",
  ];
  expect(opencodeAdapter.parseHookInput(JSON.stringify({ skills })).sessionSkills).toEqual([
    { name: "init", origin: "command", description: "Create AGENTS.md" },
    { name: "opencode", origin: "built-in" },
  ]);
  expect(opencodeAdapter.parseHookInput(JSON.stringify({ skills: "x" })).sessionSkills).toBe(
    undefined,
  );
});

test("parseHookInput tolerates a payload missing every field", () => {
  expect(opencodeAdapter.parseHookInput("{}")).toEqual({
    sessionId: undefined,
    cwd: undefined,
    plan: undefined,
    planFilePath: undefined,
  });
});

test("parseHookInput throws on malformed stdin so the caller can fail-safe deny", () => {
  expect(() => opencodeAdapter.parseHookInput("not json")).toThrow(
    "could not parse hook stdin JSON",
  );
});

test("readInstallState returns an agent-neutral InstallProbe shape (all unknown when absent)", () => {
  const savedDir = process.env.OPENCODE_CONFIG_DIR;
  const savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.OPENCODE_CONFIG_DIR = join(tmpdir(), "caret-absent-opencode-config");
  delete process.env.XDG_CONFIG_HOME;
  try {
    expect(opencodeAdapter.readInstallState()).toEqual({
      pluginVersion: "unknown",
      pluginEnabled: "unknown",
      hookInUserSettings: "unknown",
    });
  } finally {
    if (savedDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = savedDir;
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
  }
});

test("fatalDenyLine is a dependency-free deny wire line", () => {
  expect(JSON.parse(opencodeAdapter.fatalDenyLine("daemon unreachable"))).toEqual({
    behavior: "deny",
    feedback: "daemon unreachable",
    failsafe: true,
  });
});
