// caret's OpenCode v2 plugin: the `setup` half of the dual default export in index.ts.
// A thin adapter over the shared review core in caret.core.ts. The v2 SDK shapes it
// uses are declared locally, so the shipped source names no package a consumer's install
// lacks; test/opencode/sdk-conformance.ts pins them to `@opencode/plugin`. Never import a
// value from that SDK here: its entry pulls Effect, and v1 hosts load this file too.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  decisionText,
  errorMessage,
  type HostSkill,
  nodeSpawnRunner,
  type SpawnRunner,
} from "../bridge/review-bridge.ts";
import {
  CARET_DECISION_KEY,
  CARET_URL_KEY,
  isPlanningAgent,
  nodeWarmRunner,
  PLAN_ARG_DESCRIPTION,
  pathArgDescription,
  planningSteer,
  REVIEW_TOOL,
  REVIEW_TOOL_DESCRIPTION,
  resolveCaretBin,
  resolvePlansDir,
  runPlanReview,
  type WarmRunner,
} from "./caret.core.ts";
import { editChecks, type Rule } from "./permission.ts";

/** Appended last, it outranks a config deny-all: v2 disables a tool only when the last
 * rule naming it is a `*` deny. */
export const PLAN_ALLOW_RULE: Readonly<Rule> = Object.freeze({
  action: REVIEW_TOOL,
  resource: "*",
  effect: "allow",
});

/** The session rules with caret's allow appended, or undefined when either ruleset already
 * names the tool — the user's own rule (never overridden), or caret's from an earlier prompt.
 * Agent rules count because v2 folds the user's config permissions into them. */
export function withPlanAllow(
  agentRules: readonly Rule[],
  sessionRules: readonly Rule[],
): Rule[] | undefined {
  const namesReviewTool = (rule: Rule) => rule.action === REVIEW_TOOL;
  if (agentRules.some(namesReviewTool) || sessionRules.some(namesReviewTool)) return undefined;
  return [...sessionRules, PLAN_ALLOW_RULE];
}

/** The `path` refusal on a v2 before 2.0.29, which has no `permission.assert` to ask
 * whether caret may rewrite the file. Keep 2.0.29 in sync with `V2_FLOOR` in
 * src/adapters/opencode/host.ts. */
function cannotAskToEdit(planFilePath: string): string {
  return `caret: ${REVIEW_TOOL} can't ask the running OpenCode whether it may edit ${planFilePath}, which a path review rewrites. Pass the plan inline as \`plan\`; path reviews need OpenCode 2.0.29 or later, which the user can upgrade to.`;
}

type SessionInfo = {
  location: { directory: string };
  parentID?: string;
  agent?: string;
  permissions?: Rule[];
};

export type ContextEvent = {
  sessionID: string;
  agent: string;
  tools?: Record<string, unknown>;
  system: { push: (part: { type: "text"; text: string }) => unknown };
};

export type PromptEvent = { sessionID: string };

type ReviewTool = {
  name: string;
  description: string;
  input: { type: "object"; properties: Record<string, { type: "string"; description: string }> };
  options: { codemode: boolean };
  execute: (
    input: unknown,
    context: ToolContext,
  ) => Promise<{ content: string; metadata?: Record<string, string> }>;
};

/** The approve-variant id for "Approve & build"; must equal BUILD_VARIANT.id in
 * src/adapters/opencode/approve.ts. */
export const APPROVE_AND_BUILD = "build";

/** Appended to an approval's tool result when the switch to build fails, so the model asks
 * rather than implements. */
export const BUILD_SWITCH_FAILED =
  "caret could not switch this session to the build agent, so it is still in the plan agent. Ask the user to switch to build before implementing.";

/** The location a v2 list call resolves against. */
type ListInput = { location?: { directory?: string } };

/** A skills entry as v2 lists it; a `skill://` path is one bundled into OpenCode. */
type SkillInfo = { id: string; description?: string; path: string };

/** A command as v2 lists it: the user's own, and OpenCode's built-ins. */
type CommandInfo = { name: string; description?: string };

