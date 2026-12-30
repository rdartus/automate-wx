import type { BrowserContext, Page } from "patchright";
import {
  waitForDomStable,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import { ensureWxLoggedIn } from "./auth.js";

export interface GoChapterOptions {
  logger?: StructuredLogger;
  humanizer?: Humanizer;
  closeAfterOpen?: boolean;
}

/**
 * Opens a chapter page in a dedicated tab to trigger free-chapter unlocking.
 * Always closes the tab if navigation or verification fails to prevent tab leaks.
 */
export async function goChapter(
  context: BrowserContext,
  url: string,
  options: GoChapterOptions = {},
): Promise<Page | null> {
  const { logger, closeAfterOpen = false } = options;
  const chapterUrl = new URL(url).href;

  logger?.info("CHAPTER_OPEN", `Opening chapter ${chapterUrl}`, {
    url: chapterUrl,
  });

  const page = await context.newPage();
  try {
    await page.goto(chapterUrl, { waitUntil: "domcontentloaded" });
    await ensureWxLoggedIn(page, { logger });
    await waitForDomStable(page, { logger });

    if (closeAfterOpen) {
      await page.close().catch(() => undefined);
      return null;
    }
    return page;
  } catch (error) {
    await page.close().catch(() => undefined);
    throw error;
  }
}
