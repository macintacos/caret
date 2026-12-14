// The agent-tool boundary. An adapter is the only place that knows a specific
// coding agent's wire protocol; the tool-agnostic core (src/) hands an adapter a
// core `Decision` and gets back an opaque, tool-specific stdout response, and
// hands it raw hook stdin and gets back a core `PlanInput`. The dependency runs
// one way: an adapter imports core types, never the reverse.

import type { ApproveVariant, Decision, PlanInput, SessionSkill, SkillRef } from "@/lib/types.ts";

export type { ApproveVariant };

/**
 * What the adapter can report about the agent tool's local install — surfaced by
 * the doctor command. Each field degrades to "unknown" rather than throwing, so
 * doctor always renders a report.
 */
export interface InstallProbe {
  /** The installed caret package version, or "unknown" if unreadable. */
  pluginVersion: string | "unknown";
  /** Whether the tool has caret enabled, or "unknown" if unreadable. */
  pluginEnabled: boolean | "unknown";
  /** Whether a manual caret hook entry sits in the tool's user settings (the
   * normally-false probe — caret's hooks ride in its own packaging), or
   * "unknown" if unreadable. */
  hookInUserSettings: boolean | "unknown";
}

/**
 * The interface a coding-agent adapter implements. Adapters are registered by tool
 * id in `src/adapters/index.ts`; the composition layer selects the active one.
 */
export interface AgentAdapter {
  /** The tool id this adapter implements — its registry key in
   * `src/adapters/index.ts`, and the "source" the daemon publishes on
   * `/api/health` so the UI can adapt to the active environment (EXC-791). */
  readonly id: string;

  /** The approve variants `caret review` stamps on a review whose hook input declares
   * none, in display order. */
  readonly approveVariants: readonly ApproveVariant[];

  /** True when `emitDecision` delivers an allow's `feedback` to the agent. Published
   * on /api/health so the approve dialog can warn when it doesn't. */
  readonly approveCarriesNotes: boolean;

  /** The post-upgrade line the UI shows beside the upgrade command. Optional; an
   * adapter without one omits it. */
  readonly restartHint?: string;

  /**
   * Normalize the tool's raw hook stdin into a core `PlanInput`. Throws on input
   * that can't be parsed — the caller turns that into a fail-safe deny.
   */
  parseHookInput(stdin: string): PlanInput;

  /**
   * Render a core `Decision` as the tool-specific stdout response the agent
   * reads. The returned string is opaque to the core (a serialized wire shape).
   * `input` is the parsed `PlanInput` this decision resolves, passed so an adapter
   * can echo the agent's original tool input back in its response (the Claude
   * adapter echoes it as `updatedInput` on an allow — EXC-683). Optional: the
   * signal-path deny renders without it.
   */
  emitDecision(decision: Decision, input?: PlanInput): string;

  /**
   * Render a last-resort deny wire line for the CLI's fatal handler. Must be
   * dependency-free (literals + serialization only) so a bug elsewhere in the
   * adapter cannot take the fail-safe down with it.
   */
  fatalDenyLine(reason: string): string;

  /** Probe the agent tool's local install for the doctor report. */
  readInstallState(): InstallProbe;

  /**
   * The skills this agent can reach for a review rooted at `cwd` — the names a
   * reviewer may cite in feedback, offered by the UI's `/` completion (EXC-1176).
   * Reference only: caret never executes one.
   *
   * Reads the reviewer's own well-known directories and nothing the agent under
   * review controls, and yields NAMES only — never a skill's file contents. An
   * agent with nothing to enumerate returns an empty list, leaving the `/`
   * completion silently inert there. Never throws: an unreadable directory
   * contributes nothing.
   */
  listSkills(cwd: string): Promise<SkillRef[]>;

  /**
   * One enumerated skill's own description, for the preview panel the `/`
   * completion opens over the highlighted name (EXC-1186). A second, on-demand
   * route beside `listSkills` rather than a field on it: the list names skills,
   * this reads one, so a `/` keystroke never pays to open every skill's file.
   *
   * `skill` is a row of `listSkills` handed straight back, whole: its `origin` is
   * what says WHICH skill is meant — two roots may offer the same bare name, and
   * the list deliberately shows both rows.
   *
   * Reads the reviewer's own well-known directories and nothing the agent under
   * review controls, and yields only that skill's own description — never the rest
   * of its file. A skill with no description is null, an ordinary answer the UI
   * renders as "no description"; so is a name no root answers to. Never throws.
   */
  readSkillDescription(cwd: string, skill: SkillRef): Promise<string | null>;

  /**
   * Every skill the submitting session reports it can reach, read from what its hook
   * names — for a host whose hook points at a session record rather than carrying the
   * list in its own payload. `caret review` calls it once per review, with the raw hook
   * stdin. Undefined when the hook names no record or it holds no list; never rejects.
   * Absent on an adapter whose host sends the list in the envelope itself.
   */
  readSessionSkills?(stdin: string): Promise<SessionSkill[] | undefined>;
}