/** The slice of v2's plugin `Context` caret uses. */
export type SetupContext = {
  location: { directory: string; project: { directory: string } };
  session: {
    get: (input: { sessionID: string }) => Promise<SessionInfo>;
    update: (input: { sessionID: string; permissions: Rule[] }) => Promise<unknown>;
    switchAgent: (input: { sessionID: string; agent: string }) => Promise<unknown>;
    hook: {
      (name: "context", callback: (event: ContextEvent) => Promise<void>): Promise<unknown>;
      (name: "prompt", callback: (event: PromptEvent) => Promise<void>): Promise<unknown>;
    };
  };
  agent: {
    get: (input: { agentID: string }) => Promise<{ data: { permissions: Rule[] } }>;
    list: () => Promise<{ data: { id: string }[] }>;
  };
  tool: {
    transform: (callback: (tools: { add: (tool: ReviewTool) => void }) => void) => Promise<unknown>;
  };
  /** Optional, so a host without them still reviews, reporting no skills. */
  skill?: { list: (input?: ListInput) => Promise<{ data: SkillInfo[] }> };
  command?: { list: (input?: ListInput) => Promise<{ data: CommandInfo[] }> };
  /** Hosts ≥ 2.0.29 only. */
  permission?: {
    assert: (input: {
      sessionID: string;
      agent?: string;
      action: string;
      resources: string[];
    }) => Promise<void>;
  };
};

/** Every command and skill OpenCode offers a session in `directory`, as the review
 * envelope carries them, or undefined when this host cannot list both. Built-ins come
 * along with the user's own, and so do skills from the config's `skills` paths, which
 * caret's own scan of the skill dirs never reaches. */
export async function hostSkills(
  ctx: Pick<SetupContext, "skill" | "command">,
  directory: string,
): Promise<HostSkill[] | undefined> {
  const { skill, command } = ctx;
  if (typeof skill?.list !== "function" || typeof command?.list !== "function") return undefined;
  const location = { directory };
  const [skills, commands] = await Promise.all([
    skill.list({ location }),
    command.list({ location }),
  ]);
  const described = (description: string | undefined) =>
    description === undefined ? {} : { description };
  return [
    ...commands.data.map((c) => ({ name: c.name, origin: "command", ...described(c.description) })),
    ...skills.data.map((s) => ({
      name: s.id,
      origin: s.path.startsWith("skill://") ? "built-in" : "skill",
      ...described(s.description),
    })),
  ];
}

/** The v2 tool-call context fields caret's `execute` reads. */
export type ToolContext = {
  sessionID: string;
  agent: string;
  signal: AbortSignal;
  progress: (metadata: Record<string, string>) => Promise<unknown>;
};

/** Build caret's v2 `setup` over injected runners, so tests drive it with a stub review
 * runner and a recording warm. */
