import type { Page } from "patchright";
import type { Humanizer, StructuredLogger } from "@rdartus/patchright-kit";
import type { BookMetadata } from "../ebook/types.js";
import type { ChapterListItem } from "../wx/bookPage.js";

export type SiteAdapterId = "wx" | "themesia" | "generic";
export type SiteAdapterChoice = "auto" | SiteAdapterId;

export interface CustomSiteSelectors {
  content?: string[];
  title?: string[];
  chapterLinks?: string[];
  cover?: string[];
  author?: string[];
  description?: string[];
  exclude?: string[];
  reverseChapters?: boolean;
}

export interface SiteCapabilities {
  requiresAuth: boolean;
  supportsDailyUnlock: boolean;
  conservativePacing: boolean;
}

export interface SitePacingDefaults {
  chapterDelayMinMs: number;
  chapterDelayMaxMs: number;
  bookPageDelayMinMs: number;
  bookPageDelayMaxMs: number;
  recycleEveryChapters: number;
  simulateReadingScroll: boolean;
}

export interface SiteAdapterContext {
  logger?: StructuredLogger;
  humanizer?: Humanizer;
  customSelectors?: CustomSiteSelectors;
}

export interface ExtractChaptersResult {
  isFreeForAll: boolean;
  chapters: ChapterListItem[];
}

export type ChapterExtractionOutcome =
  | { status: "ok"; title: string; markdown: string }
  | { status: "locked"; reason: string };

export interface SiteAdapter {
  readonly id: SiteAdapterId;
  readonly displayName: string;
  readonly capabilities: SiteCapabilities;
  readonly defaultPacing: SitePacingDefaults;
  matchesUrl(url: string): boolean;
  ensureReady?(page: Page, options: SiteAdapterContext): Promise<void>;
  extractMetadata(
    page: Page,
    bookUrl: string,
    options: SiteAdapterContext & { defaultLang: string },
  ): Promise<BookMetadata>;
  extractChapters(
    page: Page,
    options: SiteAdapterContext,
  ): Promise<ExtractChaptersResult>;
  downloadCover(
    page: Page,
    bookDir: string,
    coverUrl: string | undefined,
    options: SiteAdapterContext & { convertWebpToJpeg?: boolean },
  ): Promise<string | undefined>;
  extractChapterContent(
    page: Page,
    chapterUrl: string,
    options: SiteAdapterContext & {
      chapterId: string;
      fallbackTitle: string;
      bookDir?: string;
      includeImages?: boolean;
      minContentLength?: number;
    },
  ): Promise<ChapterExtractionOutcome>;
}
