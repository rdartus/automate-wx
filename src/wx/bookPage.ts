import path from "node:path";
import type { Page } from "patchright";
import {
  findFirstVisible,
  waitForDomStable,
  writeFileAtomic,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import type { BookMetadata } from "../ebook/types.js";
import { fetchValidatedImageBytes } from "../sites/assets.js";
import { WX_BOOK_SELECTORS } from "./selectors.js";

/**
 * Timer values displayed when the daily free-chapter reset just occurred (safe to proceed).
 */
export const TIMER_READY = "23:00:00";
const READY_TIMERS = new Set([TIMER_READY, "24:00:00", "00:00:00"]);

export interface BookStatusSummary {
  isFreeForAll: boolean;
  freeCount: number;
  timer?: string;
  isTimerBlocking: boolean;
}

export interface ChapterListItem {
  index: number;
  href: string;
  url: string;
  slug: string;
  title: string;
  volume?: string;
  isOwned: boolean;
  isWait: boolean;
  isLocked: boolean;
  isReadable: boolean;
}

/**
 * Extracts and sanitizes a filesystem-safe slug from a book or chapter URL.
 * Guards against path traversal (`..`, `/`, `\`).
 */
export function extractBookSlug(bookUrl: string): string {
  const parsed = new URL(bookUrl);
  const segments = parsed.pathname.split("/").filter(Boolean);
  const raw = segments.pop();
  if (!raw) {
    throw new Error(`Impossible d'extraire le slug depuis l'URL : ${bookUrl}`);
  }
  const decoded = (() => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  })();
  const sanitized = decoded
    .toLowerCase()
    .replace(/\.\.+/g, "-")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!sanitized) {
    throw new Error(`Slug invalide après nettoyage pour l'URL : ${bookUrl}`);
  }
  return sanitized;
}

/**
 * Removes site branding suffixes (e.g. ` - WX`) and normalizes whitespace.
 */
export function cleanBookTitle(rawTitle: string, fallbackSlug: string): string {
  const cleaned = rawTitle
    .replace(/\s*[|\-–—]\s*wx.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || fallbackSlug;
}

/**
 * Pure parser for the status badge texts displayed on a WX novel page.
 */
export function parseBookStatusTexts(
  texts: readonly string[],
): BookStatusSummary {
  let isFreeForAll = false;
  let freeCount = 0;
  let timer: string | undefined;

  for (const raw of texts) {
    const text = raw.trim();
    if (!text) {
      continue;
    }

    if (/^free for all chapters$/i.test(text)) {
      isFreeForAll = true;
      continue;
    }

    const freeMatch = text.match(/^(\d+)\s+free chapters?$/i);
    if (freeMatch) {
      freeCount = Number(freeMatch[1]);
      continue;
    }

    if (/^\d{2}:\d{2}:\d{2}$/.test(text)) {
      timer = text;
    }
  }

  return {
    isFreeForAll,
    freeCount,
    ...(timer !== undefined ? { timer } : {}),
    isTimerBlocking: Boolean(timer && !READY_TIMERS.has(timer)),
  };
}

/**
 * Reads and parses free-chapter availability status from a novel page.
 */
export async function readBookStatus(
  page: Page,
  logger?: StructuredLogger,
): Promise<BookStatusSummary> {
  const statusTexts = page.locator(WX_BOOK_SELECTORS.statusTextsCss);
  let count = 0;
  try {
    await statusTexts.first().waitFor({ state: "attached", timeout: 10_000 });
    count = await statusTexts.count();
  } catch {
    logger?.debug("BOOK_STATUS_EMPTY", "No free-chapter status badge found", {
      url: page.url(),
    });
    return { isFreeForAll: false, freeCount: 0, isTimerBlocking: false };
  }

  const rawTexts: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const text = (await statusTexts.nth(i).textContent())?.trim() ?? "";
    if (text) {
      rawTexts.push(text);
    }
  }

  return parseBookStatusTexts(rawTexts);
}

/**
 * Opens the Chapters tab and unfolds only collapsed volume accordions so
 * already-expanded sections are never accidentally toggled closed.
 */
