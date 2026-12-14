// The OpenCode adapter: caret's first plugin-shaped integration. OpenCode is NOT a
// command-hook agent — it loads an in-process JS plugin (see the opencode/
// packaging) that registers a plan-review tool and bridges to `caret review` by
// piping the caret-owned envelope (its shape lives in src/adapters/wire.ts) on stdin
// and reading the decision JSON this adapter emits on stdout. Only the v2 plugin
// declares approve variants. Selectable via CARET_AGENT=opencode; Claude stays the
// default.

import type { AgentAdapter, InstallProbe } from "@/adapters/adapter.ts";
import { APPROVE_VARIANTS, declaredApproveVariants } from "@/adapters/opencode/approve.ts";
import { toWireDecision } from "@/adapters/opencode/feedback.ts";
import { readOpencodeInstallState } from "@/adapters/opencode/install.ts";
import {
  readOpencodeCommandDescription,
  readOpencodeCommands,
  readOpencodeSkillDescription,
  readOpencodeSkills,
} from "@/adapters/opencode/skills.ts";
import { flatDenyLine, parseCaretEnvelope } from "@/adapters/wire.ts";
import type { Decision, PlanInput, SkillRef } from "@/lib/types.ts";

export const opencodeAdapter: AgentAdapter = {
  id: "opencode",
  approveVariants: APPROVE_VARIANTS,
  approveCarriesNotes: true,
  restartHint: "Then restart OpenCode.",

  parseHookInput(stdin: string): PlanInput {
    return parseCaretEnvelope(stdin, declaredApproveVariants);
  },

  emitDecision(decision: Decision): string {
    return JSON.stringify(toWireDecision(decision));
  },

  fatalDenyLine: flatDenyLine,

  readInstallState(): InstallProbe {
    return readOpencodeInstallState();
  },

  // Commands first, then skills: a command and a skill may share a name, and the
  // origin keeps the two rows apart.
  async listSkills(cwd: string): Promise<SkillRef[]> {
    const [commands, skills] = await Promise.all([readOpencodeCommands(), readOpencodeSkills(cwd)]);
    return [...commands, ...skills];
  },

  readSkillDescription(cwd: string, skill: SkillRef): Promise<string | null> {
    if (skill.origin === "skill") return readOpencodeSkillDescription(cwd, skill.name);
    return readOpencodeCommandDescription(skill.name);
  },
};
