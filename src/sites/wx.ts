import type { Page } from "patchright";
import {
  findFirstVisible,
  isAnyVisible,
  waitForDomStable,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import { ensureWxLoggedIn } from "../auth.js";
import { htmlToMarkdown } from "../markdown/htmlToMarkdown.js";
import {
  downloadBookCover,
  extractBookMetadataFromPage,
  extractChapterList,
  openChaptersTabAndUnfold,
  readBookStatus,
} from "../wx/bookPage.js";
import { WX_CHAPTER_SELECTORS } from "../wx/selectors.js";
import type {
  ChapterExtractionOutcome,
  ExtractChaptersResult,
  SiteAdapter,
  SiteAdapterContext,
} from "./types.js";
import { downloadChapterImages } from "./assets.js";

const DEFAULT_MIN_CONTENT_LENGTH = 80;

export class WxSiteAdapter implements SiteAdapter {
  readonly id = "wx" as const;
  readonly displayName = "WX";
  readonly capabilities = {
    requiresAuth: true,
    supportsDailyUnlock: true,
    conservativePacing: false,
  };
  readonly defaultPacing = {
    chapterDelayMinMs: 400,
    chapterDelayMaxMs: 1_200,
    bookPageDelayMinMs: 300,
    bookPageDelayMaxMs: 700,
    recycleEveryChapters: 30,
    simulateReadingScroll: false,
  };

  matchesUrl(_url: string): boolean {
    // Matched via explicit `adapter: "wx"` or configured `wxSiteUrl` origin.
    return false;
  }

  async ensureReady(page: Page, options: SiteAdapterContext): Promise<void> {
    await ensureWxLoggedIn(page, { logger: options.logger, throwOnFailure: true });
  }

  async extractMetadata(
    page: Page,
    bookUrl: string,
    options: SiteAdapterContext & { defaultLang: string },
  ) {
    return extractBookMetadataFromPage(page, bookUrl, options.defaultLang);
  }

  async extractChapters(
    page: Page,
    options: SiteAdapterContext,
  ): Promise<ExtractChaptersResult> {
    const status = await readBookStatus(page, options.logger);
    await openChaptersTabAndUnfold(page, {
      logger: options.logger,
      humanizer: options.humanizer,
    });
    const chapters = await extractChapterList(page, {
      isFreeForAll: status.isFreeForAll,
    });
    return { isFreeForAll: status.isFreeForAll, chapters };
  }

  async downloadCover(
    page: Page,
    bookDir: string,
    coverUrl: string | undefined,
    options: SiteAdapterContext & { convertWebpToJpeg?: boolean },
  ): Promise<string | undefined> {
    return downloadBookCover(page, bookDir, coverUrl, {
      logger: options.logger,
      convertWebpToJpeg: options.convertWebpToJpeg,
    });
  }

  async extractChapterContent(
    page: Page,
    chapterUrl: string,
    options: SiteAdapterContext & {
      chapterId: string;
      fallbackTitle: string;
      bookDir?: string;
      includeImages?: boolean;
      minContentLength?: number;
      logger?: StructuredLogger;
    },
  ): Promise<ChapterExtractionOutcome> {
    await ensureWxLoggedIn(page, { logger: options.logger, throwOnFailure: true });
    await waitForDomStable(page, { logger: options.logger, settleDelay: 600 });

    const unavailableCheck = await isAnyVisible(
      page,
      WX_CHAPTER_SELECTORS.unavailableIndicators,
      300,
    );
    if (unavailableCheck.visible) {
      return {
        status: "locked",
        reason: `Chapter unavailable (${unavailableCheck.selectorText})`,
      };
    }

    const contentMatch = await findFirstVisible(page, WX_CHAPTER_SELECTORS.content, {
      timeoutMs: 12_000,
    });

    const paywallCheck = await isAnyVisible(
      page,
      WX_CHAPTER_SELECTORS.paywallIndicators,
      400,
    );
    const rawTextLength = await contentMatch.locator
      .innerText()
      .then((t) => t.trim().length)
      .catch(() => 0);

    const minLen = options.minContentLength ?? DEFAULT_MIN_CONTENT_LENGTH;
    if (paywallCheck.visible && rawTextLength < Math.max(minLen * 3, 400)) {
      return {
        status: "locked",
        reason: `Paywall indicator visible (${paywallCheck.selectorText})`,
      };
    }

    let chapterTitle = options.fallbackTitle;
    const titleMatch = await findFirstVisible(page, WX_CHAPTER_SELECTORS.title, {
      timeoutMs: 1_500,
    }).catch(() => null);
    if (titleMatch) {
      const candidate = (await titleMatch.locator.textContent().catch(() => ""))
        ?.replace(/\s+/g, " ")
        .trim();
      if (
        candidate &&
        candidate.length <= 200 &&
        !/^related\s+novels$/i.test(candidate)
      ) {
        chapterTitle = candidate;
      }
    }

    let imageUrlMap: Map<string, string> | undefined;
    if (options.includeImages && options.bookDir) {
      imageUrlMap = await downloadChapterImages(
        page,
        contentMatch.locator,
        options.bookDir,
        options.chapterId.replace(/^ch/i, ""),
        options.logger,
      );
    }

    const markdown = await htmlToMarkdown(contentMatch.locator, {
      chapterId: options.chapterId,
      chapterTitle,
      baseUrl: page.url(),
      demoteHeadings: true,
      imageUrlMap,
      excludeSelectors: options.customSelectors?.exclude,
    });

    const bodyOnly = markdown.replace(/^#.*$/m, "").trim();
    if (bodyOnly.length < minLen) {
      if (paywallCheck.visible) {
        return {
          status: "locked",
          reason: `Content below minimum (${bodyOnly.length} chars) with paywall indicator`,
        };
      }
      throw new Error(
        `Extracted chapter content too short (${bodyOnly.length} chars < ${minLen}) on ${chapterUrl}`,
      );
    }

    return { status: "ok", title: chapterTitle, markdown };
  }
}