export async function openChaptersTabAndUnfold(
  page: Page,
  options: { logger?: StructuredLogger; humanizer?: Humanizer } = {},
): Promise<void> {
  const { logger, humanizer } = options;

  const tab = await findFirstVisible(page, WX_BOOK_SELECTORS.chaptersTab, {
    timeoutMs: 10_000,
  });
  if (humanizer) {
    await humanizer.click(page, tab.locator);
  } else {
    await tab.locator.click();
  }

  await page.waitForTimeout(400);

  const headers = page.locator(WX_BOOK_SELECTORS.volumeHeadersCss);
  const headerCount = await headers.count();
  let clickedCount = 0;

  for (let i = 0; i < headerCount; i += 1) {
    const header = headers.nth(i);
    const shouldExpand = await header
      .evaluate((el) => {
        const trigger =
          el.closest("button, [aria-expanded]") ??
          el.querySelector("button, [aria-expanded]") ??
          el;
        const expanded = trigger.getAttribute("aria-expanded");
        if (expanded === "true") {
          return false;
        }
        if (expanded === "false") {
          return true;
        }
        // Fallback when no aria-expanded exists: inspect sibling region visibility
        const next = trigger.nextElementSibling;
        if (next instanceof HTMLElement) {
          const style = window.getComputedStyle(next);
          if (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            next.querySelector("a[href]") !== null
          ) {
            return false;
          }
        }
        return true;
      })
      .catch(() => true);

    if (!shouldExpand) {
      continue;
    }

    if (humanizer) {
      await humanizer.click(page, header);
    } else {
      await header.click();
    }
    clickedCount += 1;
    await page.waitForTimeout(150);
  }

  logger?.debug(
    "BOOK_CHAPTERS_UNFOLD",
    `Inspected ${headerCount} volume header(s), expanded ${clickedCount}`,
    { url: page.url() },
  );

  await waitForDomStable(page, { logger, settleDelay: 800 });

  await findFirstVisible(page, WX_BOOK_SELECTORS.chapterLinks, {
    timeoutMs: 12_000,
  });
}

/**
 * Extracts all chapter entries from the open Chapters tab in a single DOM pass.
 */
