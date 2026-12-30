import type { BrowserContext, Page } from "patchright";
import {
  waitForDomStable,
  type DiagnosticsCollector,
  type HumanInterventionLoginConfig,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import { ensureWxLoggedIn, guardAgainstHumanChallenge } from "./auth.js";
import { goChapter } from "./chapter.js";
import {
  extractBookSlug,
  extractChapterList,
  openChaptersTabAndUnfold,
  readBookStatus,
} from "./wx/bookPage.js";

export type BookProcessStatus =
  | "free"
  | "fully_owned"
  | "no_free_chapters"
  | "waiting_timer"
  | "unlocked"
  | "dry_run";

export interface BookProcessResult {
  url: string;
  slug: string;
  status: BookProcessStatus;
  freeAvailable: number;
  unlockedCount: number;
  ownedCount: number;
  totalChapters: number;
  timer?: string;
}

export interface GoBookOptions {
  logger?: StructuredLogger;
  humanizer?: Humanizer;
  dryRun?: boolean;
  diagnostics?: DiagnosticsCollector;
  humanIntervention?: HumanInterventionLoginConfig;
  saveCookiesFile?: string;
  cookieOwnerUid?: number;
  cookieOwnerGid?: number;
}

export async function goBook(
  context: BrowserContext,
  page: Page,
  url: string,
  options: GoBookOptions = {},
): Promise<BookProcessResult> {
  const { logger, humanizer, dryRun = false } = options;
  const slug = extractBookSlug(url);

  logger?.info("BOOK_NAV", `Inspecting book ${slug}`, { url });

  await page.goto(url, { waitUntil: "domcontentloaded" });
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

  const status = await readBookStatus(page, logger);

  if (status.isFreeForAll) {
    logger?.info("BOOK_FREE", `Book "${slug}" is free for all chapters — skipping`, {
      url,
      status: "SKIP",
    });
    return {
      url,
      slug,
      status: "free",
      freeAvailable: 0,
      unlockedCount: 0,
      ownedCount: 0,
      totalChapters: 0,
    };
  }

  if (status.freeCount < 1) {
    logger?.info("BOOK_NO_FREE", `No free chapters available for "${slug}"`, {
      url,
      status: "SKIP",
    });
    return {
      url,
      slug,
      status: "no_free_chapters",
      freeAvailable: 0,
      unlockedCount: 0,
      ownedCount: 0,
      totalChapters: 0,
      ...(status.timer ? { timer: status.timer } : {}),
    };
  }

  if (status.isTimerBlocking) {
    logger?.info(
      "BOOK_WAITING_TIMER",
      `Next free chapter for "${slug}" ready in ${status.timer}`,
      { url, status: "SKIP", data: { timer: status.timer } },
    );
    return {
      url,
      slug,
      status: "waiting_timer",
      freeAvailable: status.freeCount,
      unlockedCount: 0,
      ownedCount: 0,
      totalChapters: 0,
      timer: status.timer,
    };
  }

  await openChaptersTabAndUnfold(page, { logger, humanizer });
  const chapters = await extractChapterList(page, { isFreeForAll: false });
  const totalChapters = chapters.length;
  if (totalChapters === 0) {
    logger?.error(
      "BOOK_CHAPTERS_EMPTY",
      `No chapters extracted from "${slug}" Chapters tab despite ${status.freeCount} free chapter(s) available`,
      { url, data: { free_available: status.freeCount } },
    );
    throw new Error(
      `No chapters extracted from "${slug}" Chapters tab despite ${status.freeCount} free chapter(s) available`,
    );
  }
  const ownedCount = chapters.filter((c) => c.isOwned).length;
  const waitChapters = chapters.filter((c) => c.isWait);

  if (totalChapters > 0 && ownedCount === totalChapters) {
    logger?.info(
      "BOOK_FULLY_OWNED",
      `Book "${slug}" is fully owned (${ownedCount}/${totalChapters})`,
      { url, status: "SKIP", data: { owned_count: ownedCount, total_chapters: totalChapters } },
    );
    return {
      url,
      slug,
      status: "fully_owned",
      freeAvailable: status.freeCount,
      unlockedCount: 0,
      ownedCount,
      totalChapters,
    };
  }

  const toOpen = waitChapters.slice(0, status.freeCount);
  if (dryRun) {
    logger?.info(
      "BOOK_DRY_RUN",
      `Dry-run: would unlock ${toOpen.length} chapter(s) for "${slug}"`,
      {
        url,
        data: {
          owned_count: ownedCount,
          total_chapters: totalChapters,
          would_open: toOpen.map((c) => c.url),
        },
      },
    );
    return {
      url,
      slug,
      status: "dry_run",
      freeAvailable: status.freeCount,
      unlockedCount: 0,
      ownedCount,
      totalChapters,
    };
  }

  logger?.info(
    "BOOK_UNLOCKING",
    `Unlocking ${toOpen.length} free chapter(s) for "${slug}" (${ownedCount}/${totalChapters} owned)`,
    {
      url,
      data: {
        owned_count: ownedCount,
        total_chapters: totalChapters,
        free_available: status.freeCount,
        wait_count: waitChapters.length,
      },
    },
  );

  let unlockedCount = 0;
  for (const chapter of toOpen) {
    await goChapter(context, chapter.url, {
      logger,
      humanizer,
      closeAfterOpen: true,
      diagnostics: options.diagnostics,
      humanIntervention: options.humanIntervention,
      saveCookiesFile: options.saveCookiesFile,
      cookieOwnerUid: options.cookieOwnerUid,
      cookieOwnerGid: options.cookieOwnerGid,
    });
    unlockedCount += 1;
    if (humanizer) {
      await humanizer.delay(250, 750);
    }
  }

  return {
    url,
    slug,
    status: "unlocked",
    freeAvailable: status.freeCount,
    unlockedCount,
    ownedCount,
    totalChapters,
  };
}
