import { access } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page, Response } from "patchright";
import {
  HumanInterventionRequiredError,
  retryWithBackoff,
  saveCookiesToFile,
  waitForDomStable,
  writeFileAtomic,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import {
  guardAgainstHumanChallenge,
  WxSessionError,
} from "../auth.js";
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
const MAX_RETRY_AFTER_MS = 60_000;
const NON_RETRYABLE_STATUSES = new Set([404, 410]);
const TRANSIENT_STATUSES = new Set([429, 502, 503, 504, 520, 521, 522, 523, 524]);

const WX_FALLBACK_ADAPTER = new WxSiteAdapter();

export class HttpStatusError extends Error {
  readonly status: number;
  readonly url: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    url: string,
    retryable: boolean,
    retryAfterMs?: number,
  ) {
    super(
      `HTTP ${status} while fetching ${url}${retryAfterMs ? ` (Retry-After ${retryAfterMs}ms)` : ""}`,
    );
    this.name = "HttpStatusError";
    this.status = status;
    this.url = url;
    this.retryable = retryable;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}



/**
 * Détecte et clique sur la checkbox Cloudflare Turnstile si elle est présente.
 * Gère aussi le cas du challenge "invisible" qui se résout tout seul.
 */
export async function resolveCloudflareTurnstile(
  page: Page,
  options?: { humanizer?: any; logger?: any }
): Promise<boolean> {
  const { humanizer, logger } = options || {};

  try {
    // 1. On cible l'iframe de Cloudflare (timeout court : si pas là après 4s, c'est qu'il n'y a pas de challenge visible)
    const cfFrame = page.frameLocator('iframe[src*="challenges.cloudflare.com"]');
    
    // 2. On cherche la checkbox à l'intérieur de l'iframe
    const checkbox = cfFrame.locator('input[type="checkbox"]').first();

    // On attend qu'elle soit visible (max 4 secondes). Si ça throw, c'est un challenge invisible ou pas de challenge.
    await checkbox.waitFor({ state: 'visible', timeout: 4000 });
    
    logger?.info("CF_TURNSTILE_DETECTED", "Challenge Turnstile visible détecté. Tentative de résolution...");

    // 3. Simulation humaine avant le clic
    if (humanizer && typeof humanizer.delay === 'function') {
      await humanizer.delay(800, 1500); // Délai de réaction humain
    } else {
      await page.waitForTimeout(800 + Math.random() * 700);
    }

    // 4. Récupérer les coordonnées pour un mouvement de souris naturel (pas un téléportation instantanée)
    const box = await checkbox.boundingBox();
    if (box) {
      // On bouge la souris vers le centre de la checkbox en plusieurs étapes (steps)
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 15 });
      
      if (humanizer && typeof humanizer.delay === 'function') {
        await humanizer.delay(300, 600); // Micro-pause avant le clic
      } else {
        await page.waitForTimeout(300 + Math.random() * 300);
      }

      // 5. Le clic réel
      await checkbox.click();
      logger?.info("CF_TURNSTILE_CLICKED", "Checkbox Turnstile cliquée.");
    } else {
      // Fallback si boundingBox échoue (rare)
      await checkbox.click();
    }

    // 6. Attendre la résolution du challenge
    // Soit l'iframe disparaît, soit un élément de succès apparaît
    await Promise.race([
      // Attendre que l'iframe disparaisse du DOM
      page.waitForFunction(() => {
        return !document.querySelector('iframe[src*="challenges.cloudflare.com"]');
      }, { timeout: 10000 }),
      
      // OU attendre que le cookie cf_clearance soit défini (signe de réussite)
      page.waitForFunction(() => {
        return document.cookie.includes("cf_clearance=");
      }, { timeout: 10000 })
    ]);

    logger?.info("CF_TURNSTILE_RESOLVED", "Challenge Turnstile résolu avec succès !");
    return true;

  } catch (error: any) {
    // Si c'est une erreur de timeout sur le waitFor, c'est probablement un challenge "invisible" 
    // qui s'est résolu tout seul, ou il n'y en a pas. Ce n'est pas une erreur fatale.
    if (error.message.includes('Timeout')) {
      logger?.info("CF_TURNSTILE_INVISIBLE", "Aucun challenge visible trouvé (ou challenge invisible déjà résolu).");
      return true; 
    }
    
    // Si c'est une autre erreur (ex: element intercepté), on lève une alerte pour intervention humaine
    logger?.error("CF_TURNSTILE_FAILED", "Échec de la résolution automatique du Turnstile.", { error: error.message });
    throw new HumanInterventionRequiredError(
      "Échec du clic sur le challenge Cloudflare Turnstile. Intervention humaine requise.",
      error,
    );
  }
}