export async function extractChapterList(
  page: Page,
  options: { isFreeForAll?: boolean } = {},
): Promise<ChapterListItem[]> {
  const isFreeForAll = Boolean(options.isFreeForAll);
  const pageUrl = page.url();

  const rawItems = await page.evaluate(() => {
    const panel = document.querySelector('div[role="tabpanel"]') || document;
    const regionLinks = Array.from(
      panel.querySelectorAll('div[role="region"] a[href]'),
    );
    const headingLinks =
      regionLinks.length > 0
        ? regionLinks
        : Array.from(panel.querySelectorAll("div a[href]"));

    const seen = new Set<string>();
    const results: Array<{
      href: string;
      text: string;
      title: string;
      volume?: string;
      isOwned: boolean;
      isWait: boolean;
      isLocked: boolean;
    }> = [];

    for (const anchor of headingLinks) {
      const href = anchor.getAttribute("href") || "";
      if (!href || href.startsWith("#") || seen.has(href)) {
        continue;
      }
      if (!/\/chapter/i.test(href) && !anchor.closest('[role="region"]')) {
        continue;
      }
      seen.add(href);

      // Inline checks avoid inner named functions (which esbuild/tsx wraps with
      // `__name(...)`, causing ReferenceError inside browser page.evaluate()).
      const badgeOnlyRe = /^(owned|wait|free|locked|vip|advance)$/i;

      // Extract the chapter title from non-badge elements/text tokens so words like
      // "Free", "Wait", "Owned", or "VIP" inside a real chapter title are preserved intact.
      const titleParts: string[] = [];
      const textParts: string[] = [];
      const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
      let currentNode: Node | null = walker.nextNode();
      while (currentNode) {
        const part = (currentNode.textContent || "").replace(/\s+/g, " ").trim();
        if (part) {
          textParts.push(part);
          let insideBadge = false;
          let parent = currentNode.parentElement;
          while (parent && parent !== anchor) {
            const pTitle = (parent.getAttribute("title") || "").toLowerCase();
            if (
              pTitle === "wait" ||
              pTitle.includes("lock") ||
              pTitle.includes("vip") ||
              parent.getAttribute("data-locked") === "true"
            ) {
              insideBadge = true;
              break;
            }
            parent = parent.parentElement;
          }
          if (!insideBadge && !badgeOnlyRe.test(part)) {
            titleParts.push(part);
          }
        }
        currentNode = walker.nextNode();
      }
      const text = textParts.join(" ").trim();
      const candidateEls = Array.from(anchor.querySelectorAll("span, div, p"));
      let firstNonBadgeChild: Element | undefined;
      for (const el of candidateEls) {
        const elTitle = (el.getAttribute("title") || "").toLowerCase();
        if (
          elTitle === "wait" ||
          elTitle.includes("lock") ||
          elTitle.includes("vip") ||
          el.getAttribute("data-locked") === "true"
        ) {
          continue;
        }
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (t.length > 0 && !badgeOnlyRe.test(t)) {
          firstNonBadgeChild = el;
          break;
        }
      }
      const rawTitle = (
        firstNonBadgeChild?.textContent ||
        titleParts.join(" ") ||
        text
      )
        .replace(/\s+/g, " ")
        .trim();
      const isOwned =
        /\bowned\b/i.test(text) ||
        textParts.some((part) => /^owned$/i.test(part));
      const isWait = Boolean(anchor.querySelector('div[title="wait"], [title="wait"]'));
      const isLocked =
        isWait ||
        Boolean(
          anchor.querySelector(
            '[title*="lock" i], [title*="vip" i], [data-locked="true"], svg.lucide-lock',
          ),
        ) ||
        /\b(locked|vip only|advance)\b/i.test(text);

      // Walk up to find the nearest volume heading (h3)
      let volume: string | undefined;
      let cursor: Element | null = anchor.closest('[role="region"]') || anchor.parentElement;
      if (cursor) {
        const prevHeading = cursor.previousElementSibling;
        if (prevHeading && /H[234]/.test(prevHeading.tagName)) {
          volume = (prevHeading.textContent || "").replace(/\s+/g, " ").trim() || undefined;
        } else {
          const parentH3 = cursor.parentElement?.querySelector(":scope > h3");
          if (parentH3) {
            volume = (parentH3.textContent || "").replace(/\s+/g, " ").trim() || undefined;
          }
        }
      }

      results.push({
        href,
        text,
        title: rawTitle || href,
        ...(volume ? { volume } : {}),
        isOwned,
        isWait,
        isLocked,
      });
    }

    return results;
  });

  return rawItems.map((item, idx) => {
    const absoluteUrl = new URL(item.href, pageUrl).href;
    let slug: string;
    try {
      slug = extractBookSlug(absoluteUrl);
    } catch {
      slug = `chapter-${idx + 1}`;
    }
    const isReadable =
      isFreeForAll || item.isOwned || (!item.isWait && !item.isLocked);

    return {
      index: idx + 1,
      href: item.href,
      url: absoluteUrl,
      slug,
      title: item.title || `Chapter ${idx + 1}`,
      ...(item.volume ? { volume: item.volume } : {}),
      isOwned: item.isOwned,
      isWait: item.isWait,
      isLocked: item.isLocked,
      isReadable,
    };
  });
}

/**
 * Extracts rich book metadata (title, author, translator, synopsis, tags, cover URL)
 * from an open WX novel page.
 */
