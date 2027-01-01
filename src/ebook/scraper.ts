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

// --- Cloudflare Turnstile -------------------------------------------------

const CF_SUSPECT_STATUSES = new Set([403, 503]);
const CF_DETECT_TIMEOUT_MS = 4_000;
const CF_RESOLVE_TIMEOUT_MS = 20_000;
const CF_POLL_INTERVAL_MS = 200;
const CF_MAX_CLICK_ATTEMPTS = 3;
const CF_CLICK_COOLDOWN_MS = 2_500;
const CF_POST_RESOLVE_SETTLE_MS = 5_000;

export type CloudflareTurnstileOutcome =
  | "no-challenge"
  | "resolved"
  | "unresolved";

/**
 * Marqueurs DOM d'un challenge Cloudflare dans le document principal.
 * Une evaluate() peut échouer si la page navigue pendant l'appel : on retourne
 * alors false et la boucle de résolution re-vérifie l'URL au tour suivant.
 */
async function hasCloudflareChallengeMarkers(page: Page): Promise<boolean> {
  try {
    return await page.evaluate(() => {
      if (
        document.querySelector(
          'iframe[src*="challenges.cloudflare.com"], #challenge-running, #challenge-form, #challenge-stage, script[src*="/cdn-cgi/challenge-platform/"]',
        )
      ) {
        return true;
      }
      return /just a moment|attention required|verify you are human|un instant/i.test(
        document.title || "",
      );
    });
  } catch {
    return false;
  }
}

/**
 * cf_clearance est httpOnly : invisible via document.cookie. On lit sa valeur
 * via le contexte navigateur pour détecter un *changement* (un cookie déjà
 * présent au chargement ne prouve pas que le challenge courant est résolu).
 */
async function readCfClearance(page: Page): Promise<string | undefined> {
  try {
    const cookies = await page.context().cookies(page.url());
    return cookies.find((cookie) => cookie.name === "cf_clearance")?.value;
  } catch {
    return undefined;
  }
}

/**
 * Tentative de clic humanisée sur la checkbox Turnstile. Ne lève jamais :
 * un échec de clic est journalisé et la boucle de résolution réessaiera.
 * Retourne true si une tentative a eu lieu (checkbox visible), false si la
 * checkbox n'est pas (encore) visible — l'iframe peut charger après le goto.
 */
async function tryClickTurnstileCheckbox(
  page: Page,
  humanizer: Humanizer | undefined,
  logger: StructuredLogger | undefined,
): Promise<boolean> {
  try {
    const checkbox = page
      .frameLocator('iframe[src*="challenges.cloudflare.com"]')
      .locator('input[type="checkbox"]')
      .first();

    if (!(await checkbox.isVisible().catch(() => false))) {
      return false;
    }

    if (humanizer) {
      await humanizer.delay(800, 1500);
    } else {
      await sleep(800 + Math.random() * 700);
    }

    const box = await checkbox.boundingBox();
    if (box) {
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y, { steps: 15 });
      if (humanizer) {
        await humanizer.delay(300, 600);
      } else {
        await sleep(300 + Math.random() * 300);
      }
      // Clic via la souris déjà positionnée : locator.click() re-téléporterait
      // le curseur et annulerait l'approche humanisée.
      await page.mouse.click(x, y);
    } else {
      await checkbox.click({ timeout: 2_000 });
    }
    logger?.info("CF_TURNSTILE_CLICKED", "Checkbox Turnstile cliquée.");
    return true;
  } catch (error) {
    logger?.warn(
      "CF_TURNSTILE_CLICK_FAILED",
      "Échec du clic sur la checkbox Turnstile (nouvelle tentative possible).",
      {
        data: { error: error instanceof Error ? error.message : String(error) },
      },
    );
    return true;
  }
}

