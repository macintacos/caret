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

const LINK = "http://caret.localhost:42718/?review=r1";

const band = async ($: Engine) => {
  const ui = await $.ui.mount(BAND);
  const text = (await ui.find({ type: "Text" }))?.text;
  await ui.unmount();
  return text;
};

const link = async ($: Engine) => {
  const ui = await $.ui.mount(BAND);
  const href = (await ui.find({ type: "Link" }))?.props?.href;
  await ui.unmount();
  return href;
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const until = async (condition: () => boolean) => {
  while (!condition()) await tick();
};

type On = Parameters<Parameters<typeof test>[1]>[1];

const engineUi = (on: On, env: Record<string, string> = {}) => {
  mock.env(on, env);
  on("ui.render", ($, e) => {
    const { Text } = $.ui.resolve(e);
    return <Text>engine</Text>;
  });
  on("session.id", () => ({ value: "session-a" }));
};

test("the band links review_plan's pending review and its button opens it", async ($, on) => {
  engineUi(on);
  let approve = () => {};
  on("tool.call", () => new Promise((resolve) => (approve = () => resolve({ result: {} }))));
  const runs: (readonly string[])[] = [];
  on("process.run", (_, e) => {
    runs.push(e.argv);
    return { value: { exitCode: 0, stdout: `${LINK}\n`, stderr: "" } };
  });

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
  await tick();
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");
  expect(await link($)).toBe(LINK);
  expect(runs[0]?.slice(2)).toEqual(["band-link", "--session", "mcp-session-a"]);
  expect(runs[0]?.[0]).toBe("bash");
  expect(runs[0]?.[1]?.endsWith("/bin/caret")).toBe(true);

  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "open in browser" });
  await ui.unmount();
  expect(runs[1]?.slice(2)).toEqual(["band-link", "--session", "mcp-session-a", "--open"]);

  approve();
  await review;
  expect(await band($)).toBe("engine");
});

test("the band shows while caret holds the ExitPlanMode permission request", async ($, on) => {
  engineUi(on);
  let decide = () => {};
  let hold = () => {};
  const held = new Promise<void>((resolve) => (hold = resolve));
  on("classic.PermissionRequest", () => {
    hold();
    return new Promise((resolve) => (decide = () => resolve({})));
  });
  const runs: (readonly string[])[] = [];
  on("process.run", (_, e) => {
    runs.push(e.argv);
    return { value: { exitCode: 0, stdout: LINK, stderr: "" } };
  });

  const request = $.classic.PermissionRequest({
    tool_name: "ExitPlanMode",
    tool_input: {},
    session_id: "session-b",
  });
  await held;
  await tick();
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");
  expect(runs[0]?.slice(2)).toEqual(["band-link", "--session", "session-b"]);

  decide();
  await request;
  expect(await band($)).toBe("engine");
});

test("no band shows when caret answers with no link", async ($, on) => {
  engineUi(on);
  let approve = () => {};
  on("tool.call", () => new Promise((resolve) => (approve = () => resolve({ result: {} }))));
  on("process.run", () => ({ value: { exitCode: 0, stdout: "", stderr: "" } }));

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
  await tick();
  expect(await band($)).toBe("engine");
  approve();
  await review;
});

test("a review resolves with its result when caret cannot run", async ($, on) => {
  engineUi(on);
  let approve = () => {};
  on("tool.call", () => new Promise((resolve) => (approve = () => resolve({ result: { ok: 1 } }))));
  on("process.run", () => ({ deny: "no" }));

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
  await tick();
  expect(await band($)).toBe("engine");
  approve();
  expect(await review).toEqual({ result: { ok: 1 } });
});

test("a link that arrives after the review ended draws no band", async ($, on) => {
  engineUi(on);
  let approve = () => {};
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let hold = () => {};
  const held = new Promise<void>((resolve) => (hold = resolve));
  on("tool.call", () => {
    hold();
    return new Promise((resolve) => (approve = () => resolve({ result: {} })));
  });
  on("process.run", async () => {
    await answered;
    return { value: { exitCode: 0, stdout: LINK, stderr: "" } };
  });

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
  await held;
  approve();
  await review;
  answer();
  await tick();
  expect(await band($)).toBe("engine");
});

test("a review that fails clears the band", async ($, on) => {
  engineUi(on);
  let fail = () => {};
  on("tool.call", () => new Promise((_, reject) => (fail = () => reject(new Error("timeout")))));
  on("process.run", () => ({ value: { exitCode: 0, stdout: LINK, stderr: "" } }));

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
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
    return { value: { exitCode: 0, stdout: LINK, stderr: "" } };
  });

  const outer = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
  const inner = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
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

// ---- under Rex ----

const REX = { REX_BLOCK: "block:b1" };

/** A caret whose band-link answers LINK, and prints `complaint` for --open. */
const recordCaret = (on: On, complaint = "") => {
  const runs: string[][] = [];
  on("process.run", (_, e) => {
    const args = e.argv.slice(2);
    runs.push([...args]);
    const stdout = args.includes("--open") ? complaint : args[0] === "band-link" ? LINK : "";
    return { value: { exitCode: 0, stdout, stderr: "" } };
  });
  return runs;
};

