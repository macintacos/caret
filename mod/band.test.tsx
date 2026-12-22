import type { Engine } from "claude-code/testing";
import { expect, mock, test } from "claude-code/testing";

const BAND = {
  plugin: "caret",
  component: "AbovePrompt",
  surface: "terminal",
  props: {
    hasSurvey: false,
    isWorking: true,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 9 },
    view: {},
  },
} as const;

const FULLSCREEN = { columns: 80, rows: 24, isFullscreen: true } as const;
const MAIN_SCREEN = { ...FULLSCREEN, isFullscreen: false } as const;

const LINK = "http://caret.localhost:42718/?review=r1";

const band = async ($: Engine) => {
  const ui = await $.ui.mount(BAND);
  const text = (await ui.find({ type: "Text" }))?.text;
  await ui.unmount();
  return text;
};

type Site = Parameters<Engine["ui"]["mount"]>[0];

const link = async ($: Engine, site: Site = BAND) => {
  const ui = await $.ui.mount(site);
  const href = (await ui.find({ type: "Link" }))?.props?.href;
  await ui.unmount();
  return href;
};

const press = async ($: Engine, site: Site, key: string) => {
  const ui = await $.ui.mount(site);
  await ui.press({ key });
  await ui.unmount();
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const until = async (condition: () => boolean) => {
  while (!condition()) await tick();
};

type On = Parameters<Parameters<typeof test>[1]>[1];

const engineUi = (on: On, env: Record<string, string> | "refused" = {}) => {
  if (env === "refused") on("env.get", () => ({ deny: "no" }));
  else mock.env(on, env);
  on("ui.render", ($, e) => {
    const { Text } = $.ui.resolve(e);
    return <Text>engine</Text>;
  });
  on("session.id", () => ({ value: "session-a" }));
};

/** Holds a review_plan call open until the returned function approves it. */
const holdReview = (on: On, result = {}): (() => void) => {
  let approve = () => {};
  const approved = new Promise<void>((resolve) => (approve = resolve));
  on("tool.call", () => approved.then(() => ({ result })));
  return approve;
};

const startReview = ($: Engine) =>
  $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });

/** Holds a plan-mode permission request open until the returned function decides it. */
const holdPlanMode = (on: On): (() => void) => {
  let decide = () => {};
  const decided = new Promise<void>((resolve) => (decide = resolve));
  on("classic.PermissionRequest", () => decided.then(() => ({})));
  return decide;
};

const startPlanMode = ($: Engine) =>
  $.classic.PermissionRequest({
    tool_name: "ExitPlanMode",
    tool_input: {},
    session_id: "session-b",
  });

const answer = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: "" } });

/** A caret whose band-link prints LINK, and whose --open answers `opened`. */
const recordCaret = (on: On, opened: ReturnType<typeof answer> | { deny: string } = answer("")) => {
  const runs: string[][] = [];
  on("process.run", (_, e) => {
    const args = e.argv.slice(2);
    runs.push([...args]);
    if (args.includes("--open")) return opened;
    return answer(args[0] === "band-link" ? LINK : "");
  });
  return runs;
};

const OPEN = ["band-link", "--session", "mcp-session-a", "--open"];

test("the band links review_plan's pending review and its button opens it", async ($, on) => {
  engineUi(on);
  const approve = holdReview(on);
  const runs: (readonly string[])[] = [];
  on("process.run", (_, e) => {
    runs.push(e.argv);
    return answer(`${LINK}\n`);
  });

  const review = startReview($);
  await tick();
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");
  expect(await link($)).toBe(LINK);
  expect(runs[0]?.slice(2)).toEqual(["band-link", "--session", "mcp-session-a"]);
  expect(runs[0]?.[0]).toBe("bash");
  expect(runs[0]?.[1]?.endsWith("/bin/caret")).toBe(true);

  await press($, BAND, "open in browser");
  expect(runs[1]?.slice(2)).toEqual(OPEN);

  approve();
  await review;
  expect(await band($)).toBe("engine");
});

test("the band shows while caret holds the ExitPlanMode permission request", async ($, on) => {
  engineUi(on);
  const decide = holdPlanMode(on);
  const runs = recordCaret(on);

  const request = startPlanMode($);
  await tick();
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");
  expect(runs[0]).toEqual(["band-link", "--session", "session-b"]);

  decide();
  await request;
  expect(await band($)).toBe("engine");
});

test("no band shows when caret answers with no link", async ($, on) => {
  engineUi(on);
  const approve = holdReview(on);
  on("process.run", () => answer(""));

  const review = startReview($);
  await tick();
  expect(await band($)).toBe("engine");
  approve();
  await review;
});

