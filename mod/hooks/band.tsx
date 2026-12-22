// Claude Code's plan-waiting band. caret's CLI owns the link — host, port, login token —
// and the band's on/off setting, so nothing here repeats caret's rules.
import type { Hook, PluginState, Register } from "claude-code";
import { atom, read, update } from "claude-code";

// `rexCue` is null outside Rex.
type Shown = NonNullable<PluginState["caret"]["band"]>;

// What a wait adds in Rex beside the band. While review_plan runs, Claude Code reports itself
// working, so caret flags the pane. ExitPlanMode's approval dialog flags the pane itself but
// hides the band, so the banner also goes in the transcript above the dialog. That row,
// `$.ui.place` and its `Placed` component, is what needs Claude Code 2.1.314.
type RexCue = NonNullable<Shown["rexCue"]>;
type HookDollar = Parameters<Hook<"tool.call">>[0];

const band = atom({ plugin: "caret", key: "band" } as const, null as Shown | null);

// $.process.run takes no shell, and Windows cannot exec bin/caret's shebang. The timeout
// must outlast caret's boot plus the longer of band-link's review poll
// (src/commands/band-link.ts) and the three `rex` calls --open can make, 4 s each.
const caret = ($: HookDollar, ...args: string[]) =>
  $.process.run(["bash", `${$.plugin.root}/bin/caret`, ...args], { timeoutMs: 15_000 });

const openReview = async ($: HookDollar, session: string) => {
  const opened = await caret($, "band-link", "--session", session, "--open").catch(() => null);
  // caret prints a line only when it could not reach the reader's device.
  const complaint =
    opened?.exitCode === 0
      ? opened.stdout.trim()
      : "caret: open failed. Run caret doctor to see why.";
  if (complaint) $.ui.toast(complaint);
};

const raiseCue = async ($: HookDollar, cue: RexCue, owner: string) => {
  if (cue === "flag") await caret($, "rex-status");
  else await $.ui.place({ id: owner });
};

// A row draws nothing once its band is gone, so only the flag needs taking down.
const lowerCue = async ($: HookDollar, cue: RexCue) => {
  if (cue === "flag") await caret($, "rex-status", "--clear");
};

// A band that breaks must never hold up the review: pass the event on.
const passThrough = <E, R>(_: unknown, e: E, next: (e: E) => R) => next(e);

type Wait = { session: string; signal: AbortSignal; rexCue: RexCue };

const bandWhile = async <T,>(
  $: HookDollar,
  { session, signal, rexCue }: Wait,
  review: () => Promise<T>,
): Promise<T> => {
  // Waits overlap (a backgrounded review_plan, then another call): each clears only its own band.
  const owner = crypto.randomUUID();
  let settled = false;
  let raised: Promise<void> | undefined;
  const clear = async () => {
    settled = true;
    await update($, band, (cur) => (cur?.owner === owner ? null : cur));
    const cueRaised = raised;
    raised = undefined;
    // Lowered only once raised, so a quick decision never leaves a flag behind, and not
    // awaited, so it never holds up the review.
    void cueRaised?.then(() => lowerCue($, rexCue)).catch(() => {});
  };
  // An interrupt aborts the signal; nothing promises it settles `review`.
  const onAbort = () => void clear();
  signal.addEventListener("abort", onAbort, { once: true });
  // Not awaited: the review never waits on the band.
  void caret($, "band-link", "--session", session).then(
    async ({ stdout }) => {
      const url = stdout.trim();
      // Another mod or an organization's policy can refuse the read.
      const inRex = Boolean(await $.env.get("REX_BLOCK").catch(() => undefined));
      if (!url || settled) return;
      if (inRex) raised = raiseCue($, rexCue, owner).catch(() => {});
      await update($, band, () => ({ session, url, owner, rexCue: inRex ? rexCue : null }));
      // The review can end while the band is being written.
      if (settled) await clear();
    },
    () => {},
  );
  try {
    return await review();
  } finally {
    signal.removeEventListener("abort", onAbort);
    await clear();
  }
};

type Elements = ReturnType<Parameters<Hook<"ui.render">>[0]["ui"]["resolve"]>;
type Viewport = { isFullscreen?: boolean };
type BannerProps = { shown: Shown; viewport: Viewport | undefined; open: () => void };

// A Rex pane can be on another device, where the link's loopback address goes nowhere. A
// press runs caret here instead, and Rex tunnels the page to that device. Only fullscreen
// rendering takes clicks, so without it the banner stays a link.
const banner = (ui: Elements, { shown, viewport, open }: BannerProps) => {
  const label = (
    <ui.Text bold color="inverseText" backgroundColor="warning">
      {" 🥕 CARET PLAN WAITING FOR YOUR REVIEW "}
    </ui.Text>
  );
  if (!shown.rexCue || !viewport?.isFullscreen) return <ui.Link href={shown.url}>{label}</ui.Link>;
  return (
    <ui.Button key="band" plain onPress={open}>
      {label}
    </ui.Button>
  );
};

export const register: Register = (on) => {
  on("tool.call", { tool: "mcp__plugin_caret_caret__review_plan" }, async ($, e, next) => {
    // The `mcp-` prefix is src/commands/mcp.ts's session id; keep the two in sync.
    const session = `mcp-${await $.session.id()}`;
    return bandWhile($, { session, signal: next.signal, rexCue: "flag" }, () => next(e));
  }).catch(passThrough);
  // caret's own PermissionRequest hook sits beneath this one and holds the plan until a decision.
  on("classic.PermissionRequest", { tool_name: "ExitPlanMode" }, ($, e, next) =>
    bandWhile($, { session: e.session_id, signal: next.signal, rexCue: "row" }, () => next(e)),
  ).catch(passThrough);
  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const shown = await read($, band);
    if (e.props.hasSurvey || shown === null) return next(e);
    const ui = $.ui.resolve(e);
    const open = () => void openReview($, shown.session);
    return (
      <ui.Box gap={1}>
        {banner(ui, { shown, viewport: e.viewport, open })}
        {/* A bare digit in an empty prompt presses a band Button. */}
        <ui.Button hotkey="1" plain onPress={open}>
          open in browser
        </ui.Button>
      </ui.Box>
    );
  });
  on("ui.render", { component: "Placed", props: { plugin: "caret" } }, async ($, e, next) => {
    const shown = await read($, band);
    if (shown?.owner !== e.props.id) return next(e);
    const ui = $.ui.resolve(e);
    const { viewport } = e;
    return (
      <ui.Box gap={1}>
        {banner(ui, { shown, viewport, open: () => void openReview($, shown.session) })}
        {/* The dialog has the keys, so a click is the only press to offer. */}
        {viewport?.isFullscreen ? <ui.Text dimColor>click to open in browser</ui.Text> : null}
      </ui.Box>
    );
  });
};
