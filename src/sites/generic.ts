import type { Page } from "patchright";
import {
  findFirstVisible,
  waitForDomStable,
  type SelectorChain,
} from "@rdartus/patchright-kit";
import type { BookMetadata } from "../ebook/types.js";
import { htmlToMarkdown } from "../markdown/htmlToMarkdown.js";
import { cleanBookTitle, downloadBookCover, extractBookSlug } from "../wx/bookPage.js";
import { downloadChapterImages } from "./assets.js";
import type {
  ChapterExtractionOutcome,
  ExtractChaptersResult,
  SiteAdapter,
  SiteAdapterContext,
} from "./types.js";

const DEFAULT_MIN_CONTENT_LENGTH = 80;

const GENERIC_EXCLUDE_SELECTORS: readonly string[] = [
  "nav",
  "header",
  "footer",
  ".ads",
  ".ad-container",
  "ins.adsbygoogle",
  ".sharedaddy",
  "#comments",
  ".comments",
];

function toCssChain(selectors: readonly string[]): SelectorChain {
  return selectors.map((css) => ({ css }));
}

export class GenericSiteAdapter implements SiteAdapter {
  readonly id = "generic" as const;
  readonly displayName = "Generic Webnovel";
  readonly capabilities = {
    requiresAuth: false,
    supportsDailyUnlock: false,
    conservativePacing: true,
  };
  readonly defaultPacing = {
    chapterDelayMinMs: 2_000,
    chapterDelayMaxMs: 4_500,
    bookPageDelayMinMs: 1_000,
    bookPageDelayMaxMs: 2_500,
    recycleEveryChapters: 25,
    simulateReadingScroll: true,
  };

  matchesUrl(): boolean {
    return true;
  }

  async extractMetadata(
    page: Page,
    bookUrl: string,
    options: SiteAdapterContext & { defaultLang: string },
  ): Promise<BookMetadata> {
    const slug = extractBookSlug(bookUrl);
    const custom = options.customSelectors ?? {};

    const raw = await page.evaluate(
      (sel: { author: string[]; description: string[]; cover: string[] }) => {
        const h1 = document.querySelector("h1")?.textContent?.replace(/\s+/g, " ").trim() || undefined;
        const ogTitle =
          document.querySelector('meta[property="og:title"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
          undefined;

        let author: string | undefined;
        for (const q of sel.author) {
          const el = document.querySelector(q);
          const val = (el?.getAttribute("content") || el?.textContent || "").replace(/\s+/g, " ").trim();
          if (val) {
            author = val;
            break;
          }
        }

        let description: string | undefined;
        for (const q of sel.description) {
          const el = document.querySelector(q);
          const val = (el?.getAttribute("content") || el?.textContent || "").replace(/\s+/g, " ").trim();
          if (val) {
            description = val;
            break;
          }
        }

        let coverUrl: string | undefined;
        for (const q of sel.cover) {
          const el = document.querySelector(q);
          const val = (el?.getAttribute("src") || el?.getAttribute("content") || "").trim();
          if (val) {
            coverUrl = val;
            break;
          }
        }

        return { h1, ogTitle, author, description, coverUrl };
      },
      {
        author: [
          ...(custom.author ?? []),
          'meta[name="author"]',
          'a[href*="/author/"]',
          '[class*="author"]',
        ],
        description: [
          ...(custom.description ?? []),
          'meta[property="og:description"]',
          'meta[name="description"]',
          '[class*="synopsis"]',
          '[class*="summary"]',
        ],
        cover: [
          ...(custom.cover ?? []),
          'meta[property="og:image"]',
          'img[class*="cover"]',
        ],
      },
    );

    const title = cleanBookTitle(raw.h1 || raw.ogTitle || slug, slug);

    return {
      slug,
      title,
      author: raw.author || "Unknown",
      ...(raw.description ? { description: raw.description } : {}),
      lang: options.defaultLang,
      sourceUrl: bookUrl,
      identifier: bookUrl,
      ...(raw.coverUrl ? { coverUrl: new URL(raw.coverUrl, page.url()).href } : {}),
    };
  }

  async extractChapters(
    page: Page,
    options: SiteAdapterContext,
  ): Promise<ExtractChaptersResult> {
    const customLinks = options.customSelectors?.chapterLinks ?? [];
    const rawItems = await page.evaluate((selectors: string[]) => {
      let anchors: HTMLAnchorElement[] = [];
      for (const sel of selectors) {
        try {
          const found = Array.from(document.querySelectorAll<HTMLAnchorElement>(sel));
          if (found.length > 0) {
            anchors = found;
            break;
          }
        } catch {
          // Ignore invalid selector
        }
      }
      if (anchors.length === 0) {
        anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="chapter"]'));
      }

      const seen = new Set<string>();
      const out: Array<{ href: string; title: string }> = [];
      for (const anchor of anchors) {
        const href = anchor.getAttribute("href") || "";
        if (!href || href.startsWith("#") || seen.has(href)) {
          continue;
        }
        seen.add(href);
        const title = (anchor.textContent || "").replace(/\s+/g, " ").trim() || href;
        out.push({ href, title });
      }
      return out;
    }, customLinks);

    const ordered = options.customSelectors?.reverseChapters
      ? [...rawItems].reverse()
      : rawItems;

    const pageUrl = page.url();
    const chapters = ordered.map((item, idx) => {
      const url = new URL(item.href, pageUrl).href;
      let slug: string;
      try {
        slug = extractBookSlug(url);
      } catch {
        slug = `chapter-${idx + 1}`;
      }
      return {
        index: idx + 1,
        href: item.href,
        url,
        slug,
        title: item.title || `Chapter ${idx + 1}`,
        isOwned: true,
        isWait: false,
        isLocked: false,
        isReadable: true,
      };
    });

    return { isFreeForAll: true, chapters };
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
    },
  ): Promise<ChapterExtractionOutcome> {
    await waitForDomStable(page, { logger: options.logger, settleDelay: 800 });

    const contentSelectors = [
      ...(options.customSelectors?.content ?? []),
      "article",
      "main",
      ".entry-content",
      "#content",
    ];
    const titleSelectors = [
      ...(options.customSelectors?.title ?? []),
      "h1",
      "h2",
    ];

    const contentMatch = await findFirstVisible(page, toCssChain(contentSelectors), {
      timeoutMs: 12_000,
    });

    let chapterTitle = options.fallbackTitle;
    const titleMatch = await findFirstVisible(page, toCssChain(titleSelectors), {
      timeoutMs: 1_500,
    }).catch(() => null);
    if (titleMatch) {
      const candidate = (await titleMatch.locator.textContent().catch(() => ""))?.trim();
      if (candidate && candidate.length <= 200) {
        chapterTitle = candidate.replace(/\s+/g, " ").trim();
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
      excludeSelectors: [
        ...GENERIC_EXCLUDE_SELECTORS,
        ...(options.customSelectors?.exclude ?? []),
      ],
    });

    const minLen = options.minContentLength ?? DEFAULT_MIN_CONTENT_LENGTH;
    const bodyOnly = markdown.replace(/^#.*$/m, "").trim();
    if (bodyOnly.length < minLen) {
      throw new Error(
        `Extracted chapter content too short (${bodyOnly.length} chars < ${minLen}) on ${chapterUrl}`,
      );
    }

    return { status: "ok", title: chapterTitle, markdown };
  }
}
