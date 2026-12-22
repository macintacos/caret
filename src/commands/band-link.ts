// `caret band-link`: the link to a session's pending review, else caret's home page —
// printed, or opened with --open. Three callers: Claude Code's plan-waiting band
// (mod/hooks/band.tsx), OpenCode's `caret.open` command (opencode/caret.tui.ts), which
// passes --session only on a session route, and pi's `ctrl+alt+o` (pi/notice.ts). All ask
// this CLI rather than the daemon, so host, port, token and the [review] band setting
// resolve by caret's own rules.
//
// Like `caret reconcile`, it GATES NOTHING: every failure is a SILENT exit 0 with no
// stdout (no link means no band), never the CLI's fail-safe deny line. The one exception
// is --open failing to reach another device through Rex, which prints a line for the
// reader; only the band shows it. It never logs the URL, which can carry the login token.

import { bootHookLogging } from "@/commands/boot.ts";
import { browserLoginToken, openBrowser } from "@/commands/review.ts";
import { loadSettings } from "@/config/settings.ts";
import { daemonBaseUrl, localHostname } from "@/daemon/address.ts";
import { sessionReview } from "@/daemon/client.ts";
import { logDebug, logWarn, setLogContext } from "@/lib/log.ts";
import { assumeRemote, openOnDevice, paneIsRemote } from "@/lib/rex.ts";
import { runCommand } from "@/lib/run.ts";
import { browserReviewLink } from "@/review/orchestrate.ts";

export interface BandLinkDeps {
  /** The session's pending review id; rejects when no daemon answers. */
  pendingReviewId: () => Promise<string | undefined>;
  sleep: (ms: number) => Promise<void>;
}

/** Poll for the session's review, 5 s by default: the band starts with the hook, a beat
 * before the review is posted. The mod's process timeout must outlast this budget. */
export async function awaitPendingReview(
  deps: BandLinkDeps,
  attempts = 25,
  intervalMs = 200,
): Promise<string | undefined> {
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await deps.sleep(intervalMs);
    const id = await deps.pendingReviewId().catch(() => undefined);
    if (id !== undefined) return id;
  }
  return undefined;
}

/** Open `url` where the reader is: through Rex on the device showing this pane, else in this
 * machine's browser. Returns a line for the reader when Rex could not. */
async function openForReader(url: string): Promise<string | undefined> {
  const { env, platform } = process;
  const remote = await paneIsRemote({ env, platform, run: runCommand }).catch((err: unknown) => {
    logWarn("band", "rex could not say who shows the pane", { reason: String(err) });
    return assumeRemote(platform);
  });
  logDebug("band", "opening link", { remote });
  if (!remote) {
    openBrowser(url);
    return undefined;
  }

  const { code } = await openOnDevice(runCommand, url);
  if (code === 0) return undefined;
  // rex's own stderr can quote the link, so neither the log nor the reader gets it.
  logWarn("band", "rex could not open the link", { exitCode: code });
  return "Rex could not open the plan on your device. Check that Remote Control is on in that Rex app's settings.";
}

export async function runBandLinkSubcommand(opts: {
  session?: string;
  open?: boolean;
}): Promise<void> {
  const { session } = opts;
  try {
    const s = loadSettings();
    bootHookLogging(s);
    setLogContext({ sessionId: opts.session });
    // --open answers an explicit press (the band's button, OpenCode's `/caret`), so the band
    // setting and the poll gate only printing.
    if (opts.open || s.review.band) {
      const baseUrl = daemonBaseUrl(s);
      const reviewId =
        session === undefined
          ? undefined
          : await awaitPendingReview(
              {
                pendingReviewId: async () => (await sessionReview(baseUrl, session))?.id,
                sleep: Bun.sleep,
              },
              opts.open ? 1 : undefined,
            );
      logDebug("band", "band link resolved", { found: reviewId !== undefined });
      const url = browserReviewLink(
        baseUrl,
        localHostname(s.daemon.host),
        reviewId,
        browserLoginToken(s.daemon),
      );
      if (opts.open) {
        const complaint = await openForReader(url);
        if (complaint) process.stdout.write(`${complaint}\n`);
      } else {
        process.stdout.write(`${url}\n`);
      }
    }
  } catch (err) {
    logDebug("band", "band link skipped", { err: String(err) });
  }
  process.exit(0);
}