/**
 * Détecte un challenge Cloudflare/Turnstile et attend sa résolution.
 *
 * - Page normale (statut OK, aucun marqueur) : retour immédiat, aucun délai.
 * - Statut suspect (403/503) ou marqueurs DOM : boucle de scrutation bornée qui
 *   clique sur la checkbox si elle apparaît et attend un signal de résolution
 *   réel (navigation hors de l'interstitiel, nouveau cookie cf_clearance,
 *   disparition des marqueurs).
 * - Les timeouts de détection et de résolution sont séparés : un timeout ne
 *   signifie jamais "résolu". En cas d'échec, on retourne "unresolved" et on
 *   laisse guardAgainstHumanChallenge déclencher l'intervention humaine.
 */
export async function resolveCloudflareTurnstile(
  page: Page,
  options?: {
    humanizer?: Humanizer;
    logger?: StructuredLogger;
    statusHint?: number;
    detectTimeoutMs?: number;
    resolveTimeoutMs?: number;
  },
): Promise<CloudflareTurnstileOutcome> {
  const { humanizer, logger } = options ?? {};
  const detectTimeoutMs = options?.detectTimeoutMs ?? CF_DETECT_TIMEOUT_MS;
  const resolveTimeoutMs = options?.resolveTimeoutMs ?? CF_RESOLVE_TIMEOUT_MS;
  const suspiciousStatus =
    options?.statusHint !== undefined &&
    CF_SUSPECT_STATUSES.has(options.statusHint);

  const startUrl = page.url();
  const initialClearance = await readCfClearance(page);
  const startedAt = Date.now();

  let markersSeen = false;
  let markerFreeStreak = 0;
  let clickAttempts = 0;
  let lastClickAt = 0;

  const settleAfterNavigation = async (): Promise<void> => {
    await page
      .waitForLoadState("domcontentloaded", { timeout: 10_000 })
      .catch(() => undefined);
  };

  while (!page.isClosed()) {
    const elapsed = Date.now() - startedAt;
    const markers = await hasCloudflareChallengeMarkers(page);

    // Fast path : page normale, aucun soupçon → sortie sans attente.
    if (!markers && !markersSeen && !suspiciousStatus) {
      return "no-challenge";
    }

    // Signal 1 : l'interstitiel a navigué vers la vraie page (auto-résolution
    // ou redirection). C'est le cas des interstitiels 403 qui redirigent.
    if (page.url() !== startUrl) {
      await settleAfterNavigation();
      logger?.info(
        "CF_TURNSTILE_RESOLVED",
        "Challenge Cloudflare résolu par navigation vers la page cible.",
      );
      return "resolved";
    }

    // Signal 2 : cookie cf_clearance nouveau/modifié (challenge validé).
    const clearance = await readCfClearance(page);
    if (clearance && clearance !== initialClearance) {
      // Cloudflare recharge souvent la page après validation : on laisse une
      // courte fenêtre à la navigation pour que le document courant soit à jour.
      const settleDeadline = Date.now() + CF_POST_RESOLVE_SETTLE_MS;
      while (
        Date.now() < settleDeadline &&
        !page.isClosed() &&
        page.url() === startUrl &&
        (await hasCloudflareChallengeMarkers(page))
      ) {
        await sleep(CF_POLL_INTERVAL_MS);
      }
      if (page.url() !== startUrl) {
        await settleAfterNavigation();
      }
      logger?.info(
        "CF_TURNSTILE_RESOLVED",
        "Cookie cf_clearance obtenu : challenge Cloudflare résolu.",
      );
      return "resolved";
    }

    if (markers) {
      if (!markersSeen) {
        logger?.info(
          "CF_TURNSTILE_DETECTED",
          "Challenge Cloudflare détecté. Tentative de résolution automatique...",
        );
      }
      markersSeen = true;
      markerFreeStreak = 0;

      if (
        clickAttempts < CF_MAX_CLICK_ATTEMPTS &&
        Date.now() - lastClickAt >= CF_CLICK_COOLDOWN_MS
      ) {
        const attempted = await tryClickTurnstileCheckbox(page, humanizer, logger);
        if (attempted) {
          clickAttempts += 1;
          lastClickAt = Date.now();
        }
      }
    } else if (markersSeen) {
      // Signal 3 : les marqueurs ont disparu sans navigation (challenge
      // invisible résolu sur place). Deux tours consécutifs pour éviter les
      // faux positifs pendant un rechargement d'iframe.
      markerFreeStreak += 1;
      if (markerFreeStreak >= 2) {
        logger?.info(
          "CF_TURNSTILE_RESOLVED",
          "Challenge Cloudflare disparu (résolution invisible).",
        );
        return "resolved";
      }
    } else if (elapsed >= detectTimeoutMs) {
      // Statut 403/503 sans aucun marqueur de challenge : vraie erreur HTTP,
      // on laisse assertOkOrThrowHttpStatus décider (retry ou erreur).
      return "no-challenge";
    }

    if (markersSeen && elapsed >= resolveTimeoutMs) {
      logger?.warn(
        "CF_TURNSTILE_UNRESOLVED",
        `Challenge Cloudflare toujours présent après ${resolveTimeoutMs}ms — délégation à la garde anti-challenge.`,
      );
      return "unresolved";
    }

    await sleep(CF_POLL_INTERVAL_MS);
  }

  return "unresolved";
}

