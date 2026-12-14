// OpenCode's skill enumerator: the names a reviewer may cite in feedback, for the
// feedback editors' `/` completion (EXC-1176). Two kinds of name, in the same
// best-effort, strictly read-only posture as install.ts: OpenCode's commands, and
// the skills it loads.
//
// The enumerations read file and directory NAMES only; nothing a command or skill
// author wrote reaches the UI on that route. The description readers are a SECOND,
// on-demand route that DOES open one file, for the reviewer who highlighted that
// one name and asked what it is — only its frontmatter `description` crosses,
// never its body (EXC-1186).
//
// Commands are config-dir-rooted. Both the canonical `commands/` and the legacy
// singular `command/` are read, because OpenCode loads out of either (paths.ts §
// COMMAND_DIRNAME) and the question here is what the agent can reach, not what caret
// wrote — a user's own `command/foo.md` is a live `/foo`. On a name collision the
// canonical dir wins, matching caret's own write preference.
//
// Skills mirror OpenCode v2's own discovery (checked against 2.5.1): its
// Claude-compatible `.claude/skills` and `.agents/skills` roots, then its config
// dirs' `skill/` and `skills/`, each global before the project's. Project dirs are
// the review cwd and its ancestors up to the git root. Skills bundled inside the
// OpenCode binary, and extra paths from the config file's `skills` key, are absent
// here; the v2 plugin reports them with the plan (`hostSkills`).

import { access, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

import { commandDirs, opencodeConfigDir } from "@/adapters/opencode/paths.ts";
import { containedFile, descriptionOf } from "@/lib/skill-doc.ts";
import type { SkillRef } from "@/lib/types.ts";

/** The command names under one dir: each `.md` file's path minus the extension,
 * separators normalised to `/`. Empty when the dir is absent or unreadable. */
async function commandNamesUnder(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir, { recursive: true });
  } catch {
    return []; // dir absent or unreadable — no commands from here.
  }
  return entries
    .filter((rel) => rel.endsWith(".md"))
    .map((rel) => rel.slice(0, -".md".length).split(sep).join("/"));
}

/**
 * Every command the OpenCode session can reach, named the way OpenCode names one:
 * its path under the command dir minus the `.md` (`caret.md` → `caret`, a stale
 * `caret:debug.md` → `caret:debug`), and names a nested command by its path.
 *
 * Sorted by name so the list is the same on every machine. Never throws: an
 * absent or unreadable command dir yields nothing.
 */
export async function readOpencodeCommands(): Promise<SkillRef[]> {
  const perDir = await Promise.all(commandDirs(opencodeConfigDir()).map(commandNamesUnder));
  // Canonical dir first, so its entry survives a same-name collision.
  const names = new Set(perDir.flat());
  return [...names].sort().map((name): SkillRef => ({ name, origin: "command" }));
}

/**
 * One command's own `description`, for the completion preview panel — null when
 * the command has none, which is an ordinary answer rather than an error.
 *
 * The command dirs are tried canonical-first and the FILE decides, not the
 * description: the first dir holding `<name>.md` is the command OpenCode loads, so
 * a canonical file with no description answers null rather than letting a shadowed
 * legacy file describe it. That is `readOpencodeCommands`' collision preference,
 * applied to the same question one route over.
 *
 * Never throws, and never touches anything outside the dir it picked. Each command
 * dir is its own containment root, which is what makes a `../` safe in a name that
 * arrived from the browser — and a nested command legitimately carries a `/`, so
 * one is ordinary input here rather than a hypothetical. The search for the file
 * IS the contained resolve (`containedFile`), so the untrusted name is resolved
 * once, under the one rule, rather than joined raw to probe and checked only after.
 */
export async function readOpencodeCommandDescription(name: string): Promise<string | null> {
  const relative = `${name}.md`;
  for (const dir of commandDirs(opencodeConfigDir())) {
    const abs = await containedFile(dir, relative);
    if (abs !== null) return descriptionOf(abs);
  }
  return null;
}

/** The file whose presence makes a directory a skill. */
const SKILL_FILE = "SKILL.md";

/** How many levels below a root OpenCode looks for a SKILL.md. */
const MAX_SKILL_DEPTH = 6;

/** A directory entry, with a symlink resolved to what it points at. */
interface Entry {
  name: string;
  path: string;
  kind: "file" | "dir" | "other";
}