export async function extractBookMetadataFromPage(
  page: Page,
  bookUrl: string,
  defaultLang = "en",
): Promise<BookMetadata> {
  const slug = extractBookSlug(bookUrl);

  const raw = await page.evaluate(() => {
    const h1 = document.querySelector("h1")?.textContent?.replace(/\s+/g, " ").trim() || undefined;
    const ogTitle =
      document.querySelector('meta[property="og:title"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      undefined;

    const author =
      document.querySelector('meta[name="author"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      document.querySelector('a[href*="/author/"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      document.querySelector('[class*="author"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      undefined;

    const translator =
      document.querySelector('a[href*="/translator/"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      document.querySelector('[class*="translator"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      undefined;

    const description =
      document.querySelector('meta[property="og:description"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      document.querySelector('meta[name="description"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      document.querySelector('[class*="synopsis"], [data-testid="novel-synopsis"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      undefined;

    const tagNodes = Array.from(
      document.querySelectorAll('a[href*="/genres/"], a[href*="/tags/"], [data-testid="novel-tag"]'),
    );
    const tags = Array.from(
      new Set(
        tagNodes
          .map((n) => (n.textContent || "").replace(/\s+/g, " ").trim())
          .filter((t) => t.length > 0 && t.length <= 40),
      ),
    );

    const coverEl =
      document.querySelector('img[src^="https://cdn.wx.example.com/images/covers/"]') ||
      document.querySelector('img[src*="/covers/"]');
    const coverUrl =
      coverEl?.getAttribute("src")?.trim() ||
      document.querySelector('meta[property="og:image"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      undefined;

    return {
      h1,
      ogTitle,
      author,
      translator,
      description,
      tags,
      coverUrl,
    };
  });

  const titleSource = raw.h1 || raw.ogTitle || slug;
  const title = cleanBookTitle(titleSource, slug);

  return {
    slug,
    title,
    author: raw.author || "Unknown",
    ...(raw.translator ? { translator: raw.translator } : {}),
    ...(raw.description ? { description: raw.description } : {}),
    ...(raw.tags.length > 0 ? { tags: raw.tags } : {}),
    lang: defaultLang,
    sourceUrl: bookUrl,
    identifier: bookUrl,
    ...(raw.coverUrl ? { coverUrl: new URL(raw.coverUrl, page.url()).href } : {}),
  };
}

/**
 * Detects image format and extension from magic bytes and Content-Type header.
 */
export function detectImageFormat(
  bytes: Uint8Array,
  contentType?: string,
): { ext: string; mediaType: string } {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mediaType: "image/jpeg" };
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { ext: "png", mediaType: "image/png" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: "webp", mediaType: "image/webp" };
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    return { ext: "gif", mediaType: "image/gif" };
  }

  const ct = (contentType || "").toLowerCase();
  if (ct.includes("png")) return { ext: "png", mediaType: "image/png" };
  if (ct.includes("webp")) return { ext: "webp", mediaType: "image/webp" };
  if (ct.includes("gif")) return { ext: "gif", mediaType: "image/gif" };
  return { ext: "jpg", mediaType: "image/jpeg" };
}

async function tryConvertWebpToJpegInBrowser(
  page: Page,
  webpBytes: Uint8Array,
): Promise<Buffer | null> {
  try {
    const base64In = Buffer.from(webpBytes).toString("base64");
    const jpegBase64 = await page.evaluate(async (b64: string) => {
      const binary = atob(b64);
      const arr = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        arr[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([arr], { type: "image/webp" });
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        bitmap.close();
        return null;
      }
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
      return dataUrl.replace(/^data:image\/jpeg;base64,/, "");
    }, base64In);

    if (!jpegBase64) {
      return null;
    }
    return Buffer.from(jpegBase64, "base64");
  } catch {
    return null;
  }
}

/**
 * Downloads the book cover image atomically into `<bookDir>/cover.<ext>`,
 * converting WebP to JPEG in-browser by default for universal EPUB3 reader support.
 */
export async function downloadBookCover(
  page: Page,
  bookDir: string,
  coverUrl: string | undefined,
  options: {
    logger?: StructuredLogger;
    convertWebpToJpeg?: boolean;
    filenameBase?: string;
  } = {},
): Promise<string | undefined> {
  const { logger, convertWebpToJpeg = true, filenameBase = "cover" } = options;

  let resolvedUrl = coverUrl;
  if (!resolvedUrl) {
    resolvedUrl = await page
      .locator(WX_BOOK_SELECTORS.cover.map((s) => ("css" in s ? s.css : "")).filter(Boolean).join(", "))
      .first()
      .evaluate(
        (el) => el.getAttribute("src") || el.getAttribute("content") || undefined,
        undefined,
        { timeout: 1_500 },
      )
      .catch(() => undefined);
  }
  if (!resolvedUrl) {
    logger?.warn("BOOK_COVER_MISSING", "No cover URL found on novel page", {
      url: page.url(),
    });
    return undefined;
  }

  const fetched = await fetchValidatedImageBytes(page, resolvedUrl);
  let bytes: Uint8Array = fetched.bytes;
  let format = detectImageFormat(bytes, fetched.contentType);

  if (format.ext === "webp" && convertWebpToJpeg) {
    const converted = await tryConvertWebpToJpegInBrowser(page, bytes);
    if (converted && converted.length > 0) {
      bytes = converted;
      format = { ext: "jpg", mediaType: "image/jpeg" };
    } else {
      logger?.debug(
        "BOOK_COVER_WEBP_FALLBACK",
        "Could not transcode WebP cover to JPEG; saving original WebP",
      );
    }
  }

  const filename = `${filenameBase}.${format.ext}`;
  await writeFileAtomic(path.join(bookDir, filename), bytes);
  logger?.info("BOOK_COVER_SAVED", `Saved cover image ${filename}`, {
    data: { file: filename, media_type: format.mediaType, bytes: bytes.byteLength },
  });
  return filename;
}
