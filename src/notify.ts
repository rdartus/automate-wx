import type { StructuredLogger } from "@rdartus/patchright-kit";

export interface RunSummaryPayload {
  version: string;
  dryRun: boolean;
  durationMs: number;
  unlockedTotal: number;
  chaptersScrapedTotal: number;
  epubsBuilt: number;
  bookErrors: Array<{ url: string; message: string }>;
  ebookErrors: Array<{ url: string; message: string }>;
}

const WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Formats a concise single-line/short summary compatible with Discord, ntfy,
 * and generic JSON webhook receivers.
 */
export function formatRunSummaryText(summary: RunSummaryPayload): string {
  const totalErrors = summary.bookErrors.length + summary.ebookErrors.length;
  const status = totalErrors > 0 ? "WARN" : "OK";
  const drySuffix = summary.dryRun ? " [dry-run]" : "";
  const durationSec = (summary.durationMs / 1_000).toFixed(1);
  return `[automate-wx v${summary.version}] ${status}${drySuffix} in ${durationSec}s — unlocked: ${summary.unlockedTotal}, scraped: ${summary.chaptersScrapedTotal}, epubs: ${summary.epubsBuilt}, errors: ${totalErrors}`;
}

/**
 * Sends an optional end-of-run JSON summary webhook.
 * Never throws: failures are logged as warnings so CronJobs are not disrupted.
 */
export async function sendRunSummaryWebhook(
  webhookUrl: string,
  summary: RunSummaryPayload,
  logger?: StructuredLogger,
): Promise<boolean> {
  const content = formatRunSummaryText(summary);
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, summary }),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!res.ok) {
      logger?.warn(
        "SUMMARY_WEBHOOK_WARN",
        `Run summary webhook returned HTTP ${res.status}`,
        { data: { status: res.status } },
      );
      return false;
    }
    logger?.info("SUMMARY_WEBHOOK_SENT", "Run summary webhook delivered");
    return true;
  } catch (error) {
    logger?.warn(
      "SUMMARY_WEBHOOK_WARN",
      "Failed to deliver run summary webhook",
      {
        data: { error: error instanceof Error ? error.message : String(error) },
      },
    );
    return false;
  }
}

