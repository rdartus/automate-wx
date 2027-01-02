import type { Page } from "patchright";
import {
  findFirstVisible,
  waitForDomStable,
  type SelectorChain,
} from "@rdartus/patchright-kit";
import type { BookMetadata } from "../ebook/types.js";
import { htmlToMarkdown } from "../markdown/htmlToMarkdown.js";
import {
  clickAccordionTriggerHumanized,
  downloadBookCover,
  extractBookSlug,
} from "../wx/bookPage.js";
import { downloadChapterImages } from "./assets.js";
import type {
  ChapterExtractionOutcome,
  ExtractChaptersResult,
  SiteAdapter,
  SiteAdapterContext,
} from "./types.js";

const DEFAULT_MIN_CONTENT_LENGTH = 80;

export const THEMESIA_EXCLUDE_SELECTORS: readonly string[] = [
  ".code-block",
  ".ads",
  ".ad-container",
  "ins.adsbygoogle",
  ".sharedaddy",
  ".jp-relatedposts",
  ".naveps",
  ".bixbox",
  ".bottomnav",
  ".chapter-nav",
  ".wpdiscuz",
  "#comments",
  ".abh_box",
  ".post-nav",
];

const THEMESIA_CONTENT_SELECTORS: readonly string[] = [
  ".epcontent.entry-content",
  "div.epcontent",
  "#chapter-content",
  "article .entry-content",
  "main .entry-content",
];

const THEMESIA_TITLE_SELECTORS: readonly string[] = [
  ".epheader h1.entry-title",
  ".epheader h1",
  "h1.entry-title",
  ".cat-series",
  "h1",
];

const LANGUAGE_MAP: Readonly<Record<string, string>> = {
  english: "en",
  en: "en",
  french: "fr",
  français: "fr",
  francais: "fr",
  fr: "fr",
  chinese: "zh",
  zh: "zh",
  korean: "ko",
  ko: "ko",
  japanese: "ja",
  ja: "ja",
  spanish: "es",
  es: "es",
  portuguese: "pt",
  pt: "pt",
};

/**
 * Strips common Themesia / LightNovelWordPress SEO prefix/suffix boilerplate
 * (e.g. "Read Shadow Slave English Online Free - Light Novel world").
 */
export function cleanThemesiaTitle(raw: string, fallbackSlug: string): string {
  let cleaned = raw.replace(/\s+/g, " ").trim();
  cleaned = cleaned.replace(/\s*[|\-–—]\s*light\s*novel\s*world.*$/i, "").trim();
  if (/^read\s+/i.test(cleaned) && /\bonline\s+free\b/i.test(cleaned)) {
    cleaned = cleaned
      .replace(/^read\s+/i, "")
      .replace(/\s+(?:english|french|raw)?\s*online\s+free.*$/i, "")
      .trim();
  }
  return cleaned || fallbackSlug;
}

/**
 * Maps human language labels (e.g. "English", "French") to BCP-47 tags.
 */
export function normalizeThemesiaLanguage(
  raw: string | undefined,
  fallback = "en",
): string {
  if (!raw) {
    return fallback;
  }
  const key = raw.trim().toLowerCase();
  return LANGUAGE_MAP[key] ?? fallback;
}

/**
 * Parses and cleans `.epl-num` + `.epl-title` strings from a Themesia chapter list.
 */
