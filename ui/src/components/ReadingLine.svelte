<script lang="ts">
  // The plan's current line on an iPhone Duo. A swipe scrolls the plan under it, and it
  // keeps its height on screen; a tap on it comments, a tap elsewhere brings that line to
  // it, and a hold or the `…` menu starts a selection that it ends. currentLine.ts decides
  // all of that; what moves every frame is written straight to the elements here.
  import { untrack } from "svelte";

  import { Button } from "$lib/components/ui/button/index.js";
  import { keepComposerInView } from "$lib/composerReveal.ts";
  import { createCurrentLine, type CurrentLineHost } from "$lib/currentLine.ts";

  interface Props extends CurrentLineHost {
    /** Bumped whenever the lines may have moved. */
    layoutRev: number;
    onCancel: () => void;
  }
  const props: Props = $props();

  let bandEl = $state<HTMLElement>();
  let faceEl = $state<HTMLElement>();
  let selectionEl = $state<HTMLElement>();
  let extentEl = $state<HTMLElement>();
  let selected = $state(0);
  let viewHeight = $state(0);
  let page = $state.raw({ first: 0, rest: 1 });

  // The props object itself, whose fields currentLine.ts reads live.
  // svelte-ignore state_referenced_locally
  const line = createCurrentLine(props, {
    lay(layout) {
      page = layout.page;
      viewHeight = layout.height;
      if (extentEl) extentEl.style.height = `${layout.extent}px`;
    },
    draw({ offset, height, held, selection }) {
      if (!bandEl || !faceEl) return;
      bandEl.style.transform = `translateY(${offset}px)`;
      bandEl.style.transition = held ? "none" : "";
      faceEl.style.height = `${height}px`;

      if (!selectionEl || !selection) return;
      selectionEl.style.transform = `translateY(${selection.top}px)`;
      selectionEl.style.height = `${selection.height}px`;
      selected = selection.count;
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
    void [props.anchor, selectionEl];
    untrack(line.followAnchor);
  });
</script>

{#if props.anchor}
  <div class="selection" aria-hidden="true" bind:this={selectionEl}></div>
{/if}
<!-- Room for the last line to come up to the reading position. -->
<div class="extent" bind:this={extentEl}></div>
<div class="rail" class:waiting={props.composing}>
  <div
    class="ramp"
    style:--first="{page.first}px"
    style:--rest="{page.rest}px"
    style:--stretch="{page.rest - page.first}px"
  >
    <div class="band" bind:this={bandEl}>
      <div class="face" data-reading-line bind:this={faceEl}>
        <div class="pane"></div>
        <button type="button" class="plus" aria-label="Add a comment" onclick={line.comment}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M8 3a.75.75 0 0 1 .75.75v3.5h3.5a.75.75 0 0 1 0 1.5h-3.5v3.5a.75.75 0 0 1-1.5 0v-3.5h-3.5a.75.75 0 0 1 0-1.5h3.5v-3.5A.75.75 0 0 1 8 3"
            />
          </svg>
        </button>
      </div>
    </div>
  </div>
</div>
{#if props.anchor}
  <div class="rail chip-rail">
    <div class="chip" role="group" aria-label="Selected lines" style:--view="{viewHeight}px">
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
  /* A thin pane of glass lying on the plan, a little taller than its line. */
  .face {
    --rim: 2px;
    position: absolute;
    inset-inline: 4px;
    box-sizing: content-box;
    padding-block: var(--rim);
    border-radius: calc(var(--radius) + 2.5px);
    transform: translateY(-50%);
    transition: height var(--dur-state) var(--ease-out);
  }
  /* The rim blurs what passes under it, and the middle stays clear to read. */
  .face::before,
  .face::after {
    content: "";
    position: absolute;
    inset: 0 var(--radius) auto;
    height: var(--rim);
    -webkit-backdrop-filter: blur(1.5px);
    backdrop-filter: blur(1.5px);
  }
  .face::after {
    inset-block: auto 0;
  }
  .pane {
    position: absolute;
    inset: 0;
    z-index: 1;
    border-radius: inherit;
    background: var(--glass-tint);
    box-shadow: var(--glass-edge), var(--glass-cast);
  }

  .selection {
    position: absolute;
    inset: 0 0 auto;
    z-index: 1;
    pointer-events: none;
    background: var(--accent-wash);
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
  .chip-rail {
    z-index: 5;
  }
  .chip {
    position: absolute;
    top: calc(var(--view) - 44px - 1.25rem);
    right: 0.75rem;
    display: flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.2rem 0.25rem 0.2rem 0.9rem;
    color: var(--ink-soft);
    font-size: var(--text-sm);
    white-space: nowrap;
    background: var(--paper-raised);
    border: 1px solid var(--rule-strong);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-chip);
  }
  .chip .metric {
    margin-inline-end: 0.5rem;
  }
  .chip :global(button) {
    min-width: 44px;
    height: 44px;
    padding-inline: 0.8rem;
  }
</style>
