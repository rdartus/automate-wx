import type { BrowserContext, Page } from "patchright";
import {
  findFirstVisible,
  isAnyVisible,
  waitForDomStable,
  type DiagnosticsCollector,
  type HumanInterventionLoginConfig,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import { ensureWxLoggedIn, guardAgainstHumanChallenge } from "./auth.js";
import { WX_CHAPTER_SELECTORS } from "./wx/selectors.js";

export type ChapterOpenOutcome = "unlocked" | "unavailable" | "paywall";

export interface GoChapterResult {
  page: Page | null;
  outcome: ChapterOpenOutcome;
  reason?: string;
}

export interface GoChapterOptions {
  logger?: StructuredLogger;
  humanizer?: Humanizer;
  closeAfterOpen?: boolean;
  diagnostics?: DiagnosticsCollector;
  humanIntervention?: HumanInterventionLoginConfig;
  saveCookiesFile?: string;
  cookieOwnerUid?: number;
  cookieOwnerGid?: number;
}

/**
 * Opens a chapter page in a dedicated tab to trigger free-chapter unlocking.
 * Always closes the tab if navigation or verification fails to prevent tab leaks.
 */
export async function goChapter(
  context: BrowserContext,
  url: string,
  options: GoChapterOptions = {},
): Promise<GoChapterResult> {
  const { logger, humanizer, closeAfterOpen = false } = options;
  const chapterUrl = new URL(url).href;

  logger?.info("CHAPTER_OPEN", `Opening chapter ${chapterUrl}`, {
    url: chapterUrl,
  });

  const page = await context.newPage();
  try {
    await page.goto(chapterUrl, { waitUntil: "domcontentloaded" });
    await guardAgainstHumanChallenge(page, context, {
      logger,
      diagnostics: options.diagnostics,
      humanIntervention: options.humanIntervention,
      saveCookiesFile: options.saveCookiesFile,
      cookieOwnerUid: options.cookieOwnerUid,
      cookieOwnerGid: options.cookieOwnerGid,
      storeId: "wx",
    });
    await ensureWxLoggedIn(page, { logger, throwOnFailure: true });
    await waitForDomStable(page, { logger });

    const unavailableCheck = await isAnyVisible(
      page,
      WX_CHAPTER_SELECTORS.unavailableIndicators,
      300,
    );
    if (unavailableCheck.visible) {
      logger?.warn(
        "CHAPTER_UNAVAILABLE",
        `Chapter is unavailable (${unavailableCheck.selectorText})`,
        { url: chapterUrl },
      );
      if (closeAfterOpen) {
        await page.close().catch(() => undefined);
      }
      return {
        page: closeAfterOpen ? null : page,
        outcome: "unavailable",
        reason: unavailableCheck.selectorText,
      };
    }

    const readFreeBtn = await findFirstVisible(
      page,
      WX_CHAPTER_SELECTORS.readFreeButton,
      { timeoutMs: 300 },
    ).catch(() => null);
    if (readFreeBtn) {
      if (humanizer) {
        await humanizer.click(page, readFreeBtn.locator);
      } else {
        await readFreeBtn.locator.click();
      }
      await waitForDomStable(page, { logger, settleDelay: 800 });

      const unavailableAfterClick = await isAnyVisible(
        page,
        WX_CHAPTER_SELECTORS.unavailableIndicators,
        300,
      );
      if (unavailableAfterClick.visible) {
        logger?.warn(
          "CHAPTER_UNAVAILABLE",
          `Chapter is unavailable (${unavailableAfterClick.selectorText})`,
          { url: chapterUrl },
        );
        if (closeAfterOpen) {
          await page.close().catch(() => undefined);
        }
        return {
          page: closeAfterOpen ? null : page,
          outcome: "unavailable",
          reason: unavailableAfterClick.selectorText,
        };
      }
    }

    const paywallCheck = await isAnyVisible(
      page,
      WX_CHAPTER_SELECTORS.paywallIndicators,
      300,
    );
    if (paywallCheck.visible) {
      logger?.warn(
        "CHAPTER_PAYWALL_WARN",
        `Paywall indicator still visible after opening chapter (${paywallCheck.selectorText})`,
        { url: chapterUrl },
      );
      if (closeAfterOpen) {
        await page.close().catch(() => undefined);
      }
      return {
        page: closeAfterOpen ? null : page,
        outcome: "paywall",
        reason: paywallCheck.selectorText,
      };
    }

    if (closeAfterOpen) {
      await page.close().catch(() => undefined);
      return { page: null, outcome: "unlocked" };
    }
    return { page, outcome: "unlocked" };
  } catch (error) {
    await page.close().catch(() => undefined);
    throw error;
  }
}
