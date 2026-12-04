// The questions `caret install` asks, and the copy that describes what they are about:
// the agent chooser, whether caret keeps the review UI running, whether to show caret in
// the menu bar, the summary of recorded answers with its "Use these settings?" confirm,
// the confirm for an agent those answers never covered, and the confirm a stale OpenCode
// raises. The line naming the version gap is the adapter's (upgrade.ts); what this module
// adds is the remedy the question offers, so the prompt and the check describe the gap
// itself the same way.
//
// @clack/prompts is loaded through a dynamic import so only these paths pay for it —
// src/cli.ts is the review hook's entrypoint on every plan, and install is the one
// subcommand branch that ever renders a prompt.

import { type StaleVerdict, upgradeVerdictLine } from "@/adapters/opencode/upgrade.ts";
import type { InstallAnswers } from "@/commands/install/answers.ts";
import type { ServiceChoice } from "@/commands/install/service.ts";
import { INSTALL_TARGETS, type InstallTarget, targetLabel } from "@/commands/install/targets.ts";

/** The chooser's rows: every registry target, with the detected ones marked so the
 * pre-checked selection reads as a consequence of detection rather than a default. */
export function chooserOptions(
  detected: InstallTarget[],
): { value: InstallTarget; label: string; hint: string }[] {
  return INSTALL_TARGETS.map((t) => ({
    value: t.id,
    label: t.label,
    hint: detected.includes(t.id) ? `detected — ${t.hint}` : t.hint,
  }));
}

/** Ask which agents to install into, with `checked` pre-checked: the detected ones,
 * unless the caller opens on saved answers. Returns the chosen targets, or null when the
 * user cancels (Ctrl-C / Esc) — the caller then does nothing. Only an install asks: an
 * uninstall removes caret from every agent. */
export async function promptForTargets(
  detected: InstallTarget[],
  checked: InstallTarget[] = detected,
): Promise<InstallTarget[] | null> {
  const { isCancel, multiselect } = await import("@clack/prompts");
  const chosen = await multiselect({
    message: "Install caret into which coding agents?",
    options: chooserOptions(detected),
    initialValues: checked,
    required: true,
  });
  return isCancel(chosen) ? null : chosen;
}

/** What the service question can answer: everything but leaving the machine as found. */
export type AskedServiceChoice = Exclude<ServiceChoice, "as-found">;

/** Ask whether caret keeps the review UI running or the user runs it themselves. Returns
 * the answer, or null when the user cancels (Ctrl-C / Esc) — the caller then does nothing. */
export async function promptForServiceChoice(
  initial?: AskedServiceChoice,
): Promise<AskedServiceChoice | null> {
  const { isCancel, select } = await import("@clack/prompts");
  const choice = await select<AskedServiceChoice>({
    message: "Keep caret's review UI running all the time?",
    initialValue: initial,
    options: [
      { value: "always-on", label: "Keep it running", hint: "recommended — starts at login" },
      { value: "run-yourself", label: "I'll run it myself", hint: "with caret serve" },
    ],
  });
  return isCancel(choice) ? null : choice;
}

/** The upgrade confirm's question: the version gap, then the remedy that closes it —
 * which differs by kind, because a bare entry is unfrozen by clearing its cache and a
 * pin only by rewriting the pin. */
export function upgradePromptMessage(verdict: StaleVerdict): string {
  const remedy =
    verdict.kind === "stale-pin"
      ? "Bump the pin?"
      : "Clear the cached copy so OpenCode re-resolves?";
  return `${upgradeVerdictLine(verdict)}. ${remedy}`;
}

/** clack's confirm session, narrowed to the two functions the question needs — the seam
 * a test drives the cancel path through without a terminal. The module satisfies it. */
export interface ClackConfirm {
  confirm(opts: { message: string; initialValue?: boolean }): Promise<unknown>;
  isCancel(value: unknown): boolean;
}

/** Ask whether the menubar app runs from login, defaulting to `initial`. Returns the
 * answer, or null when the user cancels. */
export async function promptForMenubar(
  initial = true,
  clack?: ClackConfirm,
): Promise<boolean | null> {
  const { confirm, isCancel }: ClackConfirm = clack ?? (await import("@clack/prompts"));
  const answer = await confirm({
    message: "Show caret in the menu bar?",
    initialValue: initial,
  });
  return isCancel(answer) ? null : answer === true;
}

/** Ask whether to install with the recorded answers, defaulting to yes. Returns the
 * answer, or null when the user cancels. */
export async function promptUseRecorded(clack?: ClackConfirm): Promise<boolean | null> {
  const { confirm, isCancel }: ClackConfirm = clack ?? (await import("@clack/prompts"));
  const answer = await confirm({ message: "Use these settings?", initialValue: true });
  return isCancel(answer) ? null : answer === true;
}

/** Ask whether to install into an agent the recorded answers never covered, defaulting to
 * yes. Returns the answer, or null when the user cancels. */
export async function promptForNewAgent(
  target: InstallTarget,
  clack?: ClackConfirm,
): Promise<boolean | null> {
  const { confirm, isCancel }: ClackConfirm = clack ?? (await import("@clack/prompts"));
  const answer = await confirm({
    message: `Also install caret into ${targetLabel(target)}?`,
    initialValue: true,
  });
  return isCancel(answer) ? null : answer === true;
}

/** The recorded answers, one aligned line per setting. The menu bar line appears only
 * where the question applies and was answered. */
export function answersSummary(answers: InstallAnswers, menubarAvailable: boolean): string {
  const agents = INSTALL_TARGETS.filter((t) => answers.agents[t.id] === true).map((t) => t.label);
  const lines = [
    `Agents:    ${agents.join(", ")}`,
    `Review UI: ${answers.service === "always-on" ? "kept running" : "you run it"}`,
  ];
  if (menubarAvailable && answers.menubar !== undefined) {
    lines.push(`Menu bar:  ${answers.menubar ? "shown" : "hidden"}`);
  }
  return lines.join("\n");
}

/** Ask whether to take the published caret. Returns the answer, or null when the user
 * cancels (Ctrl-C / Esc) — which the caller treats as "no", not as a failure. */
export async function promptUpgrade(
  verdict: StaleVerdict,
  clack?: ClackConfirm,
): Promise<boolean | null> {
  const { confirm, isCancel }: ClackConfirm = clack ?? (await import("@clack/prompts"));
  const answer = await confirm({ message: upgradePromptMessage(verdict) });
  return isCancel(answer) ? null : answer === true;
}
