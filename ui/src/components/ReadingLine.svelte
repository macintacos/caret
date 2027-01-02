<script lang="ts">
  // The plan's current line on an iPhone Duo. A swipe scrolls the plan under it, and it
  // keeps its height on screen; a tap on it comments, a tap elsewhere brings that line to
  // it, and a hold or the `…` menu starts a selection that it ends. currentLine.ts decides
  // all of that; what moves every frame is written straight to the elements here.
  import { type Snippet, untrack } from "svelte";

  import { Button } from "$lib/components/ui/button/index.js";
  import { keepComposerInView } from "$lib/composerReveal.ts";
  import { createCurrentLine, type CurrentLineHost } from "$lib/currentLine.ts";
  import { clipAround, type Cutout, RIM_PX } from "$lib/glass.ts";
  import Glass from "@/components/Glass.svelte";

  interface Props extends CurrentLineHost {
    /** Bumped whenever the lines may have moved. */
    layoutRev: number;
    /** What the source view can't lift over the glass: its comments. */
    cutouts: Cutout[];
    onCancel: () => void;
  }
  const props: Props = $props();

  let bandEl = $state<HTMLElement>();
  let faceEl = $state<HTMLElement>();
  let paneEl = $state<HTMLElement>();
  let extentEl = $state<HTMLElement>();
  let selected = $state(0);
  let viewHeight = $state(0);
  let page = $state.raw({ first: 0, rest: 1 });

  /** Where the pane last drawn lies in the plan. */
  let paneOver = { top: 0, height: 0 };
  function cutPane(): void {
    paneEl?.style.setProperty("--cuts", clipAround(props.cutouts, paneOver));
  }
  $effect(cutPane);

  // The props object itself, whose fields currentLine.ts reads live.
  // svelte-ignore state_referenced_locally
  const line = createCurrentLine(props, {
    lay(layout) {
      page = layout.page;
      viewHeight = layout.height;
      if (extentEl) extentEl.style.height = `${layout.extent}px`;
    },
    draw({ y, offset, height, held, selection }) {
      if (!bandEl || !faceEl || !paneEl) return;
      bandEl.style.transform = `translateY(${offset}px)`;
      bandEl.style.transition = held ? "none" : "";
      faceEl.style.height = `${height}px`;

      const up = selection?.up ?? 0;
      const down = selection?.down ?? 0;
      const above = up || height / 2;
      const below = down || height / 2;
      paneEl.style.top = `${offset - above - RIM_PX}px`;
      paneEl.style.bottom = `${-offset - below - RIM_PX}px`;
      paneOver = { top: y - above, height: above + below };
      cutPane();
      // An end at the current line eases with the band. One that reaches another line must not,
      // or it would come off that line.
      const easing = [up === 0 && "top", down === 0 && "bottom"].filter(Boolean).join();
      paneEl.style.transitionProperty = held ? "none" : easing || "none";
      selected = selection?.count ?? 0;
    },
  });
  export const { measure, placeThen, scrollStill, follow, jump, goToComment, keepScroll } = line;

  $effect(line.listen);

  let resizes = $state(0);
  $effect(() => {
    const observer = new ResizeObserver(() => resizes++);
    observer.observe(props.scroller);
    return () => observer.disconnect();
  });

  $effect(() => {
    void [props.layoutRev, props.content, bandEl, resizes, props.measureLines];
    untrack(line.place);
  });

  $effect(() => {
    if (!props.composing) return;
    const { scroller } = props;
    let kept: HTMLElement | null = null;
    let release = () => {};
    const keep = (card: HTMLElement | null) => {
      if (card === null || card === kept) return;
      release();
      kept = card;
      release = keepComposerInView(scroller, card, () =>
        line.lineTopAbove(card.getBoundingClientRect().top),
      );
    };
    // A new comment and the edit of a saved one can both be open.
    const onFocus = ({ target }: FocusEvent) =>
      keep(target instanceof Element ? target.closest<HTMLElement>(".composer") : null);

    keep(scroller.querySelector<HTMLElement>(".composer"));
    scroller.addEventListener("focusin", onFocus);
    return () => {
      release();
      scroller.removeEventListener("focusin", onFocus);
    };
  });

  $effect(() => {
    void [props.point, props.composing, props.commentFocused];
    untrack(() => line.followPoint());
  });

  $effect(() => {
    void props.anchor;
    untrack(line.followAnchor);
  });
</script>

