// Zod schemas for the daemon's request bodies. Split out of server.ts so the
// route handlers import the parsers instead of defining them inline; the
// leniency rationale for each schema stays with it below.

import { z } from "zod";

import type { Behavior, ConfigPatch, DraftBody, PlanInput, ResolveBody } from "@/lib/types.ts";

// Request-body schemas at the browser trust boundary. The schemas over routes that
// predate them are deliberately lenient — a malformed body degrades to the schema's
// fallback rather than rejecting, matching the cast-and-trust behavior they replace.
// ConfigPatchSchema is the one exception and says below why it rejects instead.

const ApproveVariantSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
});

/** Past this a reported skill list is not one: a harness with thousands of skills
 * is not one a reviewer scrolls, and the list rides every persisted review. */
const MAX_SESSION_SKILLS = 2000;

// POST /api/reviews: an incoming plan. Every field is optional and the whole
// object falls back to {} on a non-object body, mirroring the `req.json()
// .catch(() => ({}))` tolerance the body parser keeps — the router then defaults
// each absent field itself.
export const PlanInputSchema: z.ZodType<PlanInput> = z
  .object({
    sessionId: z.string().optional(),
    cwd: z.string().optional(),
    plan: z.string().optional(),
    // The agent's on-disk plan file, rewritten with the canonical text so the
    // agent's plan of record matches the review (see plan-file.ts). zod strips
    // unknown keys, so it must be declared here to survive the POST body parse.
    planFilePath: z.string().optional(),
    // The originating cmux pane (EXC-961). Both ids are required for a pane to
    // survive: a half-set pair would name a workspace without a surface, and
    // clearing at that granularity would hit panes unrelated to caret.
    cmux: z
      .object({ workspaceId: z.string().min(1), surfaceId: z.string().min(1) })
      .optional()
      .catch(undefined),
    // An empty or malformed list degrades to undefined ("declared none": the UI's
    // fallback renders, any acceptMode resolves) rather than failing the plan.
    approveVariants: z.array(ApproveVariantSchema).min(1).optional().catch(undefined),
    agent: z.string().min(1).optional().catch(undefined),
    // A malformed list degrades to undefined: the review still opens, offering only
    // what the adapter finds on disk.
    sessionSkills: z
      .array(
        z.object({
          name: z.string().min(1),
          origin: z.string().min(1),
          description: z.string().optional(),
        }),
      )
      .max(MAX_SESSION_SKILLS)
      .optional()
      .catch(undefined),
  })
  .catch({});

// POST /api/reviews/:id/file-refs: the candidate path strings the UI parsed from
// a plan, asking what each one resolves to. A non-array or non-object body
// degrades to an empty list (nothing resolves). The handler de-dupes, then caps
// how many it resolves.
//
// The cap is roomy because since EXC-916 every plausible path token inside inline
// code is offered, not only the ones ending in a known extension, so a long plan
// reaches several hundred distinct tokens and a tighter cap would silently drop
// citations from its tail. What the cap bounds is the MISS branch — a slash-free,
// file-shaped token costs a bounded basename walk of up to MAX_SCAN_ENTRIES
// dirents on top of the realpath and stat — and the same EXC-916 narrowing that
// made that walk rare is what makes this number affordable.
export const MAX_FILE_REFS = 1000;
export const FileRefsBodySchema = z
  .object({ paths: z.array(z.string()).catch([]) })
  .catch({ paths: [] });

// POST /api/reviews/:id/file-search: what the reviewer has typed after the `@`
// in a feedback editor, asking which files under the review's cwd match it. A
// non-string query degrades to the empty query, which lists rather than rejects
// — and costs LESS work than a deliberate one: the empty query trips the result
// cap after ~51 files, whereas a query that matches NOTHING is what spends the
// whole dirent budget.
//
// No `.max()` on the string: a field-level constraint trips the outer `.catch`
// and degrades the whole body. The length bound is MAX_SEARCH_QUERY_CHARS,
// applied inside `searchFiles` where it is exercisable without a request.
export const FileSearchBodySchema = z.object({ query: z.string().catch("") }).catch({ query: "" });

const BehaviorSchema: z.ZodType<Behavior> = z.enum(["allow", "deny"]);

// POST /api/reviews/:id/resolve. `behavior` falls back to "allow" unless the
// body explicitly says "deny" (fail-safe: an absent or garbled behavior never
// denies on its own). `acceptMode` is an opaque approve-variant id carried
// verbatim into the decision the hook reads — a non-string degrades to undefined
// at the field; `handleResolve` refuses an allow whose id the review didn't declare.
export const ResolveBodySchema: z.ZodType<ResolveBody> = z
  .object({
    behavior: BehaviorSchema.catch("allow"),
    feedback: z.string().optional(),
    acceptMode: z.string().optional().catch(undefined),
    // Per-field catch: a garbled version must not degrade the whole body, whose
    // fallback is an allow.
    version: z.number().int().positive().optional().catch(undefined),
  })
  .catch({ behavior: "allow" });

