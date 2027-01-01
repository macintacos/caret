<script lang="ts">
  // The top bar: the review's primary chrome. Holds the brand wordmark, the
  // local-build DevBadge, the ReviewSwitcher, the per-plan VersionLabel, the
  // NotifyBell, and the approve / reject / request-changes / settings controls
  // (approve is a SplitButton over the adapter-declared variants). Presentation
  // only — every action is a callback prop resolved by App.svelte, and the
  // approve control's shape is driven by the variant count, not the adapter id.
  import { approveLabel } from "$lib/approve.ts";
  import { onDuo } from "$lib/duo.ts";
  import { ariaKeyshortcutsFor } from "$lib/shortcuts/index.ts";
  import type { ApproveVariant, ApproveVariantId, ClientReview } from "@core/lib/types";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";
  import { Kbd } from "$lib/components/ui/kbd/index.js";
  import { Separator } from "$lib/components/ui/separator/index.js";
  import DevBadge from "@/components/DevBadge.svelte";
  import Icon from "@/components/Icon.svelte";
  import KbdCap from "@/components/KbdCap.svelte";
  import NotifyBell from "@/components/NotifyBell.svelte";
  import ReviewSwitcher from "@/components/ReviewSwitcher.svelte";
  import SplitButton from "@/components/SplitButton.svelte";
  import VersionLabel from "@/components/VersionLabel.svelte";

  interface Props {
    reviews: ClientReview[];
    active: ClientReview | null;
    busy: boolean;
    /** Remembered approve variant id; sets the primary button's id + label. */
    approveMode: ApproveVariantId;
    /** The active review's declared approve variants to render (labels/order/default). */
    variants: ApproveVariant[];
    /** True when the daemon runs from source; shows the "local build" badge. */
    isDev?: boolean;
    /** The active adapter's id ("claude" | "opencode" | "pi" | …), the environment the
     * UI adapts to (EXC-791). Exposed as data-source on the topbar so styling or
     * tooling can key off it; the approve control's shape is driven by the
     * variant count, not this. Absent until the health probe lands. */
    source?: string;
    /** How much unsent feedback is queued — the general-comment draft, committed
     * inline comments, and retained-but-unsent composer scratches (App.svelte's
     * shared pendingCount). Surfaced as a count on the Request-changes button so
     * the pending work is visible before they open the dialog; hidden at zero. */
    pendingCount: number;
    /** Ids of plans marked unread — arrivals and revisions that landed while
     * another plan was being read (EXC-411). Handed straight to the switcher,
     * which marks its trigger and the matching dropdown rows. */
    unread: string[];
    /** Arrival counter the switcher keys its dot animation on (EXC-411). */
    arrivals: number;
    onSelect: (id: string) => void;
    onApprove: (mode: ApproveVariantId) => void;
    onRequestChanges: () => void;
    /** Reject the plan: deny with a concise "wait for the user" message and no
     * inline comments (EXC-685). Guarded for pending comments in App.svelte. */
    onReject: () => void;
    /** Starts a selection at the plan's current line; undefined where a pointer or a key
     * is the way to. */
    onSelectLines?: () => void;
    /** Open the Settings modal (theme switching). Persistent chrome, like the
     * bell — reachable whether or not a review is active (EXC-730). */
    onOpenSettings: () => void;
    /** Whether the shortcut-hint key-cap hints are shown (EXC-826). When off, the
     * inline a/r caps hide; the shortcuts themselves still fire. */
    showShortcutHints: boolean;
    /** Whether a newer caret is waiting (EXC-1207) — dots the settings gear and names
     * the state in its accessible label. */
    updatePending?: boolean;
  }
  let {
    reviews,
    active,
    busy,
    approveMode,
    variants,
    isDev = false,
    source,
    pendingCount,
    unread,
    arrivals,
    onSelect,
    onApprove,
    onRequestChanges,
    onReject,
    onSelectLines,
    onOpenSettings,
    showShortcutHints,
    updatePending = false,
  }: Props = $props();
</script>