export function createCaretSetup(opts: {
  bin: string;
  run: SpawnRunner;
  warm: WarmRunner;
  plansDir: string;
  logError: (message: string, error: unknown) => void;
}): (ctx: SetupContext) => Promise<void> {
  const { bin, run, warm, plansDir, logError } = opts;

  return async (ctx) => {
    const readSession = (sessionID: string) => ctx.session.get({ sessionID });

    // Catches its own failure: execute's outer catch would turn a throw into a fail-safe deny.
    async function switchToBuild(sessionID: string, approvalText: string): Promise<string> {
      try {
        await ctx.session.switchAgent({ sessionID, agent: "build" });
        return approvalText;
      } catch (error) {
        logError(`caret: could not switch session ${sessionID} to the build agent`, error);
        return `${approvalText}\n\n${BUILD_SWITCH_FAILED}`;
      }
    }

    async function execute(
      input: unknown,
      context: ToolContext,
    ): Promise<{ content: string; metadata?: Record<string, string> }> {
      let declined: unknown;
      try {
        const session = await readSession(context.sessionID).catch(() => undefined);
        const directory = session?.location.directory ?? ctx.location.directory;
        const { text, decision } = await runPlanReview(
          // v2 decodes input against the JSON Schema below before execute runs.
          input as { plan?: string; path?: string },
          {
            sessionID: context.sessionID,
            directory,
            // Fail-open: an unreadable session is treated as primary, as on v1.
            isSubagent: async () => Boolean(session?.parentID),
            canEdit: async (planFilePath) => {
              const location = { directory, projectDirectory: ctx.location.project.directory };
              const permission = ctx.permission;
              if (typeof permission?.assert === "function") {
                try {
                  for (const check of editChecks(planFilePath, location)) {
                    await permission.assert({
                      sessionID: context.sessionID,
                      agent: context.agent,
                      action: check.action,
                      resources: [check.resource],
                    });
                  }
                  return true;
                } catch (error) {
                  if ((error as { _tag?: unknown } | null)?._tag === "Tool.Error") return false;
                  // A plain rejection must end the step, so it escapes the fail-safe catch below.
                  declined = error;
                  throw error;
                }
              }
              return cannotAskToEdit(planFilePath);
            },
            signal: context.signal,
            // The TUI half reads these progress and result keys.
            onUrl: (url) => {
              context.progress({ [CARET_URL_KEY]: url }).catch(() => {});
            },
            // Only a planning session has a build agent to hand off to.
            ...(isPlanningAgent(context.agent) && { approveVariants: [APPROVE_AND_BUILD] }),
            // Fail-open: a host that cannot list them still reviews, offering the disk's.
            reportSkills: () => hostSkills(ctx, directory).catch(() => undefined),
          },
          { bin, run, plansDir },
        );
        // An abort's fail-safe deny is no reviewer's decision; the TUI reads a missing key as cancelled.
        if (!decision || context.signal.aborted) return { content: text };
        const content =
          decision.behavior === "allow" && decision.acceptMode === APPROVE_AND_BUILD
            ? await switchToBuild(context.sessionID, text)
            : text;
        return { content, metadata: { [CARET_DECISION_KEY]: decision.behavior } };
      } catch (error) {
        if (declined !== undefined && error === declined) throw error;
        return {
          content: decisionText(
            {
              behavior: "deny",
              feedback: `caret: review failed to run (${errorMessage(error)}) — denying to fail safe.`,
            },
            REVIEW_TOOL,
          ),
        };
      }
    }

    await ctx.tool.transform((tools) =>
      tools.add({
        name: REVIEW_TOOL,
        description: REVIEW_TOOL_DESCRIPTION,
        input: {
          type: "object",
          properties: {
            plan: { type: "string", description: PLAN_ARG_DESCRIPTION },
            path: { type: "string", description: pathArgDescription(plansDir) },
          },
        },
        options: { codemode: false },
        execute,
      }),
    );

    // A rejected hook aborts the model request that fired it, so every hook swallows.
    await ctx.session.hook("context", async (event) => {
      try {
        if (event.tools?.[REVIEW_TOOL] && (await readSession(event.sessionID)).parentID) {
          delete event.tools[REVIEW_TOOL];
        }
      } catch {
        // Fail-open: an unreadable session keeps the tool; execute still refuses a subagent.
      }
      try {
        // Only while the tool is still offered: never steer toward a denied or disabled tool.
        if (isPlanningAgent(event.agent) && event.tools?.[REVIEW_TOOL]) {
          event.system.push({ type: "text", text: planningSteer(plansDir) });
        }
      } catch {
        // best-effort
      }
    });

    // Per prompt, never per session: the daemon idle-exits 60s after a warm. Awaited so the
    // allow lands before the step selects its tools; the warm itself is never awaited.
    await ctx.session.hook("prompt", async (event) => {
      try {
        const session = await readSession(event.sessionID);
        // v2 never writes the resolved default agent back to the session; `list()` leads with
        // it — an order v2 implements but does not document.
        const agentID = session.agent ?? (await ctx.agent.list()).data[0]?.id;
        if (!agentID || !isPlanningAgent(agentID)) return;
        try {
          warm(bin);
        } catch {
          // best-effort — the review path spawns the daemon itself if this missed
        }
        const agent = await ctx.agent.get({ agentID });
        const permissions = withPlanAllow(agent.data.permissions, session.permissions ?? []);
        if (permissions) await ctx.session.update({ sessionID: event.sessionID, permissions });
      } catch {
        // best-effort
      }
    });
  };
}

/** The v2 `setup` OpenCode loads, wired to the production runners. */
const setup = createCaretSetup({
  bin: resolveCaretBin({
    env: process.env,
    importMetaUrl: import.meta.url,
    overrideVar: "CARET_OPENCODE_BIN",
  }),
  run: nodeSpawnRunner,
  warm: nodeWarmRunner,
  plansDir: resolvePlansDir({
    env: process.env,
    home: homedir(),
    readFile: (p) => readFileSync(p, "utf-8"),
    // v2's plan agent may edit only this dir, and v2 roots it at $HOME, not XDG.
    defaultDir: join(homedir(), ".opencode", "plan"),
  }),
  logError: (message, error) => console.error(message, error),
});
export default setup;