// `?version=N` on the hook's /decision and /expire calls. Anything unparseable is
// treated as absent, i.e. current.
export const VersionQuerySchema = z.coerce.number().int().positive().optional().catch(undefined);

// POST /api/config — the ONE schema here that rejects where its neighbours degrade.
// The routes above historically tolerated junk, so validating them must not tighten
// them; this route writes into the user's own config.toml over a loopback endpoint
// any local page can reach. Silently stripping an unrecognized key would make it a
// general write primitive that answers 200 to a body it did not honour — so
// `.strict()`, and the handler answers 400 (EXC-1206). `.strict()` applies at both
// levels, so an unknown key UNDER `updates` is refused too; an empty patch is
// deliberately a success.
export const ConfigPatchSchema: z.ZodType<ConfigPatch> = z
  .object({
    updates: z.object({ check: z.boolean() }).strict().optional(),
    review: z.object({ band: z.boolean() }).strict().optional(),
  })
  .strict();

// PUT /api/reviews/:id/draft. Each field is independently optional; the handler
// leaves an absent field untouched (`!= null`), so a draft-only write never
// wipes annotations and vice versa. An explicit null normalizes to undefined so
// a malformed null payload is treated as absent, not a clobber.
const LineAnnotationSchema = z
  .object({
    id: z.string(),
    // 1-based, inclusive line range into the stored plan version's text.
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    comment: z.string(),
    // Per-comment lifecycle from the ReviewStatus vocabulary. Optional so a draft
    // that predates the field round-trips; declared so zod does not strip it as an
    // unknown key.
    state: z.enum(["pending", "approved", "rejected", "expired"]).optional(),
  })
  .refine((a) => a.endLine >= a.startLine, { message: "endLine must be >= startLine" });
const LegacyAnnotationSchema = z.object({
  id: z.string(),
  blockId: z.string(),
  startOffset: z.number(),
  endOffset: z.number(),
  quote: z.string(),
  // The W3C TextQuoteSelector context is optional — an annotation persisted
  // before the hybrid anchor omits these and round-trips unchanged.
  prefix: z.string().optional(),
  suffix: z.string().optional(),
  comment: z.string(),
});
const AnnotationSchema = z.union([LineAnnotationSchema, LegacyAnnotationSchema]);

// A persisted, unsent composer scratch: the line-range anchor plus the retained
// text. The UI type's derivable `key` is not persisted (see PersistedScratch).
const PersistedScratchSchema = z
  .object({
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    text: z.string(),
  })
  .refine((s) => s.endLine >= s.startLine, { message: "endLine must be >= startLine" });

/** Finds the first annotations entry that claims the line-anchored shape
 * (carries `startLine` or `endLine`) but fails LineAnnotationSchema. A
 * malformed line anchor is a client bug and rejects with 400; everything else
 * keeps the body-level degrade tolerance. Returns the validation message, or
 * null when no entry claims the shape badly. */
export function malformedLineAnchor(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const anns = (raw as { annotations?: unknown }).annotations;
  if (!Array.isArray(anns)) return null;
  for (const a of anns) {
    if (typeof a !== "object" || a === null) continue;
    if (!("startLine" in a || "endLine" in a)) continue;
    const res = LineAnnotationSchema.safeParse(a);
    if (!res.success) return res.error.issues[0]?.message ?? "invalid line anchor";
  }
  return null;
}
const nullToUndefined = <T>(v: T | null | undefined): T | undefined => v ?? undefined;
export const DraftBodySchema: z.ZodType<DraftBody> = z
  .object({
    annotations: z.array(AnnotationSchema).nullish().transform(nullToUndefined),
    generalCommentDraft: z.string().nullish().transform(nullToUndefined),
    // Per-field catch so one malformed scratch degrades this field to absent
    // without clobbering a valid sibling field in the same body.
    composerScratches: z
      .array(PersistedScratchSchema)
      .nullish()
      .transform(nullToUndefined)
      .catch(undefined),
    // The version the scratches were composed against (optional for back-compat
    // with clients that don't send it); the daemon uses it to drop a stale write.
    version: z.number().int().min(1).nullish().transform(nullToUndefined).catch(undefined),
  })
  .catch({
    annotations: undefined,
    generalCommentDraft: undefined,
    composerScratches: undefined,
    version: undefined,
  });

/** Parse a request body that may be malformed JSON. A JSON parse failure
 * degrades to `{}`; a body that fails the schema degrades to the schema's
 * `.catch` fallback — these routes never rejected a bad body, they tolerated
 * it. */
export async function parseBody<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(await req.json().catch(() => ({})));
}