/** The entries of `dir` OpenCode's skill scan looks at: everything but dot-names
 * and `node_modules`. Empty when `dir` is absent or unreadable. */
async function scanEntries(dir: string): Promise<Entry[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const visible = names.filter((name) => !name.startsWith(".") && name !== "node_modules");
  return Promise.all(
    visible.map(async (name): Promise<Entry> => {
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      const kind = info?.isFile() ? "file" : info?.isDirectory() ? "dir" : "other";
      return { name, path, kind };
    }),
  );
}

/** The skill documents under `root`, found the way OpenCode's own scan finds them:
 * a directory holding a SKILL.md is one skill and is not descended into, and a
 * `.md` file directly in the root is a skill too. Breadth-first, to the same depth
 * OpenCode stops at. */
async function skillFilesUnder(root: string): Promise<string[]> {
  const found: string[] = [];
  const queue = [{ dir: root, depth: 0 }];
  for (const { dir, depth } of queue) {
    const entries = await scanEntries(dir);
    const doc = entries.find((e) => e.kind === "file" && e.name === SKILL_FILE);
    if (doc) {
      found.push(doc.path);
      continue;
    }
    if (depth === 0) {
      found.push(
        ...entries.filter((e) => e.kind === "file" && e.name.endsWith(".md")).map((e) => e.path),
      );
    }
    if (depth < MAX_SKILL_DEPTH) {
      queue.push(
        ...entries.filter((e) => e.kind === "dir").map((e) => ({ dir: e.path, depth: depth + 1 })),
      );
    }
  }
  return found.sort();
}

/** The id OpenCode gives the skill document at `file` under `root`: a top-level
 * `.md` file is named by its basename, a SKILL.md by its directory. */
function skillId(root: string, file: string): string {
  return dirname(file) === root && basename(file) !== SKILL_FILE
    ? basename(file, ".md")
    : basename(dirname(file));
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** `cwd` and its ancestors up to the git root that holds it (or the filesystem
 * root outside a repository), outermost first. */
async function projectDirs(cwd: string): Promise<string[]> {
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(dir);
    if (dirname(dir) === dir || (await exists(join(dir, ".git")))) break;
  }
  return dirs.reverse();
}

/** Every root OpenCode loads skills from for a session in `cwd`, lowest
 * precedence first: a later root's skill replaces an earlier one's of the same id. */
async function skillRoots(cwd: string, home: string): Promise<string[]> {
  const project = await projectDirs(cwd);
  const each = (dirs: string[], sub: string) => dirs.map((dir) => join(dir, sub));
  const compatible = [
    join(home, ".claude"),
    ...each(project, ".claude"),
    join(home, ".agents"),
    ...each(project, ".agents"),
  ];
  const config = [opencodeConfigDir(), ...each(project, ".opencode")];
  return [
    ...each(compatible, "skills"),
    ...config.flatMap((dir) => [join(dir, "skill"), join(dir, "skills")]),
  ];
}

/** Each skill id OpenCode loads for a session in `cwd`, mapped to the document
 * that wins it. */
async function skillDocs(cwd: string, home: string): Promise<Map<string, string>> {
  const roots = await skillRoots(cwd, home);
  const perRoot = await Promise.all(roots.map(skillFilesUnder));
  const docs = new Map<string, string>();
  roots.forEach((root, i) => {
    for (const file of perRoot[i] ?? []) docs.set(skillId(root, file), file);
  });
  return docs;
}

/**
 * Every skill an OpenCode session in `cwd` loads, named by the id OpenCode gives
 * it. Sorted by name, one entry per name. Never throws: an absent or unreadable
 * root contributes nothing.
 */
export async function readOpencodeSkills(cwd: string, home = homedir()): Promise<SkillRef[]> {
  const names = [...(await skillDocs(cwd, home)).keys()].sort();
  return names.map((name): SkillRef => ({ name, origin: "skill" }));
}

/**
 * One skill's own `description`, read from the document OpenCode would load for
 * that name — null when it has none or no root offers the name. `name` arrives
 * from the browser but only selects among documents the scan itself found, so it
 * never becomes part of a path.
 */
export async function readOpencodeSkillDescription(
  cwd: string,
  name: string,
  home = homedir(),
): Promise<string | null> {
  const doc = (await skillDocs(cwd, home)).get(name);
  return doc === undefined ? null : descriptionOf(doc);
}
