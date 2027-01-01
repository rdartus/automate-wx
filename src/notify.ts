import {
  formatDurationHuman,
  formatShortUrl,
  sendNotificationWebhook,
  type NtfyMessageOptions,
  type StructuredLogger,
} from "@rdartus/patchright-kit";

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
const MAX_ERRORS_IN_NOTIFICATION = 5;

/**
 * Formats a concise single-line/short summary compatible with Discord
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
 * Formats a clean Markdown notification payload with native ntfy headers.
 */
export function formatRunSummaryNtfy(
  summary: RunSummaryPayload,
): NtfyMessageOptions {
  const allErrors = [...summary.bookErrors, ...summary.ebookErrors];
  const totalErrors = allErrors.length;
  const isOk = totalErrors === 0;
  const drySuffix = summary.dryRun ? " [dry-run]" : "";
  const statusLabel = isOk
    ? "OK"
    : `WARN (${totalErrors} erreur${totalErrors > 1 ? "s" : ""})`;

  const lines = [
    `**Durée** : ${formatDurationHuman(summary.durationMs)}`,
    `- Débloqués : **${summary.unlockedTotal}**`,
    `- Scrapés : **${summary.chaptersScrapedTotal}**`,
    `- EPUBs : **${summary.epubsBuilt}**`,
    `- Erreurs : **${totalErrors}**`,
  ];

  if (totalErrors > 0) {
    lines.push("", "**Erreurs :**");
    for (const err of allErrors.slice(0, MAX_ERRORS_IN_NOTIFICATION)) {
      lines.push(`- ${formatShortUrl(err.url)} : ${err.message}`);
    }
    const remaining = totalErrors - MAX_ERRORS_IN_NOTIFICATION;
    if (remaining > 0) {
      lines.push(`- … et ${remaining} autre(s)`);
    }
  }

  return {
    title: `automate-wx v${summary.version} - ${statusLabel}${drySuffix}`,
    priority: isOk ? "default" : "high",
    tags: isOk ? ["white_check_mark", "books"] : ["warning", "books"],
    message: lines.join("\n"),
  };
}

/**
 * Sends an optional end-of-run summary webhook (native ntfy headers/Markdown
 * for ntfy URLs, JSON payload for Discord/generic endpoints).
 * Never throws: failures are logged as warnings so CronJobs are not disrupted.
 */
export async function sendRunSummaryWebhook(
  webhookUrl: string,
  summary: RunSummaryPayload,
  logger?: StructuredLogger,
): Promise<boolean> {
  const content = formatRunSummaryText(summary);
  try {
    const res = await sendNotificationWebhook(webhookUrl, {
      ntfy: formatRunSummaryNtfy(summary),
      jsonPayload: { content, summary },
      timeoutMs: WEBHOOK_TIMEOUT_MS,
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
