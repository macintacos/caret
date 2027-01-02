<script lang="ts" module>
  import type { Mark, Move } from "$lib/glass.ts";

  /** A mark as drawn, and how it got there from where it was. */
  export type Drawn<M extends Mark = Mark> = M & Move;
</script>

<script lang="ts">
  // The glass over the plan's lines and the bar on the keyboard's line, in either view. The
  // plan's own "+", comments and code keys lie over it. A Duo's current line, which moves with
  // the scroll, is ReadingLine.svelte's.
  import {
    clipAround,
    type Cutout,
    type GlassEdges,
    type MainPane,
    RIM_PX,
  } from "$lib/glass.ts";
  import Glass from "@/components/Glass.svelte";

  interface Props {
    edges: GlassEdges;
    main: Drawn<MainPane> | null;
    /** A clear pane beside the held one. */
    second: Drawn | null;
    /** The keyboard's line. */
    cursor: Drawn | null;
    /** The open comment box stands under the held pane. */
    joined: boolean;
    /** What the source view can't lift over the glass: its "+" and its comments. */
    cutouts: Cutout[];
  }
  const { edges, main, second, cursor, joined, cutouts }: Props = $props();

  /** How far the bar stops short of its line's ends. */
  const BAR_GAP_PX = 3;

  function box({ top, height, wide }: Mark): string {
    const at = { left: edges.left, top: top - RIM_PX };
    const size = { width: wide ? edges.wide : edges.width, height: height + 2 * RIM_PX };
    const sides = Object.entries({ ...at, ...size }).map(([side, px]) => `${side}: ${px}px`);
    return [...sides, `--cuts: ${clipAround(cutouts, { top, height })}`].join("; ");
  }
</script>

<div class="layer" aria-hidden="true">
  {#if main}
    <Glass
      held={main.held}
      joined={joined && main.held}
      glide={main.glide}
      line={main.start.line}
      style={box(main)}
    />
  {/if}
  {#if second}
    <Glass glide={second.glide} line={second.start.line} style={box(second)} />
  {/if}
  {#if cursor}
    <div
      class="bar"
      data-ink-bar
      data-line={cursor.start.line}
      data-glide={cursor.glide ? "" : undefined}
      style:left="{edges.left + 2}px"
      style:top="{cursor.top + BAR_GAP_PX}px"
      style:height="{cursor.height - 2 * BAR_GAP_PX}px"
    ></div>
  {/if}
</div>

<style>
  /* Stuck to the plan's side and not its top, so it scrolls with the lines and stays put when
     the plan scrolls sideways. */
  .layer {
    position: sticky;
    left: 0;
    z-index: 1;
    height: 0;
    pointer-events: none;
  }
  .bar {
    position: absolute;
    width: 3px;
    border-radius: 2px;
    background: var(--ink);
  }
  .bar[data-glide] {
    transition: top var(--dur-state) var(--ease-out), height var(--dur-state) var(--ease-out);
  }
  @media (forced-colors: active) {
    .bar {
      background: CanvasText;
    }
  }
</style>