<!-- Room for the last line to come up to the reading position. -->
<div class="extent" bind:this={extentEl}></div>
{#snippet onRamp(content: Snippet)}
  <div
    class="ramp"
    style:--first="{page.first}px"
    style:--rest="{page.rest}px"
    style:--stretch="{page.rest - page.first}px"
  >
    {@render content()}
  </div>
{/snippet}
{#snippet pane()}
  <div class="pane" bind:this={paneEl}>
    <Glass held={props.anchor != null} />
  </div>
{/snippet}
{#snippet band()}
  <div class="band" bind:this={bandEl}>
    <div class="face" data-reading-line style:padding-block="{RIM_PX}px" bind:this={faceEl}>
      <button type="button" class="plus" aria-label="Add a comment" onclick={line.comment}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M8 3a.75.75 0 0 1 .75.75v3.5h3.5a.75.75 0 0 1 0 1.5h-3.5v3.5a.75.75 0 0 1-1.5 0v-3.5h-3.5a.75.75 0 0 1 0-1.5h3.5v-3.5A.75.75 0 0 1 8 3"
          />
        </svg>
      </button>
    </div>
  </div>
{/snippet}
<!-- The preview's comments come later in the page at 1, so they lie over the pane and under
     the "+". -->
<div class="rail pane-rail" class:waiting={props.composing}>{@render onRamp(pane)}</div>
<div class="rail" class:waiting={props.composing}>{@render onRamp(band)}</div>
{#if props.anchor}
  <div class="rail bar-rail">
    <div class="bar" role="group" aria-label="Selected lines" style:--view="{viewHeight}px">
      <span class="metric" role="status">{selected} {selected === 1 ? "line" : "lines"}</span>
      <Button variant="secondary" class="float-chip" onclick={props.onCancel}>Cancel</Button>
      <Button onclick={line.comment}>Comment</Button>
    </div>
  </div>
{/if}

<style>
  .rail {
    position: sticky;
    top: 0;
    left: 0;
    z-index: 2;
    height: 0;
  }
  .pane-rail {
    z-index: 1;
  }
  .rail.waiting {
    visibility: hidden;
  }

  /* The browser brings the band down to its reading position in step with its own scroll,
     which a script would trail. */
  .ramp {
    animation-name: to-reading-position;
    animation-timing-function: linear;
    animation-fill-mode: both;
    animation-timeline: scroll();
    animation-range: 0px var(--stretch);
  }
  @keyframes to-reading-position {
    from {
      transform: translateY(var(--first));
    }
    to {
      transform: translateY(var(--rest));
    }
  }

  .extent {
    position: absolute;
    top: 0;
    width: 1px;
    visibility: hidden;
  }

  .band {
    position: absolute;
    inset: 0 0 auto;
    pointer-events: none;
    transition: transform var(--dur-state) var(--ease-out);
  }
  /* Outside the band, whose easing would carry the end on a selection's first line with it. */
  .pane {
    position: absolute;
    left: var(--glass-left);
    width: var(--glass-width);
    pointer-events: none;
    transition-duration: var(--dur-state);
    transition-timing-function: var(--ease-out);
  }
  .face {
    position: absolute;
    left: var(--glass-left);
    width: var(--glass-width);
    box-sizing: content-box;
    transform: translateY(-50%);
    transition: height var(--dur-state) var(--ease-out);
  }

  .plus {
    position: absolute;
    top: 50%;
    left: 2.5px;
    z-index: 1;
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: none;
    border-radius: var(--radius);
    background: var(--accent);
    color: var(--accent-ink);
    fill: currentColor;
    pointer-events: auto;
    transform: translateY(-50%);
  }
  .plus::after {
    content: "";
    position: absolute;
    inset: -11px;
  }
  .plus:active {
    background: var(--accent-face-press);
  }

  /* Over a code block's keys, which stand at 4 and come later in the page. */
  .bar-rail {
    z-index: 5;
  }
  /* Opaque, as the comment box is, and as far from the plan's foot as from its sides. */
  .bar {
    --pad: 4px;
    position: absolute;
    top: calc(var(--view) - 4px);
    left: var(--glass-left);
    width: var(--glass-width);
    display: flex;
    align-items: center;
    gap: 0.25rem;
    padding: var(--pad);
    padding-inline-start: 0.9rem;
    color: var(--ink-soft);
    font-size: var(--text-sm);
    white-space: nowrap;
    background: var(--paper-raised);
    border-radius: calc(var(--key-radius) + var(--pad));
    box-shadow: var(--glass-edge), var(--glass-cast);
    translate: 0 -100%;
  }
  .bar .metric {
    margin-inline-end: auto;
  }
  .bar :global(button) {
    min-width: 44px;
    height: 44px;
    padding-inline: 0.8rem;
  }
</style>
