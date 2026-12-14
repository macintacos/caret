// The skills a review's own session reported (PlanInput.sessionSkills), folded into
// what the adapter finds on disk. The host's report is what reaches the skills no
// skills dir holds — built into the host, or served remotely — so the daemon adds it
// per review, and a review whose session reported nothing is served the disk list
// alone.

import type { SessionSkill, SkillRef } from "@/lib/types.ts";

/** `listed`, then each reported skill whose name no listed row already offers. A
 * name the disk offers keeps the disk's row, whose origin the adapter can describe.
 * Descriptions stay behind: the list carries names only. */
export function withSessionSkills(
  listed: readonly SkillRef[],
  reported: readonly SessionSkill[] = [],
): SkillRef[] {
  const names = new Set(listed.map((skill) => skill.name));
  const extra = reported
    .filter((skill) => !names.has(skill.name))
    .map(({ name, origin }): SkillRef => ({ name, origin }));
  return [...listed, ...extra];
}

/** The description the session reported for exactly this row — same name and
 * origin — or null. */
export function reportedDescription(
  reported: readonly SessionSkill[] = [],
  skill: SkillRef,
): string | null {
  const hit = reported.find((s) => s.name === skill.name && s.origin === skill.origin);
  return hit?.description ?? null;
}