test("a review resolves with its result when caret cannot run", async ($, on) => {
  engineUi(on);
  const approve = holdReview(on, { ok: 1 });
  on("process.run", () => ({ deny: "no" }));

  const review = startReview($);
  await tick();
  expect(await band($)).toBe("engine");
  approve();
  expect(await review).toEqual({ result: { ok: 1 } });
});

test("a link that arrives after the review ended draws no band", async ($, on) => {
  engineUi(on);
  const approve = holdReview(on);
  let print = () => {};
  const printed = new Promise<void>((resolve) => (print = resolve));
  on("process.run", async () => {
    await printed;
    return answer(LINK);
  });

  const review = startReview($);
  await tick();
  approve();
  await review;
  print();
  await tick();
  expect(await band($)).toBe("engine");
});

test("a review that ends while its band is being written leaves no band up", async ($, on) => {
  engineUi(on);
  const approve = holdReview(on);
  recordCaret(on);
  let writes = 0;
  let land = () => {};
  const landed = new Promise<void>((resolve) => (land = resolve));
  on("state.set", async (_, e, next) => {
    if (writes++ === 0) await landed;
    return next(e);
  });

  const review = startReview($);
  await until(() => writes === 1);
  approve();
  await review;
  land();
  await tick();
  expect(await band($)).toBe("engine");
});

test("a review that fails clears the band", async ($, on) => {
  engineUi(on);
  let fail = () => {};
  on("tool.call", () => new Promise((_, reject) => (fail = () => reject(new Error("timeout")))));
  recordCaret(on);

  const review = startReview($);
  await tick();
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");
  fail();
  await expect(review).rejects.toThrow();
  expect(await band($)).toBe("engine");
});

test("a call refused while another review waits leaves that review's band up", async ($, on) => {
  engineUi(on);
  const approvals: Array<() => void> = [];
  on("tool.call", () => new Promise((resolve) => approvals.push(() => resolve({ result: {} }))));
  let calls = 0;
  let answerInner = () => {};
  const innerAnswered = new Promise<void>((resolve) => (answerInner = resolve));
  on("process.run", async () => {
    if (calls++ > 0) await innerAnswered;
    return answer(LINK);
  });

  const outer = startReview($);
  const inner = startReview($);
  while (approvals.length < 2) await tick();
  await tick();
  approvals[1]?.();
  await inner;
  answerInner();
  await tick();
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");

  approvals[0]?.();
  await outer;
  expect(await band($)).toBe("engine");
});

test("the band links the review when the environment cannot be read", async ($, on) => {
  engineUi(on, "refused");
  const approve = holdReview(on);
  recordCaret(on);

  const review = startReview($);
  await tick();
  expect(await link($)).toBe(LINK);
  approve();
  await review;
});

// What a press of "open in browser" shows, by how caret answers it.
const PRESSES = [
  {
    name: "a press Rex could not serve shows caret's explanation",
    opened: answer("Rex could not open the plan on your device.\n"),
    toast: "Rex could not open the plan on your device.",
  },
  {
    name: "a press caret exits non-zero on points at caret doctor",
    opened: answer("", 127),
    toast: "caret: open failed. Run caret doctor to see why.",
  },
  {
    name: "a press that cannot run caret points at caret doctor",
    opened: { deny: "no" },
    toast: "caret: open failed. Run caret doctor to see why.",
  },
];

for (const { name, opened, toast } of PRESSES) {
  test(name, async ($, on) => {
    engineUi(on);
    const approve = holdReview(on);
    recordCaret(on, opened);
    const toasts: string[] = [];
    on("ui.toast", (_, e) => {
      toasts.push(e.text);
      return { value: undefined };
    });

    const review = startReview($);
    await tick();
    await press($, BAND, "open in browser");
    await tick();
    expect(toasts).toEqual([toast]);

    approve();
    await review;
  });
}

// ---- under Rex ----

const REX = { REX_BLOCK: "block:b1" };

/** Records the id of each row placed in the transcript. */
const recordRows = (on: On) => {
  const placed: string[] = [];
  on("ui.place", (_, e) => {
    placed.push(e.id);
    return { value: { isPlaced: true, requestId: e.id } };
  });
  return placed;
};

const row = (id = "") =>
  ({
    plugin: "caret",
    component: "Placed",
    surface: "terminal",
    props: { plugin: "caret", id },
  }) as const;

test("in Rex with fullscreen rendering the band itself is a button that opens the review", async ($, on) => {
  engineUi(on, REX);
  const approve = holdReview(on);
  const runs = recordCaret(on);

  const review = startReview($);
  await tick();
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");
  const site = { ...BAND, viewport: FULLSCREEN };
  expect(await link($, site)).toBeUndefined();
  await press($, site, "band");
  expect(runs.at(-1)).toEqual(OPEN);

  approve();
  await review;
});