<header class="topbar" data-source={source}>
  <div class="lead">
    <span class="brand" title="caret">
      <span class="brand-caret" aria-hidden="true">^</span><span class="brand-word">caret</span>
    </span>
    <DevBadge {isDev} />
    <Separator orientation="vertical" style="height: 1.4rem; min-height: 0" />
    {#if active}
      <ReviewSwitcher {reviews} activeId={active.id} {unread} {arrivals} {onSelect} />
      <VersionLabel version={active.version} />
    {/if}
  </div>

  {#if active}
    <!-- The verdicts share one well, like a remote's row of keys. -->
    <div class="actions tray tray-submit" class:busy>
      <!-- Same neutral cap as Request changes, differentiated only by warming to
           danger on hover (.cap-danger-hover), the one place red belongs in the row. Reject always routes
           through a confirm dialog, so the resting button stays low-key. -->
      <Button
        variant="secondary"
        class="reject float-chip cap-danger-hover"
        onclick={onReject}
        disabled={busy}
        aria-keyshortcuts={ariaKeyshortcutsFor("actions.reject")}
      >
        <Icon name="x" size={14} />
        Reject
        {#if showShortcutHints}
          <!-- Both caps typed, so the shift glyph is the shared icon, never a ⇧
               char. -->
          <Kbd aria-hidden="true"><KbdCap key="shift" /><KbdCap key="R" /></Kbd>
        {/if}
      </Button>

      <Button
        variant="secondary"
        class="request float-chip"
        onclick={onRequestChanges}
        disabled={busy}
        aria-keyshortcuts={ariaKeyshortcutsFor("actions.requestChanges")}
      >
        {@render requestChangesLabel()}
      </Button>

      <!-- Below --w-narrow the Reject + Request-changes buttons collapse in here;
           below --w-tight Approve joins them. Which rows show is CSS, so the trigger
           carries the pending count that Request changes would otherwise hide. -->
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant="secondary"
              size="icon"
              class="overflow-trigger float-chip"
              aria-label={pendingCount > 0 ? `More actions, ${pendingCount} pending` : "More actions"}
              disabled={busy}
            >
              <Icon name="ellipsis" size={16} />
              {#if pendingCount > 0}
                <!-- Visual only: the trigger's own aria-label carries the count
                     (an element's aria-label replaces its subtree for naming, so
                     a label here would never be announced). -->
                <Badge
                  variant="secondary"
                  class="count count-attention metric overflow-count"
                  aria-hidden="true"
                >
                  {pendingCount}
                </Badge>
              {/if}
            </Button>
          {/snippet}
        </DropdownMenu.Trigger>
        <!-- On a Duo the key stands mid-row, so the menu would reach the screen's edge. -->
        <DropdownMenu.Content align="end" collisionPadding={onDuo() ? 8 : 0}>
          {#if onSelectLines}
            <DropdownMenu.Item class="overflow-select" onSelect={onSelectLines}>
              Select lines
            </DropdownMenu.Item>
            <DropdownMenu.Separator />
          {/if}
          <!-- CSS-hidden above --w-tight, where the inline Approve control shows
               these instead. The remembered/default variant leads. -->
          {#each variants as v (v.id)}
            <!-- Deferred like Request changes below: the approve confirm is a
                 dismissible dialog (Modal kind="dialog"), so it must open after
                 this menu has closed or the menu's interact-outside dismisses it. -->
            <DropdownMenu.Item class="overflow-approve" onSelect={() => setTimeout(() => onApprove(v.id), 0)}>
              <Icon name="check" size={14} />
              {@render variantLabel(v)}
              <!-- Only the remembered variant carries the `a` cap — it's the row
                   the `a` shortcut (onApprove(approveMode)) actually fires. -->
              {#if v.id === approveMode && showShortcutHints}
                <Kbd class="menu-key" aria-hidden="true">a</Kbd>
              {/if}
            </DropdownMenu.Item>
          {/each}
          <DropdownMenu.Separator class="overflow-approve-sep" />
          <!-- Deferred for the same reason as the approve rows. Reject below is an
               alertdialog, which ignores outside-interaction, so it fires directly. -->
          <DropdownMenu.Item class="overflow-request" onSelect={() => setTimeout(onRequestChanges, 0)}>
            {@render requestChangesLabel("menu-key")}
          </DropdownMenu.Item>
          <DropdownMenu.Item variant="destructive" onSelect={() => onReject()}>
            <Icon name="x" size={14} />
            Reject
            <!-- All three verdicts carry a cap once they collapse in here. -->
            {#if showShortcutHints}
              <Kbd class="menu-key" aria-hidden="true"
                ><KbdCap key="shift" /><KbdCap key="R" /></Kbd
              >
            {/if}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>

      <!-- A single variant means a binary approve (e.g. an OpenCode session,
           EXC-791) with nothing to choose between, so it drops the split button's
           toggle half. The variant rows stay here, approve-specific, and render into
           SplitButton's portal — the scoped .v-* styles still reach them because the
           scope hash rides the elements. The slot wrapper is what hides the whole
           control ≤ --w-tight. -->
      <div class="approve-slot">
        {#if variants.length <= 1}
          <Button
            variant="default"
            class="approve"
            onclick={() => onApprove(approveMode)}
            disabled={busy}
            aria-keyshortcuts={ariaKeyshortcutsFor("actions.approve")}
          >
            <Icon name="check" size={14} />
            {approveLabel(approveMode, variants)}
            {#if showShortcutHints}<Kbd aria-hidden="true">a</Kbd>{/if}
          </Button>
        {:else}
          <SplitButton
            onclick={() => onApprove(approveMode)}
            optionsLabel="Approve options"
            keyshortcuts={ariaKeyshortcutsFor("actions.approve")}
            disabled={busy}
          >
            <Icon name="check" size={14} />
            {approveLabel(approveMode, variants)}
            {#if showShortcutHints}<Kbd aria-hidden="true">a</Kbd>{/if}
            {#snippet menu()}
              {#each variants as v (v.id)}
                <DropdownMenu.Item class="approve-variant" onSelect={() => onApprove(v.id)}>
                  {@render variantLabel(v)}
                </DropdownMenu.Item>
              {/each}
            {/snippet}
          </SplitButton>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Always visible, pinned right in both layouts (see .bell-slot below). -->
  <div class="bell-slot tray">
    <NotifyBell />
    <!-- The update state rides the button's accessible name — a dot a screen reader
         can't reach is not a notification — so the dot itself is decorative.

         onclick WRAPS the callback rather than passing it by reference: bare, the
         click hands its MouseEvent to whatever optional parameter the callback
         declares, and a `() => void` prop type does not catch it. -->
    <Button
      variant="secondary"
      size="icon"
      class="settings float-chip"
      aria-label={updatePending ? "Settings — update available" : "Settings"}
      aria-keyshortcuts={ariaKeyshortcutsFor("actions.settings")}
      onclick={() => onOpenSettings()}
    >
      <span class="gear-stack">
        <Icon name="settings" size={16} />
        {#if updatePending}<span class="dot" aria-hidden="true"></span>{/if}
      </span>
    </Button>
  </div>
</header>

<!-- Request changes wears the same face inline and in the overflow menu; only the
     cap's placement class differs (a menu row's cap is pushed to the row's end). -->
{#snippet requestChangesLabel(kbdClass?: string)}
  <Icon name="corner-up-left" size={14} />
  Request changes
  {#if pendingCount > 0}
    <Badge
      variant="secondary"
      class="count count-attention metric"
      aria-label="{pendingCount} pending comment{pendingCount === 1 ? '' : 's'}"
    >
      {pendingCount}
    </Badge>
  {/if}
  {#if showShortcutHints}<Kbd class={kbdClass} aria-hidden="true">r</Kbd>{/if}
{/snippet}

<!-- One approve variant's two lines, rendered in both menus that list them (the
     overflow menu and the split button's own). -->
{#snippet variantLabel(v: ApproveVariant)}
  <span class="v-col">
    <span class="v-label">{v.label}</span>
    {#if v.description}<span class="v-note">{v.description}</span>{/if}
  </span>
{/snippet}

<style>
  /* Cut straight into the window's body, so it has no face or rule of its own, and
     the outline beside the plan reads as the same surface. */
  .topbar {
    display: flex;
    align-items: center;
    gap: 1rem;
    /* Trimmed by the beds' pad. The shorter bottom spaces the trays from the
       plan pane's top edge. */
    padding: calc(0.7rem - var(--well-top)) var(--bar-inset) calc(0.4rem - var(--well-foot));
    position: relative;
    z-index: 30;
    /* As a grid item of .shell, the default min-width:auto would expand the track
       to fit content — the row would feel no shrink pressure and the controls would
       overflow off-screen. This pins the topbar to the viewport instead. */
    min-width: 0;
  }
  /* Yields first: when the controls need room the plan title truncates rather than
     pushing them off-screen. */
  .lead {
    --lead-min: 10rem;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
    flex: 1 1 auto;
  }
  /* The trigger is a shadcn Button, whose base carries `shrink-0`. Left at that it
     never yields, so the lead shrank *past* it and the trigger spilled under the
     action chips — its .title cap is a vw, which knows nothing about how much room
     the controls left. Making it shrinkable hands the pressure to .title, which
     ellipsizes. */
  .lead :global(.switcher-trigger) {
    flex-shrink: 1;
    /* Enough name left to tell two plans apart. Raising it spills the trigger back
       under the controls, so topbar-overflow.e2e.ts's sweep bounds this number. */
    min-width: var(--lead-min);
  }
  .lead :global(.switcher-tray) {
    min-width: calc(var(--lead-min) + 2 * var(--well-pad));
  }
  .brand {
    font-family: var(--font-display);
    font-weight: 600;
    font-size: var(--text-xl);
    letter-spacing: -0.01em;
    color: var(--ink);
    white-space: nowrap;
  }
  .brand-caret {
    font-family: var(--font-mono);
    color: var(--accent);
    margin-right: 0.05em;
  }
  .actions {
    display: flex;
    margin-left: auto;
    /* Never shrink — the lead truncates first, so the controls stay full-size. */
    flex-shrink: 0;
  }
  /* Buttons carry their own disabled dimming (shadcn disabled:opacity-50); this
     just hardens the whole cluster against clicks while a verdict is in flight. */
  .actions.busy {
    pointer-events: none;
  }
  /* With no review active this is the only right-side group, so its own auto margin
     pins it. With a review, `.actions` already owns one — two auto margins in a flex
     row split the free space and strand this cluster mid-row, which is what the
     override below prevents. */
  .bell-slot {
    margin-left: auto;
    /* Bell + Settings stay visible at every width — the lead truncates first. */
    flex-shrink: 0;
  }
  .actions + .bell-slot {
    margin-left: 0;
  }

  /* The X glyph reads danger-red at rest (the reject affordance); on hover the chip
     fills with danger, so the glyph flips to the key's label ink to stay legible on it. */
  .actions :global(.reject .icon) {
    color: var(--danger);
  }
  .actions :global(.reject:not(:disabled):is(:hover, :focus-visible) .icon) {
    color: inherit;
  }
  /* The ⇧ inside the key cap is an .icon too, and a keycap derives its hue from
     currentColor. A positive rule rather than narrowing the two above to `>`, which
     would silently drop the X's red the day a re-sync wraps Button's children. */
  .actions :global(.reject [data-slot="kbd"] .icon) {
    color: inherit;
  }

  /* Approve-menu variant rows stack a label over its description. Scoped styles
     ride the elements into the portal (the hash travels on the class). */
  .v-col {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }
  .v-label {
    font-weight: 600;
    color: var(--ink);
  }
  .v-note {
    color: var(--ink-faint);
    font-size: var(--text-xs);
  }
  /* No icon fits it, so its words start past the room the other rows' icon and gap take. */
  :global(.overflow-select) {
    padding-inline-start: calc(14px + 1rem);
  }
  /* The check is a selection cue, not a bullet: visibility, not display, so
     reserving its slot never shifts the label. */
  :global(.overflow-approve .icon) {
    visibility: hidden;
  }
  :global(.overflow-approve[data-highlighted] .icon) {
    visibility: visible;
  }
  /* The shortcut cap on an overflow-menu row is pushed to the row's right edge.
     :global because the rows portal out of scope (like the .overflow-* rules). */
  :global([data-slot="kbd"].menu-key) {
    margin-left: auto;
  }

  /* ----- Narrow-width consolidation (EXC-810) ----- */
  /* Below --w-narrow the Reject + Request-changes buttons collapse into the
     overflow menu; above it the trigger is hidden, so the wide layout is
     unchanged. The px literals mirror lib/layout.ts's NARROW_WIDTH_PX (960) and
     TIGHT_WIDTH_PX (640) minus one — @media can't read the --w-* tokens. */
  /* Fluid collapse (EXC-813): a control appearing across these breakpoints fades and
     scales in. Fading OUT is deliberately instant — a hiding control kept in flow to
     animate would keep stealing width mid-collapse and transiently shove the
     bell/gear off-screen. background-color, color and box-shadow stay in the list so
     the cap's own hover and press transitions survive this override. */
  .actions :global(.reject),
  .actions :global(.request),
  .actions :global(.overflow-trigger),
  .approve-slot {
    transition:
      opacity var(--dur-state) var(--ease-out),
      transform var(--dur-state) var(--ease-out),
      background-color var(--dur-state) var(--ease-out),
      color var(--dur-state) var(--ease-out),
      box-shadow var(--dur-state) var(--ease-out);
  }
  @starting-style {
    .actions :global(.reject),
    .actions :global(.request),
    .actions :global(.overflow-trigger),
    .approve-slot {
      opacity: 0;
      transform: scale(0.94);
    }
  }
  .actions :global(.overflow-trigger) {
    display: none;
    opacity: 0;
    transform: scale(0.94);
    position: relative;
  }
  @media (max-width: 959px) {
    .actions :global(.reject),
    .actions :global(.request) {
      display: none;
      opacity: 0;
      transform: scale(0.94);
    }
    .actions :global(.overflow-trigger) {
      display: inline-flex;
      opacity: 1;
      transform: none;
    }
  }
  /* The pending-update mark on the gear (EXC-1207), following NotifyBell's dot.
     --attention, like the pending counts beside it — amber stays reserved for the
     Approve primary. Its own element, so the scoped rules reach it. */
  .gear-stack {
    position: relative;
    display: inline-flex;
  }
  .gear-stack .dot {
    position: absolute;
    top: -2px;
    right: -2px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--attention);
    box-shadow: 0 0 0 1.5px var(--cap-face);
  }
  /* Lifted off the ellipsis with a ring in the cap's face, the NotifyBell dot pattern. */
  .actions :global(.overflow-count) {
    position: absolute;
    top: -5px;
    right: -6px;
    padding: 0 0.3rem;
    box-shadow: 0 0 0 1.5px var(--cap-face);
    pointer-events: none;
  }
  /* ≤ --w-tight the header keeps only ⋯ + bell + settings on the right, and the
     "local build" stamp gives its room to the plan title. */
  @media (max-width: 639px) {
    .lead :global(.dev-badge) {
      display: none;
    }
    .approve-slot {
      display: none;
      opacity: 0;
      transform: scale(0.94);
    }
    /* Collapsed to ⋯ it is an icon button like the bell and gear, so it joins their
       0.35rem rhythm rather than the topbar's 1rem gap. */
    .actions + .bell-slot {
      margin-left: calc(0.35rem - 1rem);
    }
  }
  /* Below --w-phone the plan's name and the keys need the room: the wordmark is its caret
     alone, and the revision reads in the status bar. */
  @media (max-width: 479px) {
    .lead {
      --lead-min: 6rem;
      gap: 0.5rem;
    }
    .brand-word,
    .lead > :global(:is([data-slot="separator"], .version)) {
      display: none;
    }
  }
  /* The approve rows live in the overflow menu but only belong there ≤ --w-tight;
     above it the inline Approve control shows them, so hide the menu copies.
     :global() because the rows are prop-classed and portalled out of scope. */
  @media (min-width: 640px) {
    :global(.overflow-approve),
    :global(.overflow-approve-sep) {
      display: none;
    }
  }
</style>