/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into ms,
 * capped at `maxMs`.
 */
export function parseRetryAfterMs(
  headerValue: string | undefined,
  maxMs = MAX_RETRY_AFTER_MS,
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1_000, maxMs);
    }
    return undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = Math.max(0, parsedDate - Date.now());
    return Math.min(delta, maxMs);
  }
  return undefined;
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function assertOkOrThrowHttpStatus(
  response: Response | null,
  url: string,
): { retryAfterMs?: number } {
  if (!response) {
    return {};
  }
  const status = response.status();
  if (status < 400) {
    return {};
  }
  if (NON_RETRYABLE_STATUSES.has(status)) {
    throw new HttpStatusError(status, url, false);
  }
  if (TRANSIENT_STATUSES.has(status)) {
    const retryAfterMs = parseRetryAfterMs(response.headers()["retry-after"]);
    throw new HttpStatusError(status, url, true, retryAfterMs);
  }
  throw new HttpStatusError(status, url, status >= 500);
}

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
  const response = await page.goto(chapterUrl, { waitUntil: "domcontentloaded" });
  assertOkOrThrowHttpStatus(response, chapterUrl);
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
  const recycleEveryChapters =
    options.recycleEveryChapters ?? adapter.defaultPacing.recycleEveryChapters;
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

  await retryWithBackoff(
    async () => {
      const bookResponse = await page.goto(bookUrl, { waitUntil: "domcontentloaded" });
      // Always check Cloudflare/human challenge BEFORE rejecting HTTP 403/503 status codes.

      // 2. NOUVEAU : Tenter de résoudre le challenge Turnstile AVANT toute autre vérification
      await resolveCloudflareTurnstile(page, { logger, humanizer });

      const challengeResolved = await guardAgainstHumanChallenge(page, activeContext, {
        logger,
        diagnostics,
        humanIntervention,
        saveCookiesFile,
        cookieOwnerUid,
        cookieOwnerGid,
        storeId: adapter.id,
      });
      if (!challengeResolved) {
        try {
          assertOkOrThrowHttpStatus(bookResponse, bookUrl);
        } catch (httpErr) {
          if (
            httpErr instanceof HttpStatusError &&
            httpErr.retryable &&
            httpErr.retryAfterMs &&
            httpErr.retryAfterMs > 0
          ) {
            logger?.warn(
              "EBOOK_HTTP_RETRY_AFTER",
              `Honoring Retry-After (${httpErr.retryAfterMs}ms) on HTTP ${httpErr.status}`,
              { url: bookUrl },
            );
            await sleep(httpErr.retryAfterMs);
          }
          throw httpErr;
        }
      }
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
  let lastRecycledAtCount = 0;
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

      try {
        const outcome = await retryWithBackoff(
          async () => {
            const tab = await ensureChapterPage();
            const response = await tab.goto(ch.url, { waitUntil: "domcontentloaded" });

            await resolveCloudflareTurnstile(tab, { logger, humanizer });
            // Always check Cloudflare/human challenge BEFORE rejecting HTTP 403/503 status codes.
            const challengeResolved = await guardAgainstHumanChallenge(tab, activeContext, {
              logger,
              diagnostics,
              humanIntervention,
              saveCookiesFile,
              cookieOwnerUid,
              cookieOwnerGid,
              storeId: adapter.id,
            });
            if (!challengeResolved) {
              try {
                assertOkOrThrowHttpStatus(response, ch.url);
              } catch (httpErr) {
                if (
                  httpErr instanceof HttpStatusError &&
                  httpErr.retryable &&
                  httpErr.retryAfterMs &&
                  httpErr.retryAfterMs > 0
                ) {
                  logger?.warn(
                    "EBOOK_HTTP_RETRY_AFTER",
                    `Honoring Retry-After (${httpErr.retryAfterMs}ms) on HTTP ${httpErr.status}`,
                    { url: ch.url },
                  );
                  await sleep(httpErr.retryAfterMs);
                }
                throw httpErr;
              }
            }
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
      }

      if (
        scrapedCount > 0 &&
        scrapedCount !== lastRecycledAtCount &&
        scrapedCount % recycleEveryChapters === 0 &&
        onRecycleBrowser
      ) {
        lastRecycledAtCount = scrapedCount;
        logger?.info(
          "EBOOK_BROWSER_RECYCLE",
          `Recycling browser after ${scrapedCount} scraped chapter(s)`,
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
      } else {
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