const OPEN = ["band-link", "--session", "mcp-session-a", "--open"];

test("in Rex the band itself is a button that opens the review", async ($, on) => {
  engineUi(on, REX);
  let approve = () => {};
  on("tool.call", () => new Promise((resolve) => (approve = () => resolve({ result: {} }))));
  const runs = recordCaret(on);

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
  await tick();
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");
  expect(await link($)).toBeUndefined();

  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "band" });
  await ui.unmount();
  expect(runs.at(-1)).toEqual(OPEN);

  approve();
  await review;
});

test("in Rex the pane is flagged while the band shows, then cleared once", async ($, on) => {
  engineUi(on, REX);
  let approve = () => {};
  on("tool.call", () => new Promise((resolve) => (approve = () => resolve({ result: {} }))));
  const runs = recordCaret(on);
  const flags = () => runs.filter(([command]) => command === "rex-status");

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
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
  let approve = () => {};
  on("tool.call", () => new Promise((resolve) => (approve = () => resolve({ result: {} }))));
  const started: string[] = [];
  const done: string[] = [];
  let land = () => {};
  const landed = new Promise<void>((resolve) => (land = resolve));
  on("process.run", async (_, e) => {
    const args = e.argv.slice(2);
    started.push(args.join(" "));
    if (args[0] === "rex-status" && args.length === 1) await landed;
    done.push(args.join(" "));
    const stdout = args[0] === "band-link" ? LINK : "";
    return { value: { exitCode: 0, stdout, stderr: "" } };
  });

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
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

test("a press Rex could not serve shows caret's explanation", async ($, on) => {
  engineUi(on, REX);
  let approve = () => {};
  on("tool.call", () => new Promise((resolve) => (approve = () => resolve({ result: {} }))));
  recordCaret(on, "Rex could not open the plan on your device.\n");
  const toasts: string[] = [];
  on("ui.toast", (_, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
  await tick();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "open in browser" });
  await ui.unmount();
  await tick();
  expect(toasts).toEqual(["Rex could not open the plan on your device."]);

  approve();
  await review;
});

test("outside Rex the band links the review and flags no pane", async ($, on) => {
  engineUi(on);
  let approve = () => {};
  on("tool.call", () => new Promise((resolve) => (approve = () => resolve({ result: {} }))));
  const runs = recordCaret(on);

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
  await tick();
  expect(await link($)).toBe(LINK);
  approve();
  await review;
  await tick();
  expect(runs).toEqual([["band-link", "--session", "mcp-session-a"]]);
});

test("in Rex a plan-mode review also places the banner in the transcript, above the approval dialog", async ($, on) => {
  engineUi(on, REX);
  let decide = () => {};
  on("classic.PermissionRequest", () => new Promise((resolve) => (decide = () => resolve({}))));
  const runs = recordCaret(on);
  const placed: string[] = [];
  on("ui.place", (_, e) => {
    placed.push(e.id);
    return { value: { isPlaced: true, requestId: e.id } };
  });

  const request = $.classic.PermissionRequest({
    tool_name: "ExitPlanMode",
    tool_input: {},
    session_id: "session-b",
  });
  await until(() => placed.length === 1);
  await tick();
  const row = { plugin: "caret", component: "Placed", surface: "terminal" } as const;
  const props = { plugin: "caret", id: placed[0] ?? "" };
  const ui = await $.ui.mount({ ...row, props });
  expect((await ui.find({ type: "Text" }))?.text).toContain("🥕 CARET PLAN WAITING");
  await ui.press({ key: "band" });
  await ui.unmount();
  expect(runs.at(-1)).toEqual(["band-link", "--session", "session-b", "--open"]);
  // Claude Code reports the approval dialog as the pane's status itself.
  expect(runs.filter(([command]) => command === "rex-status")).toEqual([]);

  decide();
  await request;
  const after = await $.ui.mount({ ...row, props });
  expect((await after.find({ type: "Text" }))?.text ?? "").not.toContain("CARET PLAN WAITING");
  await after.unmount();
});

test("a flag clears when its own review ends, even after a plan-mode review took the band", async ($, on) => {
  engineUi(on, REX);
  let approve = () => {};
  on("tool.call", () => new Promise((resolve) => (approve = () => resolve({ result: {} }))));
  let decide = () => {};
  on("classic.PermissionRequest", () => new Promise((resolve) => (decide = () => resolve({}))));
  const runs = recordCaret(on);
  const flags = () => runs.filter(([command]) => command === "rex-status");
  let isPlaced = false;
  on("ui.place", (_, e) => {
    isPlaced = true;
    return { value: { isPlaced: true, requestId: e.id } };
  });

  const review = $.tool.call({ tool: "mcp__plugin_caret_caret__review_plan", plan: "" });
  await until(() => flags().length === 1);
  const request = $.classic.PermissionRequest({
    tool_name: "ExitPlanMode",
    tool_input: {},
    session_id: "session-b",
  });
  await until(() => isPlaced);
  await tick();

  approve();
  await review;
  await tick();
  expect(flags()).toEqual([["rex-status"], ["rex-status", "--clear"]]);
  expect(await band($)).toContain("🥕 CARET PLAN WAITING");

  decide();
  await request;
});
