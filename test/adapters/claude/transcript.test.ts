import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claudeAdapter } from "@/adapters/claude/index.ts";
import { readTranscriptSkills } from "@/adapters/claude/transcript.ts";

// Claude Code records the skills a session can reach as a `skill_listing` attachment
// in its transcript — built-in and remote skills included, which no skills dir holds.
// Each full listing replaces the last; a non-initial one adds to it.

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "caret-claude-transcript-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** One transcript line holding a skill listing of `names`, each described as
 * `about <name>`. */
function listing(names: string[], isInitial = true): string {
  const content = names.map((name) => `- ${name}: about ${name}`).join("\n");
  return JSON.stringify({
    type: "attachment",
    attachment: { type: "skill_listing", content, isInitial, names, skillCount: names.length },
  });
}

async function transcript(lines: string[]): Promise<string> {
  const path = join(tmp, "session.jsonl");
  await writeFile(path, `${lines.join("\n")}\n`);
  return path;
}

test("reads the session's latest skill listing, with each skill's description", async () => {
  const path = await transcript([
    listing(["old"]),
    JSON.stringify({ type: "user", message: { content: "skill_listing" } }),
    listing(["update-config", "superpowers:brainstorming"]),
  ]);
  expect(await readTranscriptSkills(path)).toEqual([
    { name: "update-config", origin: "session", description: "about update-config" },
    {
      name: "superpowers:brainstorming",
      origin: "session",
      description: "about superpowers:brainstorming",
    },
  ]);
});

test("adds a later non-initial listing to the full one before it", async () => {
  const path = await transcript([listing(["a"]), listing(["b"], false)]);
  expect((await readTranscriptSkills(path))?.map((s) => s.name)).toEqual(["a", "b"]);
});

test("yields undefined for a transcript with no listing, or none at all", async () => {
  expect(await readTranscriptSkills(await transcript(["{}", "not json"]))).toBeUndefined();
  expect(await readTranscriptSkills(join(tmp, "absent.jsonl"))).toBeUndefined();
});

test("the adapter reads the transcript the hook names", async () => {
  const path = await transcript([listing(["dataviz"])]);
  const stdin = JSON.stringify({ transcript_path: path, tool_input: { plan: "# P" } });
  expect(await claudeAdapter.readSessionSkills?.(stdin)).toEqual([
    { name: "dataviz", origin: "session", description: "about dataviz" },
  ]);
});

test("the adapter reports nothing for a hook that names no transcript", async () => {
  expect(await claudeAdapter.readSessionSkills?.("{}")).toBeUndefined();
  expect(await claudeAdapter.readSessionSkills?.("not json")).toBeUndefined();
});
