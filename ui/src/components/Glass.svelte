<script lang="ts">
  // A thin pane of glass lying on the plan's text. Clear, it points at a line; held, it covers
  // the lines held for a comment. It fills the box its parent or its `style` gives it.
  import { RIM_PX } from "$lib/glass.ts";

  interface Props {
    held?: boolean;
    /** The open comment box stands under it. */
    joined?: boolean;
    /** It moves over --dur-state rather than at once. */
    glide?: boolean;
    line?: number;
    style?: string;
  }
  const { held = false, joined = false, glide = false, line, style }: Props = $props();
</script>

<div
  class="glass"
  class:held
  class:joined
  data-glass={held ? "held" : "clear"}
  data-line={line}
  data-glide={glide ? "" : undefined}
  aria-hidden="true"
  {style}
  style:--rim="{RIM_PX}px"
>
  <span class="fill"></span>
  <span class="edge"></span>
</div>

<style>
  .glass {
    --top-corner: calc(var(--radius) + 2.5px);
    --foot-corner: var(--top-corner);
    position: absolute;
    inset: 0;
    border-radius: var(--top-corner) var(--top-corner) var(--foot-corner) var(--foot-corner);
    pointer-events: none;
    transition: border-radius var(--dur-state) var(--ease-out);
  }
  .glass.joined {
    --top-corner: 14px;
    --foot-corner: 4px;
  }
  .glass[data-glide] {
    transition-property: border-radius, top, right, bottom, left, width, height;
  }
  /* The rim blurs what passes under it, and the middle stays clear to read. */
  .glass::before,
  .glass::after {
    content: "";
    position: absolute;
    inset: 0 var(--top-corner) auto;
    height: var(--rim);
    -webkit-backdrop-filter: blur(1.5px);
    backdrop-filter: blur(1.5px);
  }
  .glass::after {
    inset: auto var(--foot-corner) 0;
  }

  .fill,
  .edge {
    position: absolute;
    inset: 0;
    border-radius: inherit;
  }
  /* --cuts leaves out what should lie over the glass and can't (clipAround in lib/glass.ts). */
  .fill {
    background: var(--glass-tint);
    transition: background-color var(--dur-state) var(--ease-out);
    clip-path: var(--cuts, none);
  }
  .held > .fill {
    background: var(--accent-wash);
  }
  .edge {
    box-shadow: var(--glass-edge), var(--glass-cast);
  }

  @media (forced-colors: active) {
    .glass {
      outline: 1px solid CanvasText;
    }
  }
</style>
