// The Claude Code adapter: the first AgentAdapter implementation. It owns
// Claude's hook wire protocol — the PermissionRequest decision JSON on stdout —
// and is the composition point the CLI selects to talk to the agent.

import type { AgentAdapter, InstallProbe } from "@/adapters/adapter.ts";
import { APPROVE_VARIANTS } from "@/adapters/claude/approve.ts";
import { toHookOutput } from "@/adapters/claude/feedback.ts";
import { readClaudeInstallState } from "@/adapters/claude/install.ts";
import { readClaudeSkillDescription, readClaudeSkills } from "@/adapters/claude/skills.ts";
import { readTranscriptSkills } from "@/adapters/claude/transcript.ts";
import { parseHookStdin, permissionRequestDenyLine } from "@/adapters/wire.ts";
import type { Decision, PlanInput, SessionSkill, SkillRef } from "@/lib/types.ts";

/** The shape of the PermissionRequest/ExitPlanMode hook stdin Claude Code pipes
 * to `caret review`. Every field is optional: a payload missing any of them
 * still parses to a PlanInput, and the downstream guards (plan format, daemon
 * work) handle the gaps. */
interface HookStdin {
  session_id?: string;
  cwd?: string;
  /** The session transcript, which records the skills the session can reach. */
  transcript_path?: string;
  // planFilePath is the plan file Claude Code names alongside `plan`. caret reviews
  // that file's contents in preference to `plan`, and rewrites the file with the
  // canonical text so the agent's copy matches the review.
  tool_input?: { plan?: string; planFilePath?: string };
}

/** Reconstruct Claude's ExitPlanMode `tool_input` from the parsed PlanInput, to
 * echo back as `decision.updatedInput` on an allow (EXC-683 — see feedback.ts).
 * Undefined fields are omitted; returns undefined when there is no plan payload to
 * echo (the signal-path decision, which is a deny and needs no echo). */
function toolInputEcho(input: PlanInput | undefined): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const echo: Record<string, unknown> = {};
  if (input.plan !== undefined) echo.plan = input.plan;
  if (input.planFilePath !== undefined) echo.planFilePath = input.planFilePath;
  return Object.keys(echo).length > 0 ? echo : undefined;
}

export const claudeAdapter: AgentAdapter = {
  id: "claude",
  approveVariants: APPROVE_VARIANTS,
  approveCarriesNotes: true,
  restartHint: "Then run /reload-plugins or restart Claude Code.",

  parseHookInput(stdin: string): PlanInput {
    const hook = parseHookStdin<HookStdin>(stdin);
    return {
      sessionId: hook.session_id,
      cwd: hook.cwd,
      plan: hook.tool_input?.plan,
      planFilePath: hook.tool_input?.planFilePath,
    };
  },

  emitDecision(decision: Decision, input?: PlanInput): string {
    return JSON.stringify(toHookOutput(decision, toolInputEcho(input)));
  },

  fatalDenyLine: permissionRequestDenyLine,

  readInstallState(): InstallProbe {
    return readClaudeInstallState();
  },

  listSkills(cwd: string): Promise<SkillRef[]> {
    return readClaudeSkills(cwd);
  },

  readSkillDescription(cwd: string, skill: SkillRef): Promise<string | null> {
    return readClaudeSkillDescription(cwd, skill);
  },

  // The hook names the session's transcript, which lists every skill the session is
  // offered — built-in and remote ones included, which no skills dir holds.
  async readSessionSkills(stdin: string): Promise<SessionSkill[] | undefined> {
    let path: unknown;
    try {
      path = parseHookStdin<HookStdin>(stdin).transcript_path;
    } catch {
      return undefined;
    }
    return typeof path === "string" && path !== "" ? readTranscriptSkills(path) : undefined;
  },
};