test("in Rex without fullscreen rendering, which takes no clicks, the band links the review", async ($, on) => {
  engineUi(on, REX);
  const approve = holdReview(on);
  recordCaret(on);

  const review = startReview($);
  await tick();
  expect(await link($, { ...BAND, viewport: MAIN_SCREEN })).toBe(LINK);
  expect(await link($, BAND)).toBe(LINK);

  approve();
  await review;
});

test("in Rex the pane is flagged while the band shows, then cleared once", async ($, on) => {
  engineUi(on, REX);
  const approve = holdReview(on);
  const runs = recordCaret(on);
  const flags = () => runs.filter(([command]) => command === "rex-status");

  const review = startReview($);
  await until(() => flags().length === 1);
  expect(flags()).toEqual([["rex-status"]]);
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");

  approve();
  await review;
  await until(() => flags().length === 2);
  await tick();
  expect(flags()).toEqual([["rex-status"], ["rex-status", "--clear"]]);
});

test("the flag is cleared only after it was set, however slowly that lands", async ($, on) => {
  engineUi(on, REX);
  const approve = holdReview(on);
  const started: string[] = [];
  const done: string[] = [];
  let land = () => {};
  const landed = new Promise<void>((resolve) => (land = resolve));
  on("process.run", async (_, e) => {
    const args = e.argv.slice(2);
    started.push(args.join(" "));
    if (args[0] === "rex-status" && args.length === 1) await landed;
    done.push(args.join(" "));
    return answer(args[0] === "band-link" ? LINK : "");
  });

  const review = startReview($);
  await until(() => started.includes("rex-status"));
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");
  approve();
  await review;
  await tick();
  expect(started).not.toContain("rex-status --clear");
  land();
  await until(() => done.includes("rex-status --clear"));
  expect(done.slice(-2)).toEqual(["rex-status", "rex-status --clear"]);
});

test("outside Rex the band links the review and flags no pane", async ($, on) => {
  engineUi(on);
  const approve = holdReview(on);
  const runs = recordCaret(on);

  const review = startReview($);
  await tick();
  expect(await link($, { ...BAND, viewport: FULLSCREEN })).toBe(LINK);
  approve();
  await review;
  await tick();
  expect(runs).toEqual([["band-link", "--session", "mcp-session-a"]]);
});

test("in Rex a plan-mode review also places the banner in the transcript, above the approval dialog", async ($, on) => {
  engineUi(on, REX);
  const decide = holdPlanMode(on);
  const runs = recordCaret(on);
  const placed = recordRows(on);

  const request = startPlanMode($);
  await until(() => placed.length === 1);
  await tick();
  const site = { ...row(placed[0]), viewport: FULLSCREEN };
  const ui = await $.ui.mount(site);
  expect((await ui.find({ type: "Text" }))?.text).toContain("🥕 CARET PLAN WAITING");
  expect(await ui.find({ type: "Text", text: /click to open/ })).toBeDefined();
  await ui.press({ key: "band" });
  await ui.unmount();
  expect(runs.at(-1)).toEqual(["band-link", "--session", "session-b", "--open"]);
  // Claude Code reports the approval dialog as the pane's status itself.
  expect(runs.filter(([command]) => command === "rex-status")).toEqual([]);

  decide();
  await request;
  const after = await $.ui.mount(site);
  expect((await after.find({ type: "Text" }))?.text ?? "").not.toContain("CARET PLAN WAITING");
  await after.unmount();
});

test("in Rex without fullscreen rendering the transcript banner is a link with no click hint", async ($, on) => {
  engineUi(on, REX);
  const decide = holdPlanMode(on);
  recordCaret(on);
  const placed = recordRows(on);

  const request = startPlanMode($);
  await until(() => placed.length === 1);
  await tick();
  const site = row(placed[0]);
  expect(await link($, { ...site, viewport: MAIN_SCREEN })).toBe(LINK);
  expect(await link($, site)).toBe(LINK);
  const ui = await $.ui.mount({ ...site, viewport: MAIN_SCREEN });
  expect(await ui.find({ type: "Text", text: /click to open/ })).toBeUndefined();
  await ui.unmount();

  decide();
  await request;
});

test("a flag clears when its own review ends, even after a plan-mode review took the band", async ($, on) => {
  engineUi(on, REX);
  const approve = holdReview(on);
  const decide = holdPlanMode(on);
  const runs = recordCaret(on);
  const flags = () => runs.filter(([command]) => command === "rex-status");
  const placed = recordRows(on);

  const review = startReview($);
  await until(() => flags().length === 1);
  const request = startPlanMode($);
  await until(() => placed.length === 1);
  await tick();

  approve();
  await review;
  await tick();
  expect(flags()).toEqual([["rex-status"], ["rex-status", "--clear"]]);
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");

  decide();
  await request;
});
