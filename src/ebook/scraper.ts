import { access } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page } from "patchright";
import {
  gotoWithChallengeGuard,
  HttpStatusError,
  HumanInterventionRequiredError,
  retryWithBackoff,
  saveCookiesToFile,
  waitForDomStable,
  writeFileAtomic,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";

// Backward compatibility for callers importing these symbols from scraper.ts (e.g. epub.ts, tests).
export {
  HttpStatusError,
  parseRetryAfterMs,
  resolveCloudflareTurnstile,
  type CloudflareTurnstileOutcome,
} from "@rdartus/patchright-kit";
import {
  guardAgainstHumanChallenge,
  WxSessionError,
} from "../auth.js";
import { evaluateMemoryPressure, formatMemoryLogData } from "../memory.js";
import { resolveSiteAdapter } from "../sites/registry.js";
import { WxSiteAdapter } from "../sites/wx.js";
import { extractBookSlug } from "../wx/bookPage.js";
import {
  CHAPTERS_DIRNAME,
  computeContentSha256,
  formatChapterFilename,
  getBookDir,
  readBookManifest,
  writeBookManifest,
} from "./manifest.js";
import { renderPandocMetadataYaml } from "./metadata.js";
import type {
  BookManifest,
  ChapterManifestEntry,
  ScrapeBookOptions,
  ScrapeBookResult,
} from "./types.js";

const DEFAULT_MIN_CONTENT_LENGTH = 80;
const DEFAULT_MANIFEST_FLUSH_EVERY = 10;

const WX_FALLBACK_ADAPTER = new WxSiteAdapter();

function countWords(text: string): number {
  const matches = text.trim().match(/\S+/g);
  return matches ? matches.length : 0;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts a single WX chapter page to clean Markdown (kept for backward
 * compatibility with `src/epub.ts`). Delegates directly to `WxSiteAdapter`.
 */
export async function extractChapterMarkdownFromPage(
  page: Page,
  chapterUrl: string,
  options: {
    chapterId: string;
    fallbackTitle: string;
    bookDir?: string;
    includeImages?: boolean;
    minContentLength?: number;
    logger?: StructuredLogger;
  },
): Promise<{ status: "ok"; title: string; markdown: string } | { status: "locked"; reason: string }> {
  await gotoWithChallengeGuard(page, chapterUrl, { logger: options.logger });
  return WX_FALLBACK_ADAPTER.extractChapterContent(page, chapterUrl, options);
}

/**
 * Incrementally scrapes readable chapters from any supported webnovel site into
 * `<ebooksDir>/books/<slug>/` with atomic per-chapter writes, batched crash-safe
 * manifest.json flushes, HTTP status awareness, adaptive per-site pacing, and
 * Cloudflare/CAPTCHA human-in-the-loop protection.
 */
export async function scrapeBookToMarkdown(
  page: Page,
  context: BrowserContext,
  options: ScrapeBookOptions & {
    logger?: StructuredLogger;
    humanizer?: Humanizer;
    cloudflareTurnstile?: {
      detectTimeoutMs?: number;
      resolveTimeoutMs?: number;
    };
  },
): Promise<ScrapeBookResult> {
  const {
    bookUrl,
    ebooksDir,
    lang = "en",
    startChapter,
    endChapter,
    maxChapters,
    includeImages = false,
    convertCoverWebpToJpeg = true,
    dryRun = false,
    minContentLength = DEFAULT_MIN_CONTENT_LENGTH,
    manifestFlushEvery = DEFAULT_MANIFEST_FLUSH_EVERY,
    customSelectors,
    humanIntervention,
    diagnostics,
    saveCookiesFile,
    cookieOwnerUid,
    cookieOwnerGid,
    onRecycleBrowser,
    logger,
    humanizer,
    cloudflareTurnstile,
  } = options;

  const adapter = resolveSiteAdapter(bookUrl, {
    adapter: options.adapter,
    wxSiteUrl: options.wxSiteUrl,
  });

  const effectiveDelayMin =
    options.chapterDelayMinMs ?? adapter.defaultPacing.chapterDelayMinMs;
  const effectiveDelayMax = Math.max(
    effectiveDelayMin,
    options.chapterDelayMaxMs ?? adapter.defaultPacing.chapterDelayMaxMs,
  );
  const recycleEveryChapters = Math.max(
    1,
    options.recycleEveryChapters ?? adapter.defaultPacing.recycleEveryChapters,
  );
  const tabRecycleEveryChapters = Math.max(
    1,
    options.tabRecycleEveryChapters ??
      Math.min(10, Math.max(1, Math.floor(recycleEveryChapters / 2))),
  );
  const flushThreshold = Math.max(1, manifestFlushEvery);

  const slug = options.slugOverride
    ? options.slugOverride
        .toLowerCase()
        .replace(/\.\.+/g, "-")
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "")
    : extractBookSlug(bookUrl);

  const bookDir = getBookDir(ebooksDir, slug);
  const chaptersDir = path.join(bookDir, CHAPTERS_DIRNAME);

  logger?.info(
    "EBOOK_SCRAPE_START",
    `Starting eBook scrape for "${slug}" (adapter=${adapter.id}, pacing=${effectiveDelayMin}..${effectiveDelayMax}ms)`,
    {
      url: bookUrl,
      data: {
        slug,
        adapter: adapter.id,
        delay_min_ms: effectiveDelayMin,
        delay_max_ms: effectiveDelayMax,
        start_chapter: startChapter,
        end_chapter: endChapter,
        max_chapters: maxChapters,
        manifest_flush_every: flushThreshold,
      },
    },
  );

  let activeContext = context;

  const gotoGuarded = async (target: Page, url: string): Promise<void> => {
    await gotoWithChallengeGuard(target, url, {
      humanizer,
      logger,
      cloudflareTurnstile,
      challengeGuard: (p) =>
        guardAgainstHumanChallenge(p, activeContext, {
          logger,
          diagnostics,
          humanIntervention,
          saveCookiesFile,
          cookieOwnerUid,
          cookieOwnerGid,
          storeId: adapter.id,
        }),
    });
  };

  await retryWithBackoff(
    async () => {
      await gotoGuarded(page, bookUrl);
    },
    {
      maxAttempts: 3,
      baseDelayMs: adapter.capabilities.conservativePacing ? 1_500 : 600,
      maxDelayMs: adapter.capabilities.conservativePacing ? 8_000 : 5_000,
      shouldRetry: (err) => {
        if (
          err instanceof WxSessionError ||
          err instanceof HumanInterventionRequiredError
        ) {
          return false;
        }
        if (err instanceof HttpStatusError && !err.retryable) {
          return false;
        }
        return true;
      },
      onRetry: (err, attempt, delayMs) => {
        logger?.warn(
          "EBOOK_BOOK_RETRY",
          `Retrying book page "${slug}" (attempt ${attempt}, wait ${delayMs}ms)`,
          {
            url: bookUrl,
            data: { error: err instanceof Error ? err.message : String(err) },
          },
        );
      },
    },
  );
  await adapter.ensureReady?.(page, { logger, humanizer, customSelectors });
  await waitForDomStable(page, { logger });

  if (humanizer && adapter.defaultPacing.bookPageDelayMaxMs > 0) {
    await humanizer.delay(
      adapter.defaultPacing.bookPageDelayMinMs,
      adapter.defaultPacing.bookPageDelayMaxMs,
    );
  }

  const metadata = await adapter.extractMetadata(page, bookUrl, {
    defaultLang: lang,
    logger,
    humanizer,
    customSelectors,
  });

  const existingManifest = await readBookManifest(bookDir);
  let coverFile = existingManifest?.coverFile;
  if (!dryRun && (!coverFile || !(await pathExists(path.join(bookDir, coverFile))))) {
    coverFile = await adapter
      .downloadCover(page, bookDir, metadata.coverUrl, {
        logger,
        humanizer,
        customSelectors,
        convertWebpToJpeg: convertCoverWebpToJpeg,
      })
      .catch((error) => {
        logger?.warn("BOOK_COVER_ERROR", "Cover download failed — continuing without cover", {
          url: bookUrl,
          data: { error: error instanceof Error ? error.message : String(error) },
        });
        return undefined;
      });
  }

  const { isFreeForAll, chapters: listedChapters } = await adapter.extractChapters(page, {
    logger,
    humanizer,
    customSelectors,
  });
  const readableChapters = listedChapters.filter((ch) => ch.isReadable);

  // Release the TOC DOM (often thousands of nodes) while chapter scraping runs in its own tab
  if (!page.isClosed()) {
    await page.goto("about:blank", { waitUntil: "commit" }).catch(() => undefined);
  }

  const byUrl = new Map<string, ChapterManifestEntry>();
  if (existingManifest) {
    for (const entry of existingManifest.chapters) {
      byUrl.set(entry.url, entry);
    }
  }

  const manifest: BookManifest = {
    version: 1,
    slug,
    sourceUrl: bookUrl,
    adapter: adapter.id,
    metadata,
    ...(coverFile ? { coverFile } : {}),
    isFreeForAll,
    updatedAt: new Date().toISOString(),
    chapters: existingManifest ? [...existingManifest.chapters] : [],
    ...(existingManifest?.lastBuild ? { lastBuild: existingManifest.lastBuild } : {}),
  };

  if (!dryRun) {
    await writeFileAtomic(
      path.join(bookDir, "metadata.yaml"),
      renderPandocMetadataYaml(metadata),
    );
    await writeBookManifest(bookDir, manifest);
  }

  let manifestDirty = false;
  let pendingManifestWrites = 0;

  const flushManifestIfNeeded = async (force = false): Promise<void> => {
    if (dryRun || !manifestDirty) {
      return;
    }
    if (!force && pendingManifestWrites < flushThreshold) {
      return;
    }
    manifest.chapters = Array.from(byUrl.values()).sort(
      (a, b) => a.index - b.index,
    );
    await writeBookManifest(bookDir, manifest);
    manifestDirty = false;
    pendingManifestWrites = 0;
  };

  let scrapedCount = 0;
  let visitedSinceRecycle = 0;
  let visitedSinceTabReset = 0;
  let skippedCount = 0;
  let lockedCount = 0;
  let errorCount = 0;

  let chapterPage: Page | null = null;

  const ensureChapterPage = async (): Promise<Page> => {
    if (!chapterPage || chapterPage.isClosed()) {
      chapterPage = await activeContext.newPage();
    }
    return chapterPage;
  };

  const getOpenChapterPage = (): Page | null => {
    return chapterPage && !chapterPage.isClosed() ? chapterPage : null;
  };

  const closeChapterPage = async (): Promise<void> => {
    const active = chapterPage;
    chapterPage = null;
    if (active && !active.isClosed()) {
      await active.close().catch(() => undefined);
    }
  };

  try {
    for (let i = 0; i < listedChapters.length; i += 1) {
      const ch = listedChapters[i];

      if (startChapter !== undefined && ch.index < startChapter) {
        continue;
      }
      if (endChapter !== undefined && ch.index > endChapter) {
        continue;
      }

      if (!ch.isReadable) {
        lockedCount += 1;
        continue;
      }

      const prev = byUrl.get(ch.url);
      if (prev && prev.status === "ok") {
        const prevPath = path.join(chaptersDir, prev.filename);
        if (await pathExists(prevPath)) {
          skippedCount += 1;
          continue;
        }
      }

      if (maxChapters !== undefined && scrapedCount >= maxChapters) {
        logger?.info(
          "EBOOK_SCRAPE_LIMIT",
          `Reached maxChapters=${maxChapters} for "${slug}"`,
          { data: { scraped_count: scrapedCount } },
        );
        break;
      }

      const filename = formatChapterFilename(ch.index, ch.slug);
      const chapterId = `ch${String(ch.index).padStart(4, "0")}`;

      if (dryRun) {
        logger?.info(
          "EBOOK_SCRAPE_DRY_RUN",
          `Dry-run: would scrape [${ch.index}/${listedChapters.length}] ${ch.title}`,
          { url: ch.url },
        );
        scrapedCount += 1;
        continue;
      }

      // Proactive/reactive RAM purge before navigating to the next chapter
      if (visitedSinceRecycle > 0 && onRecycleBrowser) {
        const hitChapterInterval = visitedSinceRecycle >= recycleEveryChapters;
        const memDecision = await evaluateMemoryPressure(
          {
            maxRatio: options.memoryRecycleRatio,
            maxBytes: options.memoryRecycleMaxBytes,
          },
          options.readMemorySnapshot,
        );
        if (hitChapterInterval || memDecision.shouldRecycle) {
          const reason = memDecision.shouldRecycle
            ? "memory_pressure"
            : "chapter_interval";
          logger?.info(
            "EBOOK_BROWSER_RECYCLE",
            `Recycling browser before chapter ${ch.index} (reason=${reason}, visited=${visitedSinceRecycle}, scraped=${scrapedCount})`,
            {
              data: {
                reason,
                visited_since_recycle: visitedSinceRecycle,
                scraped_count: scrapedCount,
                ...formatMemoryLogData(memDecision.snapshot),
              },
            },
          );
          await flushManifestIfNeeded(true);
          if (saveCookiesFile && logger) {
            await saveCookiesToFile(activeContext, saveCookiesFile, logger, {
              mergeWithExisting: true,
              pruneExpired: true,
              ownerUid: cookieOwnerUid,
              ownerGid: cookieOwnerGid,
            }).catch(() => undefined);
          }
          await closeChapterPage();
          const recycled = await onRecycleBrowser();
          if (recycled?.context) {
            activeContext = recycled.context;
          }
          visitedSinceRecycle = 0;
          visitedSinceTabReset = 0;
        } else if (visitedSinceTabReset >= tabRecycleEveryChapters) {
          await closeChapterPage();
          visitedSinceTabReset = 0;
          logger?.debug(
            "EBOOK_TAB_RECYCLE",
            `Closed chapter tab before chapter ${ch.index} to free renderer memory`,
            {
              data: {
                visited_since_recycle: visitedSinceRecycle,
                tab_recycle_every: tabRecycleEveryChapters,
                ...formatMemoryLogData(memDecision.snapshot),
              },
            },
          );
        }
      } else if (visitedSinceTabReset >= tabRecycleEveryChapters) {
        await closeChapterPage();
        visitedSinceTabReset = 0;
        logger?.debug(
          "EBOOK_TAB_RECYCLE",
          `Closed chapter tab before chapter ${ch.index} to free renderer memory`,
          {
            data: {
              visited_since_recycle: visitedSinceRecycle,
              tab_recycle_every: tabRecycleEveryChapters,
            },
          },
        );
      }

      try {
        const outcome = await retryWithBackoff(
          async () => {
            const tab = await ensureChapterPage();
            await gotoGuarded(tab, ch.url);
            return adapter.extractChapterContent(tab, ch.url, {
              chapterId,
              fallbackTitle: ch.title,
              bookDir,
              includeImages,
              minContentLength,
              logger,
              humanizer,
              customSelectors,
            });
          },
          {
            maxAttempts: 3,
            baseDelayMs: adapter.capabilities.conservativePacing ? 1_500 : 600,
            maxDelayMs: adapter.capabilities.conservativePacing ? 8_000 : 5_000,
            shouldRetry: (err) => {
              if (
                err instanceof WxSessionError ||
                err instanceof HumanInterventionRequiredError
              ) {
                return false;
              }
              if (err instanceof HttpStatusError && !err.retryable) {
                return false;
              }
              return true;
            },
            onRetry: (err, attempt, delayMs) => {
              logger?.warn(
                "EBOOK_CHAPTER_RETRY",
                `Retrying chapter ${ch.index} (attempt ${attempt}, wait ${delayMs}ms)`,
                {
                  url: ch.url,
                  data: { error: err instanceof Error ? err.message : String(err) },
                },
              );
            },
          },
        );

        let entry: ChapterManifestEntry;
        if (outcome.status === "locked") {
          lockedCount += 1;
          entry = {
            index: ch.index,
            slug: ch.slug,
            url: ch.url,
            title: ch.title,
            ...(ch.volume ? { volume: ch.volume } : {}),
            filename,
            status: "locked",
            error: outcome.reason,
            scrapedAt: new Date().toISOString(),
          };
          logger?.warn(
            "EBOOK_CHAPTER_LOCKED",
            `Chapter ${ch.index} is locked — skipped without writing .md`,
            { url: ch.url, data: { reason: outcome.reason } },
          );
        } else {
          await writeFileAtomic(path.join(chaptersDir, filename), outcome.markdown);
          scrapedCount += 1;
          entry = {
            index: ch.index,
            slug: ch.slug,
            url: ch.url,
            title: outcome.title,
            ...(ch.volume ? { volume: ch.volume } : {}),
            filename,
            status: "ok",
            wordCount: countWords(outcome.markdown),
            sha256: computeContentSha256(outcome.markdown),
            scrapedAt: new Date().toISOString(),
          };
          logger?.info(
            "EBOOK_CHAPTER_SAVED",
            `[${ch.index}/${listedChapters.length}] Saved ${filename} (${entry.wordCount} words)`,
            { url: ch.url },
          );
        }

        byUrl.set(ch.url, entry);
        manifestDirty = true;
        pendingManifestWrites += 1;
        await flushManifestIfNeeded(false);
      } catch (error) {
        if (
          error instanceof WxSessionError ||
          error instanceof HumanInterventionRequiredError
        ) {
          throw error;
        }
        errorCount += 1;
        const message = error instanceof Error ? error.message : String(error);
        const entry: ChapterManifestEntry = {
          index: ch.index,
          slug: ch.slug,
          url: ch.url,
          title: ch.title,
          ...(ch.volume ? { volume: ch.volume } : {}),
          filename,
          status: "error",
          error: message,
          scrapedAt: new Date().toISOString(),
        };
        byUrl.set(ch.url, entry);
        manifestDirty = true;
        pendingManifestWrites += 1;
        await flushManifestIfNeeded(false);
        logger?.error("EBOOK_CHAPTER_ERROR", `Failed to scrape chapter ${ch.index}: ${message}`, {
          url: ch.url,
        });
        await closeChapterPage();
        visitedSinceTabReset = 0;
      }

      visitedSinceRecycle += 1;
      if (getOpenChapterPage()) {
        visitedSinceTabReset += 1;
      }

      const openTab = getOpenChapterPage();
      if (
        humanizer &&
        adapter.defaultPacing.simulateReadingScroll &&
        openTab
      ) {
        await humanizer.simulateReading(openTab);
      }
      if (humanizer && effectiveDelayMax > 0) {
        await humanizer.delay(effectiveDelayMin, effectiveDelayMax);
      }
    }
  } finally {
    await flushManifestIfNeeded(true);
    await closeChapterPage();
  }

  const manifestPath = path.join(bookDir, "manifest.json");
  logger?.event({
    step: "EBOOK_SCRAPE_COMPLETE",
    status: errorCount > 0 ? "WARN" : "SUCCESS",
    url: bookUrl,
    message: `Finished scraping "${slug}" (${adapter.id}): ${scrapedCount} scraped, ${skippedCount} skipped, ${lockedCount} locked, ${errorCount} error(s)`,
    data: {
      slug,
      adapter: adapter.id,
      total_listed: listedChapters.length,
      total_readable: readableChapters.length,
      scraped_count: scrapedCount,
      skipped_count: skippedCount,
      locked_count: lockedCount,
      error_count: errorCount,
    },
  });

  return {
    slug,
    adapter: adapter.id,
    bookDir,
    manifestPath,
    totalListed: listedChapters.length,
    totalReadable: readableChapters.length,
    scrapedCount,
    skippedCount,
    lockedCount,
    errorCount,
    ...(coverFile ? { coverFile } : {}),
  };
}
