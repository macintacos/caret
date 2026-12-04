// The answers a finished interactive `caret install` recorded: the file store, the
// decision over which questions a run asks, and the merge into the next record.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  type AnswersStore,
  chooserAnswers,
  createAnswersStore,
  type InstallAnswers,
  installFrom,
  nextAnswers,
  planQuestions,
  type QuestionInput,
  type QuestionPlan,
} from "@/commands/install/answers.ts";
import type { InstallTarget } from "@/commands/install/targets.ts";

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "caret-install-answers-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** Write a record verbatim, so a test can plant a malformed one the real reader must cope with. */
async function plant(body: unknown): Promise<AnswersStore> {
  const file = join(tmp, "install-answers.json");
  await Bun.write(file, typeof body === "string" ? body : JSON.stringify(body));
  return createAnswersStore(file);
}

const RECORD: InstallAnswers = {
  agents: { claude: true, opencode: true, pi: false },
  service: "always-on",
  menubar: true,
};

// --- the store -------------------------------------------------------------------

test("a missing, unparseable, or invalid record reads as no answers", async () => {
  expect(createAnswersStore(join(tmp, "absent.json")).read()).toBeUndefined();
  expect((await plant("{ not json")).read()).toBeUndefined();
  expect((await plant({ agents: "claude" })).read()).toBeUndefined();
  expect((await plant({ ...RECORD, service: "sometimes" })).read()).toBeUndefined();
  expect((await plant({ ...RECORD, agents: { claude: false } })).read()).toBeUndefined();
});

test("a written record reads back, privately", async () => {
  const file = join(tmp, "nested", "install-answers.json");
  const store = createAnswersStore(file);
  await store.write(RECORD);
  expect(store.read()).toEqual(RECORD);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
});

test("a write under a parent that is a file rejects", async () => {
  const blocker = join(tmp, "blocker");
  await Bun.write(blocker, "");
  await expect(
    createAnswersStore(join(blocker, "install-answers.json")).write(RECORD),
  ).rejects.toThrow();
});

// --- the decision ----------------------------------------------------------------

test("no record asks everything, opening on the detected agents", () => {
  expect(
    planQuestions({ recorded: undefined, detected: ["claude", "pi"], menubarAvailable: true }),
  ).toEqual({
    kind: "ask-all",
    defaults: { agents: ["claude", "pi"], service: undefined, menubar: true },
  });
});

test.each([
  {
    name: "a record confirms, its service and menubar the defaults",
    recorded: { agents: { claude: true }, service: "run-yourself", menubar: false },
    detected: ["claude"],
    menubarAvailable: true,
    missing: { agents: [], menubar: false },
    defaults: { agents: ["claude"], service: "run-yourself", menubar: false },
  },
  {
    name: "a detected agent with no answer is missing and checked",
    recorded: { agents: { claude: true }, service: "always-on", menubar: true },
    detected: ["claude", "pi"],
    menubarAvailable: true,
    missing: { agents: ["pi"], menubar: false },
    defaults: { agents: ["claude", "pi"], service: "always-on", menubar: true },
  },
  {
    name: "an agent answered no and still detected is not missing and unchecked",
    recorded: { agents: { claude: true, pi: false }, service: "always-on" },
    detected: ["claude", "pi"],
    menubarAvailable: false,
    missing: { agents: [], menubar: false },
    defaults: { agents: ["claude"], service: "always-on", menubar: true },
  },
  {
    name: "an agent answered yes and no longer detected stays checked",
    recorded: { agents: { opencode: true }, service: "always-on" },
    detected: [],
    menubarAvailable: false,
    missing: { agents: [], menubar: false },
    defaults: { agents: ["opencode"], service: "always-on", menubar: true },
  },
  {
    name: "an available menubar never answered is missing",
    recorded: { agents: { claude: true }, service: "always-on" },
    detected: ["claude"],
    menubarAvailable: true,
    missing: { agents: [], menubar: true },
    defaults: { agents: ["claude"], service: "always-on", menubar: true },
  },
] satisfies (QuestionInput & { name: string } & Omit<
    Extract<QuestionPlan, { kind: "confirm" }>,
    "kind"
  >)[])("$name", ({ recorded, detected, menubarAvailable, missing, defaults }) => {
  expect(planQuestions({ recorded, detected, menubarAvailable })).toEqual({
    kind: "confirm",
    recorded,
    missing,
    defaults,
  });
});

// --- the merge -------------------------------------------------------------------

test.each([
  ["a detected agent left unchecked answers false", undefined, ["pi"], [], { pi: false }],
  [
    "a recorded agent neither detected nor chosen answers false",
    { agents: { pi: true }, service: "always-on" },
    [],
    [],
    { pi: false },
  ],
  ["a chosen agent answers true", undefined, [], ["claude"], { claude: true }],
  ["an agent neither detected, recorded, nor chosen has no answer", undefined, [], [], {}],
] satisfies [string, InstallAnswers | undefined, InstallTarget[], InstallTarget[], object][])(
  "chooserAnswers: %s",
  (_l, recorded, detected, chosen, expected) => {
    expect(chooserAnswers(recorded, detected, chosen)).toEqual(expected);
  },
);

test("nextAnswers overlays this run on the previous record, keeping what it did not ask", () => {
  expect(
    nextAnswers(
      { agents: { claude: true, pi: false }, service: "always-on", menubar: false },
      { agents: { opencode: true }, service: "run-yourself" },
    ),
  ).toEqual({
    agents: { claude: true, pi: false, opencode: true },
    service: "run-yourself",
    menubar: false,
  });
});

test("nextAnswers omits menubar when neither run nor record has one", () => {
  expect(nextAnswers(undefined, { agents: { claude: true }, service: "always-on" })).toEqual({
    agents: { claude: true },
    service: "always-on",
  });
});

test("installFrom acts on the record's agents in registry order", () => {
  expect(
    installFrom(
      { agents: { pi: true, claude: true, opencode: false }, service: "always-on", menubar: false },
      true,
    ),
  ).toEqual({ targets: ["claude", "pi"], choice: "always-on", menubarChoice: "no" });
});

test("installFrom leaves the menubar as found when unavailable or unanswered", () => {
  expect(installFrom(RECORD, false).menubarChoice).toBe("as-found");
  expect(installFrom({ agents: { claude: true }, service: "always-on" }, true).menubarChoice).toBe(
    "as-found",
  );
});
