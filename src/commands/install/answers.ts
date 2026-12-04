// The answers a finished interactive `caret install` gave, kept so the next one can offer
// them back, and the pure decision over which questions a run asks. Any failure to read
// the record means there are no recorded answers.

import { dirname } from "node:path";

import { z } from "zod";

import type { MenubarChoice } from "@/commands/install/menubar.ts";
import { INSTALL_TARGET_IDS, type InstallTarget } from "@/commands/install/targets.ts";
import { ensureStateDir } from "@/config/paths.ts";
import { writeFileAtomic } from "@/lib/atomic-write.ts";
import { readJsonFileSync } from "@/lib/json-file.ts";

/** What a finished interactive install answered. `menubar` is absent where the question
 * was never asked. */
export const InstallAnswersSchema = z
  .object({
    agents: z.partialRecord(z.enum(INSTALL_TARGET_IDS), z.boolean()),
    service: z.enum(["always-on", "run-yourself"]),
    menubar: z.boolean().optional(),
  })
  // A record that installs into nothing is not an answer the chooser can give.
  .refine((answers) => Object.values(answers.agents).includes(true));
export type InstallAnswers = z.infer<typeof InstallAnswersSchema>;

export interface AnswersStore {
  /** The recorded answers, or undefined when the file is missing, unreadable, or invalid. */
  read(): InstallAnswers | undefined;
  /** Rejects on any failure; the caller decides what a failed save means. */
  write(answers: InstallAnswers): Promise<void>;
}

/** The answers record at `path`. No write queue: a CLI run writes once. */
export function createAnswersStore(path: string): AnswersStore {
  return {
    read() {
      const parsed = InstallAnswersSchema.safeParse(readJsonFileSync(path));
      return parsed.success ? parsed.data : undefined;
    },
    async write(answers) {
      ensureStateDir(dirname(path));
      await writeFileAtomic(path, `${JSON.stringify(answers, null, 2)}\n`, { mode: 0o600 });
    },
  };
}

export interface QuestionInput {
  recorded: InstallAnswers | undefined;
  detected: readonly InstallTarget[];
  menubarAvailable: boolean;
}

/** What the three questions open on. `service` undefined = no preselection. */
export interface QuestionDefaults {
  agents: InstallTarget[];
  service: InstallAnswers["service"] | undefined;
  menubar: boolean;
}

export type QuestionPlan =
  | { kind: "ask-all"; defaults: QuestionDefaults }
  | {
      kind: "confirm";
      recorded: InstallAnswers;
      /** Asked after a yes. */
      missing: { agents: InstallTarget[]; menubar: boolean };
      /** What the three questions open on after a no. */
      defaults: QuestionDefaults;
    };

/** Which questions an interactive install asks: all three when nothing is recorded,
 * otherwise a confirm of the record, with what to ask after a yes (`missing`) and what the
 * three questions open on after a no (`defaults`). */
export function planQuestions({
  recorded,
  detected,
  menubarAvailable,
}: QuestionInput): QuestionPlan {
  if (recorded === undefined) {
    return {
      kind: "ask-all",
      defaults: { agents: [...detected], service: undefined, menubar: true },
    };
  }

  const unanswered = detected.filter((t) => recorded.agents[t] === undefined);
  return {
    kind: "confirm",
    recorded,
    missing: { agents: unanswered, menubar: menubarAvailable && recorded.menubar === undefined },
    defaults: {
      agents: INSTALL_TARGET_IDS.filter(
        (t) => recorded.agents[t] === true || unanswered.includes(t),
      ),
      service: recorded.service,
      menubar: recorded.menubar ?? true,
    },
  };
}

/** What one interactive run answered; `menubar` absent when this run did not ask. */
export interface RunAnswers {
  agents: Partial<Record<InstallTarget, boolean>>;
  service: InstallAnswers["service"];
  menubar?: boolean;
}

/** This run's agent answers after the chooser: one for every agent detected, chosen, or
 * answered before, so an agent left unchecked is not asked about again while one
 * installed later still is. */
export function chooserAnswers(
  recorded: InstallAnswers | undefined,
  detected: readonly InstallTarget[],
  chosen: readonly InstallTarget[],
): RunAnswers["agents"] {
  const answers: RunAnswers["agents"] = {};
  for (const t of INSTALL_TARGET_IDS) {
    if (recorded?.agents[t] !== undefined || detected.includes(t) || chosen.includes(t)) {
      answers[t] = chosen.includes(t);
    }
  }
  return answers;
}

/** The record to save: this run's answers over the previous record's. Omits `menubar`
 * when neither has one. */
export function nextAnswers(previous: InstallAnswers | undefined, run: RunAnswers): InstallAnswers {
  const menubar = run.menubar ?? previous?.menubar;
  return {
    agents: { ...previous?.agents, ...run.agents },
    service: run.service,
    ...(menubar === undefined ? {} : { menubar }),
  };
}

/** What the install acts on, from a record. Targets come in registry order, so a yes and
 * the same three answers dispatch alike, whatever order the chooser returned. */
export function installFrom(
  answers: InstallAnswers,
  menubarAvailable: boolean,
): { targets: InstallTarget[]; choice: InstallAnswers["service"]; menubarChoice: MenubarChoice } {
  const menubarChoice: MenubarChoice =
    !menubarAvailable || answers.menubar === undefined
      ? "as-found"
      : answers.menubar
        ? "yes"
        : "no";
  return {
    targets: INSTALL_TARGET_IDS.filter((t) => answers.agents[t] === true),
    choice: answers.service,
    menubarChoice,
  };
}
