// Claude Code's own record of the skills a session can reach. The session transcript
// carries a `skill_listing` attachment naming every skill the model is offered —
// skills built into Claude Code and skills served remotely included, neither of which
// any skills dir holds — so it is the one source that matches the session's own `/`
// list. Each full listing replaces the one before it; a non-initial one adds to it.
//
// This is Claude Code's internal transcript format, read best-effort: anything it
// cannot read yields undefined, and the review offers what skills.ts finds on disk.

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

import type { SessionSkill } from "@/lib/types.ts";

/** The attachment type that carries a skill listing. */
const LISTING = "skill_listing";

/** The origin a transcript-reported skill carries: the session named it, and nothing
 * on disk says whether it is built in, remote, or a plugin's. */
const SESSION_ORIGIN = "session";

/** A `skill_listing` attachment's fields, unknown until narrowed: this is another
 * tool's JSON. */
interface ListingAttachment {
  type?: unknown;
  isInitial?: unknown;
  names?: unknown;
  content?: unknown;
}

/** The skill listing `line` holds, or undefined. The substring test skips the JSON
 * parse for every other line of what can be a very long file. */
function listingOn(line: string): ListingAttachment | undefined {
  if (!line.includes(`"${LISTING}"`)) return undefined;
  try {
    const attachment = (JSON.parse(line) as { attachment?: ListingAttachment }).attachment;
    return attachment?.type === LISTING ? attachment : undefined;
  } catch {
    return undefined;
  }
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** The description a listing's `- <name>: <description>` line gives `name`. Matched by
 * the whole name, since a plugin skill's name carries a `:` of its own. */
function describedIn(lines: readonly string[], name: string): string | undefined {
  const prefix = `- ${name}: `;
  return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
}

/**
 * Every skill the session behind the transcript at `path` was last offered, each with
 * the description its listing gave. Undefined when the file is unreadable or holds no
 * listing. Never throws.
 */
export async function readTranscriptSkills(path: string): Promise<SessionSkill[] | undefined> {
  let skills: Map<string, string | undefined> | undefined;
  try {
    // ponytail: reads the whole transcript once per review; seek from the end if a
    // long session's submit latency shows.
    for await (const line of createInterface({
      input: createReadStream(path),
      crlfDelay: Infinity,
    })) {
      const listing = listingOn(line);
      if (!listing || !isStringArray(listing.names)) continue;
      if (listing.isInitial !== false || skills === undefined) skills = new Map();
      const lines = typeof listing.content === "string" ? listing.content.split("\n") : [];
      for (const name of listing.names) skills.set(name, describedIn(lines, name));
    }
  } catch {
    return undefined;
  }
  if (skills === undefined) return undefined;
  return [...skills].map(([name, description]) =>
    description === undefined
      ? { name, origin: SESSION_ORIGIN }
      : { name, origin: SESSION_ORIGIN, description },
  );
}