export function cleanThemesiaChapterTitle(
  eplNum: string,
  eplTitle: string,
  fallbackIndex: number,
): { title: string; volume?: string; chapterNumber?: number } {
  const numText = eplNum.replace(/\s+/g, " ").trim();
  let titleText = eplTitle
    .replace(/\[\s*(?:\.\.\.|…|\d+)\s*words?\s*\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  const volMatch = /vol(?:ume|\.)?\s*(\d+)/i.exec(numText);
  const volume = volMatch ? `Vol. ${volMatch[1]}` : undefined;

  const chMatch =
    /(?:ch(?:apter|\.)?)\s*(\d+(?:\.\d+)?)/i.exec(numText) ??
    /(?:ch(?:apter|\.)?)\s*(\d+(?:\.\d+)?)/i.exec(titleText) ??
    /\b(\d+(?:\.\d+)?)\s*$/.exec(numText);
  const chapterNumber = chMatch ? Number.parseFloat(chMatch[1]) : undefined;

  // Avoid duplicate "Chapter 1: Chapter 1: Foo"
  titleText = titleText.replace(/^chapter\s*\d+(?:\.\d+)?\s*[:\-–—]?\s*/i, "").trim();

  const labelNumber = chapterNumber !== undefined ? String(chapterNumber) : String(fallbackIndex);
  const title = titleText ? `Chapter ${labelNumber}: ${titleText}` : `Chapter ${labelNumber}`;

  return {
    title,
    ...(volume ? { volume } : {}),
    ...(chapterNumber !== undefined && Number.isFinite(chapterNumber) ? { chapterNumber } : {}),
  };
}

function parseVolumeNumber(volume: string | undefined): number | undefined {
  if (!volume) {
    return undefined;
  }
  const match = /(\d+(?:\.\d+)?)/.exec(volume);
  if (!match) {
    return undefined;
  }
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Deduplicates chapters by URL and reorders them chronologically (ascending)
 * when the source DOM lists chapters newest-first (e.g. Ch. 3286 -> Ch. 1, or
 * Vol. 2 Ch. 10 -> Vol. 1 Ch. 1). Uses a single list reversal so Prologues,
 * Interludes, and multi-volume chapter resets stay in exact narrative order.
 */
export function orderChaptersChronologically<
  T extends { url: string; volume?: string; chapterNumber?: number },
>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const item of items) {
    if (seen.has(item.url)) {
      continue;
    }
    seen.add(item.url);
    unique.push(item);
  }

  const numbered = unique.filter((item) => item.chapterNumber !== undefined);
  if (numbered.length >= 2) {
    const first = numbered[0];
    const last = numbered[numbered.length - 1];
    const firstVol = parseVolumeNumber(first.volume);
    const lastVol = parseVolumeNumber(last.volume);

    const isDescending =
      firstVol !== undefined && lastVol !== undefined && firstVol !== lastVol
        ? firstVol > lastVol
        : first.chapterNumber! > last.chapterNumber!;

    if (isDescending) {
      return [...unique].reverse();
    }
  }
  return unique;
}

function toCssChain(selectors: readonly string[]): SelectorChain {
  return selectors.map((css) => ({ css }));
}

export class ThemesiaSiteAdapter implements SiteAdapter {
  readonly id = "themesia" as const;
  readonly displayName = "Themesia / LightNovelWorld";
  readonly capabilities = {
    requiresAuth: false,
    supportsDailyUnlock: false,
    conservativePacing: true,
  };
  readonly defaultPacing = {
    chapterDelayMinMs: 2_500,
    chapterDelayMaxMs: 5_500,
    bookPageDelayMinMs: 1_500,
    bookPageDelayMaxMs: 3_000,
    recycleEveryChapters: 25,
    simulateReadingScroll: true,
  };

  matchesUrl(url: string): boolean {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return /(^|\.)lightnovelworld\.net$/i.test(host);
    } catch {
      return false;
    }
  }

  async extractMetadata(
    page: Page,
    bookUrl: string,
    options: SiteAdapterContext & { defaultLang: string },
  ): Promise<BookMetadata> {
    const slug = extractBookSlug(bookUrl);

    const raw = await page.evaluate(() => {
      const h1 =
        document.querySelector("h1.entry-title")?.textContent?.replace(/\s+/g, " ").trim() ||
        document.querySelector("h1")?.textContent?.replace(/\s+/g, " ").trim() ||
        undefined;
      const ogTitle =
        document.querySelector('meta[property="og:title"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
        undefined;
      const publisher =
        document.querySelector('meta[property="og:site_name"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
        undefined;

      let author: string | undefined;
      let language: string | undefined;
      let date: string | undefined;

      const infoRows = Array.from(document.querySelectorAll(".sertoauth .serl"));
      for (const row of infoRows) {
        const label = (row.querySelector(".sername")?.textContent || "").trim().toLowerCase();
        const val = (row.querySelector(".serval")?.textContent || "").replace(/\s+/g, " ").trim();
        if (!val) {
          continue;
        }
        if (label.includes("author") && !author) {
          author = val;
        } else if (label.includes("language") && !language) {
          language = val;
        } else if (label.includes("released") && !date) {
          date = val;
        }
      }

      if (!author) {
        author =
          document.querySelector('a[href*="/writer/"]')?.textContent?.replace(/\s+/g, " ").trim() ||
          document.querySelector('a[href*="/author/"]')?.textContent?.replace(/\s+/g, " ").trim() ||
          undefined;
      }

      const tagNodes = Array.from(
        document.querySelectorAll('.sertogenre a, a[href*="/genre/"], a[rel="tag"]'),
      );
      const tags: string[] = [];
      for (const node of tagNodes) {
        const text = (node.textContent || "").replace(/\s+/g, " ").trim();
        if (text && text.length <= 40 && !tags.includes(text)) {
          // Skip writer/type links matched by generic rel="tag"
          const href = node.getAttribute("href") || "";
          if (href.includes("/writer/") || href.includes("/type/")) {
            continue;
          }
          tags.push(text);
        }
      }

      const descContainer = document.querySelector(".sersys.entry-content, .sersys");
      let description: string | undefined;
      if (descContainer) {
        const paras = Array.from(descContainer.querySelectorAll("p"))
          .map((p) => (p.textContent || "").replace(/\s+/g, " ").trim())
          .filter((t) => t.length > 0 && !/^synopsis$/i.test(t));
        if (paras.length > 0) {
          description = paras.join("\n\n");
        }
      }
      if (!description) {
        description =
          document.querySelector('meta[property="og:description"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
          undefined;
      }

      const coverEl =
        document.querySelector(".sertothumb img") ||
        document.querySelector(".thumb img");
      const coverUrl =
        coverEl?.getAttribute("src")?.trim() ||
        document.querySelector('meta[property="og:image"]')?.getAttribute("content")?.trim() ||
        undefined;

      return { h1, ogTitle, publisher, author, language, date, tags, description, coverUrl };
    });

    const title = cleanThemesiaTitle(raw.h1 || raw.ogTitle || slug, slug);
    const lang = normalizeThemesiaLanguage(raw.language, options.defaultLang);

    return {
      slug,
      title,
      author: raw.author || "Unknown",
      ...(raw.description ? { description: raw.description } : {}),
      ...(raw.tags.length > 0 ? { tags: raw.tags } : {}),
      lang,
      ...(raw.publisher ? { publisher: raw.publisher } : {}),
      ...(raw.date ? { date: raw.date } : {}),
      sourceUrl: bookUrl,
      identifier: bookUrl,
      ...(raw.coverUrl ? { coverUrl: new URL(raw.coverUrl, page.url()).href } : {}),
    };
  }

  async extractChapters(
    page: Page,
    options: SiteAdapterContext,
  ): Promise<ExtractChaptersResult> {
    const readList = () =>
      page.evaluate(() => {
        const anchors = Array.from(document.querySelectorAll(".eplister ul li a[href]"));
        const out: Array<{ href: string; eplNum: string; eplTitle: string }> = [];
        for (const anchor of anchors) {
          const href = anchor.getAttribute("href") || "";
          if (!href || href.startsWith("#")) {
            continue;
          }
          const eplNum = (anchor.querySelector(".epl-num")?.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
          const eplTitle = (anchor.querySelector(".epl-title")?.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
          out.push({ href, eplNum, eplTitle });
        }
        return out;
      });

    let rawItems = await readList();

    // Only touch collapsible toggles when the chapter list is actually empty
    if (rawItems.length === 0) {
      const toggles = page.locator(".ts-chl-collapsible");
      const count = await toggles.count();
      for (let i = count - 1; i >= 0; i -= 1) {
        await clickAccordionTriggerHumanized(page, toggles.nth(i), {
          humanizer: options.humanizer,
          logger: options.logger,
        }).catch(() => undefined);
        if (options.humanizer) {
          await options.humanizer.delay(120, 260);
        }
      }
      if (count > 0) {
        await page.waitForTimeout(400);
        rawItems = await readList();
      }
    }

    const pageUrl = page.url();
    const mapped = rawItems.map((item, idx) => {
      const url = new URL(item.href, pageUrl).href;
      let slug: string;
      try {
        slug = extractBookSlug(url);
      } catch {
        slug = `chapter-${idx + 1}`;
      }
      const parsed = cleanThemesiaChapterTitle(item.eplNum, item.eplTitle, idx + 1);
      return {
        href: item.href,
        url,
        slug,
        title: parsed.title,
        volume: parsed.volume,
        chapterNumber: parsed.chapterNumber,
      };
    });

    const ordered = orderChaptersChronologically(mapped);
    const chapters = ordered.map((item, idx) => ({
      index: idx + 1,
      href: item.href,
      url: item.url,
      slug: item.slug,
      title: item.title,
      ...(item.volume ? { volume: item.volume } : {}),
      isOwned: true,
      isWait: false,
      isLocked: false,
      isReadable: true,
    }));

    options.logger?.debug(
      "THEMESIA_CHAPTERS_EXTRACTED",
      `Extracted ${chapters.length} chapter(s) in chronological order`,
      { url: pageUrl, data: { count: chapters.length } },
    );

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
      ...THEMESIA_CONTENT_SELECTORS,
    ];
    const titleSelectors = [
      ...(options.customSelectors?.title ?? []),
      ...THEMESIA_TITLE_SELECTORS,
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

    const excludeSelectors = [
      ...THEMESIA_EXCLUDE_SELECTORS,
      ...(options.customSelectors?.exclude ?? []),
    ];

    const markdown = await htmlToMarkdown(contentMatch.locator, {
      chapterId: options.chapterId,
      chapterTitle,
      baseUrl: page.url(),
      demoteHeadings: true,
      imageUrlMap,
      excludeSelectors,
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