/**
 * Navigue vers `url` en suivant la dernière réponse du document principal.
 * Indispensable car un interstitiel 403/503 peut se résoudre par redirection
 * ou rechargement : la réponse initiale ne représente plus le document courant.
 */
interface TrackedNavigation {
  initialResponse: Response | null;
  currentResponse(): Response | null;
  dispose(): void;
}

async function gotoTracked(page: Page, url: string): Promise<TrackedNavigation> {
  let latest: Response | null = null;
  const onResponse = (res: Response): void => {
    const req = res.request();
    if (
      res.frame() === page.mainFrame() &&
      req.isNavigationRequest() &&
      req.resourceType() === "document"
    ) {
      latest = res;
    }
  };
  page.on("response", onResponse);
  let initial: Response | null = null;
  try {
    initial = await page.goto(url, { waitUntil: "domcontentloaded" });
  } catch (error) {
    page.off("response", onResponse);
    throw error;
  }
  return {
    initialResponse: initial,
    currentResponse: () => latest ?? initial,
    dispose: () => page.off("response", onResponse),
  };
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

  /**
   * goto + résolution Turnstile + garde anti-challenge + vérification HTTP.
   * Le statut HTTP est vérifié sur la DERNIÈRE réponse du document principal
   * (pas la réponse initiale, périmée si l'interstitiel a redirigé/rechargé),
   * et ignoré si un challenge vient d'être résolu.
   */
  const gotoWithChallengeGuard = async (target: Page, url: string): Promise<void> => {
    const nav = await gotoTracked(target, url);
    try {
      const turnstileOutcome = await resolveCloudflareTurnstile(target, {
        humanizer,
        logger,
        statusHint: nav.initialResponse?.status(),
        detectTimeoutMs: cloudflareTurnstile?.detectTimeoutMs,
        resolveTimeoutMs: cloudflareTurnstile?.resolveTimeoutMs,
      });
      const challengeResolved = await guardAgainstHumanChallenge(target, activeContext, {
        logger,
        diagnostics,
        humanIntervention,
        saveCookiesFile,
        cookieOwnerUid,
        cookieOwnerGid,
        storeId: adapter.id,
      });
      if (!challengeResolved && turnstileOutcome !== "resolved") {
        try {
          assertOkOrThrowHttpStatus(nav.currentResponse(), url);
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
              { url },
            );
            await sleep(httpErr.retryAfterMs);
          }
          throw httpErr;
        }
      }
    } finally {
      nav.dispose();
    }
  };

  await retryWithBackoff(
    async () => {
      await gotoWithChallengeGuard(page, bookUrl);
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
            await gotoWithChallengeGuard(tab, ch.url);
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
