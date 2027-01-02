import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  StructuredLogger,
  buildRuntimeLogData,
  createRunId,
  isDirectExecution,
  saveCookiesToFile,
  withStealthBrowserSession,
} from "@rdartus/patchright-kit";
import { login } from "./auth.js";
import { goBook } from "./book.js";
import {
  loadConfig,
  loadWxRuntimeConfig,
  resolveWxSiteUrl,
  type NovelSourceConfig,
} from "./config.js";
import { compileBookBySlug, scrapeBookToMarkdown } from "./ebook/index.js";
import { evaluateMemoryPressure, formatMemoryLogData } from "./memory.js";
import { sendRunSummaryWebhook } from "./notify.js";
import { checkin, checkout } from "./reward.js";
import { resolveSiteAdapter } from "./sites/registry.js";

function readAppVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, "../package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version || "unknown";
  } catch {
    return "unknown";
  }
}

export async function main(): Promise<void> {
  const version = readAppVersion();
  const runtime = loadWxRuntimeConfig();
  const config = await loadConfig();

  const activeNovels = config.novels.filter((n) => n.enabled !== false);
  const wxSiteUrl = resolveWxSiteUrl(config);
  const needsWxAuth =
    Boolean(wxSiteUrl) &&
    (config.unlock.length > 0 ||
      (runtime.ebookEnabled &&
        activeNovels.some(
          (n) =>
            resolveSiteAdapter(n.url, {
              adapter: n.adapter ?? runtime.ebookAdapter,
              wxSiteUrl: wxSiteUrl,
            }).capabilities.requiresAuth,
        )));

  const runId = createRunId();
  const logger = new StructuredLogger({
    runId,
    artifactsDir: runtime.artifactsDir,
    logLevel: runtime.logLevel,
  });
  const memoryRecycleMaxBytes =
    runtime.browserMemoryRecycleMb !== undefined
      ? runtime.browserMemoryRecycleMb * 1024 * 1024
      : undefined;

  const runStartedAt = Date.now();
  const bookErrors: Array<{ url: string; message: string }> = [];
  const ebookErrors: Array<{ url: string; message: string }> = [];
  const booksToBuild: Array<{ slug: string; url: string; lang: string }> = [];
  let unlockedTotal = 0;
  let rewardsClaimedTotal = 0;
  let chaptersScrapedTotal = 0;
  let epubsBuilt = 0;
  let lastUrl: string | undefined = wxSiteUrl;

  await withStealthBrowserSession(
    {
      runtime,
      runId,
      logger,
      secrets: [process.env.USER_WX, process.env.PASSWORD_WX],
      applyJitter: true,
      loadCookies: true,
      runSannysoftOnStart: false,
    },
    async (session) => {
      const { diagnostics, humanizer } = session;

      logger.event({
        step: "RUN_START",
        status: "START",
        url: wxSiteUrl,
        message: "Starting automate-wx run",
        data: buildRuntimeLogData(runtime, session.resolvedAngle, diagnostics, {
          version,
          dry_run: runtime.wxDryRun,
          unlock_count: config.unlock.length,
          novel_count: activeNovels.length,
          requires_wx_auth: needsWxAuth,
          recycle_every_books: runtime.recycleEveryBooks,
          browser_memory_recycle_ratio: runtime.browserMemoryRecycleRatio,
          ...(runtime.browserMemoryRecycleMb !== undefined
            ? { browser_memory_recycle_mb: runtime.browserMemoryRecycleMb }
            : {}),
          ebook_enabled: runtime.ebookEnabled,
          ebook_engine: runtime.ebookEngine,
          ebook_adapter: runtime.ebookAdapter,
          ebook_dir: runtime.ebookDir,
        }),
      });

      const completedDuringRun = new Set<string>();

      const challengeOpts = {
        diagnostics,
        humanIntervention: session.humanIntervention,
        saveCookiesFile: runtime.saveSessionCookies
          ? runtime.sessionCookiesFile
          : undefined,
        cookieOwnerUid: runtime.cookieOwnerUid,
        cookieOwnerGid: runtime.cookieOwnerGid,
      };

      if (needsWxAuth && wxSiteUrl) {
        await login(session.page, session.context, wxSiteUrl, {
          logger,
          humanizer,
          ...challengeOpts,
        });

        if (config.unlock.length > 0) {
          logger.info("CHECKIN_START", "Running daily check-in", { url: wxSiteUrl });
          await checkin(session.page, wxSiteUrl, {
            logger,
            humanizer,
            dryRun: runtime.wxDryRun,
            context: session.context,
            ...challengeOpts,
          });

          logger.info("CHECKOUT_START", "Running initial rewards checkout", {
            url: wxSiteUrl,
          });
          const initialCheckout = await checkout(session.page, wxSiteUrl, {
            logger,
            humanizer,
            dryRun: runtime.wxDryRun,
            context: session.context,
            ...challengeOpts,
          });
          rewardsClaimedTotal += initialCheckout.claimedCount;

          for (let i = 0; i < config.unlock.length; i += 1) {
            const book = config.unlock[i];
            try {
              logger.info(
                "BOOK_START",
                `Unlocking book ${i + 1}/${config.unlock.length}`,
                { url: book },
              );
              const result = await goBook(session.context, session.page, book, {
                logger,
                humanizer,
                dryRun: runtime.wxDryRun,
                ...challengeOpts,
              });
              unlockedTotal += result.unlockedCount;
              if (result.status === "fully_owned" || result.status === "free") {
                completedDuringRun.add(book);
              }
            } catch (error) {
              session.markError();
              const err = error instanceof Error ? error : new Error(String(error));
              const artifacts = await diagnostics.captureBundle(
                session.page,
                `book_err_${i + 1}`,
              );
              bookErrors.push({ url: book, message: err.message });
              logger.error("BOOK_ERROR", `Automation failed on book: ${err.message}`, {
                url: session.page.url(),
                error_type: err.name,
                artifacts,
              });
            }

            if (i < config.unlock.length - 1) {
              const hitBookInterval = (i + 1) % runtime.recycleEveryBooks === 0;
              const memDecision = hitBookInterval
                ? null
                : await evaluateMemoryPressure({
                    maxRatio: runtime.browserMemoryRecycleRatio,
                    maxBytes: memoryRecycleMaxBytes,
                  });
              if (hitBookInterval || memDecision?.shouldRecycle) {
                if (memDecision?.shouldRecycle) {
                  logger.info(
                    "BROWSER_RECYCLE_MEMORY",
                    `Recycling Chrome after book ${i + 1} due to memory pressure`,
                    { data: formatMemoryLogData(memDecision.snapshot) },
                  );
                }
                await session.recycle();
                await session.restoreSessionCookies();
              }
            }
          }

          logger.info("CHECKOUT_FINAL", "Running final rewards checkout", {
            url: wxSiteUrl,
          });
          const finalCheckout = await checkout(session.page, wxSiteUrl, {
            logger,
            humanizer,
            dryRun: runtime.wxDryRun,
            context: session.context,
            ...challengeOpts,
          }).catch((error) => {
            session.markError();
            const message = error instanceof Error ? error : new Error(String(error));
            bookErrors.push({ url: wxSiteUrl, message: `final checkout: ${message.message}` });
            logger.error("CHECKOUT_FINAL_ERROR", message.message, { url: session.page.url() });
            return null;
          });
          if (finalCheckout) {
            rewardsClaimedTotal += finalCheckout.claimedCount;
          }
        }
      }

      // Multi-site eBook scraping pipeline (driven by `novels`).
      // EPUB compilation runs after withStealthBrowserSession exits so Chrome RAM is 100% freed first.
      if (runtime.ebookEnabled) {
        const ebookTargets = new Map<string, NovelSourceConfig>();

        if (runtime.ebookAutoScrapeCompleted) {
          for (const url of completedDuringRun) {
            ebookTargets.set(url, { url, adapter: "wx" });
          }
        }
        for (const novel of activeNovels) {
          ebookTargets.set(novel.url, novel);
        }

        if (needsWxAuth && config.unlock.length > 0 && ebookTargets.size > 0) {
          logger.info(
            "BROWSER_RECYCLE_PHASE",
            "Recycling Chrome before starting eBook scraping phase",
          );
          await session.recycle();
          await session.restoreSessionCookies();
        }

        let prevNovelVisitedChapters = false;
        for (const target of ebookTargets.values()) {
          if (prevNovelVisitedChapters) {
            logger.info(
              "BROWSER_RECYCLE_NOVEL",
              `Recycling Chrome before scraping "${target.url}"`,
            );
            await session.recycle();
            await session.restoreSessionCookies();
            prevNovelVisitedChapters = false;
          }

          try {
            const scraped = await scrapeBookToMarkdown(
              session.page,
              session.context,
              {
                bookUrl: target.url,
                ebooksDir: runtime.ebookDir,
                adapter: target.adapter ?? runtime.ebookAdapter,
                wxSiteUrl: wxSiteUrl,
                slugOverride: target.slug,
                customSelectors: target.selectors,
                lang: target.lang ?? runtime.ebookLang,
                startChapter: target.startChapter,
                endChapter: target.endChapter,
                maxChapters: target.maxChapters ?? runtime.ebookMaxChaptersPerRun,
                recycleEveryChapters: runtime.ebookRecycleEveryChapters,
                memoryRecycleRatio: runtime.browserMemoryRecycleRatio,
                memoryRecycleMaxBytes,
                manifestFlushEvery: runtime.ebookManifestFlushEvery,
                chapterDelayMinMs:
                  target.chapterDelayMinMs ?? runtime.ebookChapterDelayMinMs,
                chapterDelayMaxMs:
                  target.chapterDelayMaxMs ?? runtime.ebookChapterDelayMaxMs,
                includeImages: target.includeImages ?? runtime.ebookIncludeImages,
                dryRun: runtime.wxDryRun,
                logger,
                humanizer,
                ...challengeOpts,
                onRecycleBrowser: async () => {
                  const recycled = await session.recycle();
                  await session.restoreSessionCookies();
                  return recycled;
                },
              },
            );
            chaptersScrapedTotal += scraped.scrapedCount;
            prevNovelVisitedChapters =
              scraped.scrapedCount + scraped.lockedCount + scraped.errorCount > 0;

            if (!runtime.wxDryRun) {
              booksToBuild.push({
                slug: scraped.slug,
                url: target.url,
                lang: target.lang ?? runtime.ebookLang,
              });
            }
          } catch (error) {
            session.markError();
            prevNovelVisitedChapters = true;
            const message = error instanceof Error ? error.message : String(error);
            ebookErrors.push({ url: target.url, message });
            logger.error("EBOOK_PIPELINE_ERROR", message, { url: target.url });
          }
        }
      }

      if (runtime.saveSessionCookies) {
        await saveCookiesToFile(
          session.context,
          runtime.sessionCookiesFile,
          logger,
          {
            mergeWithExisting: true,
            pruneExpired: true,
            ownerUid: runtime.cookieOwnerUid,
            ownerGid: runtime.cookieOwnerGid,
            ...(needsWxAuth
              ? {
                  storeMetadata: {
                    storeId: "wx",
                    verified: true,
                    status: "AUTHENTICATED",
                  },
                }
              : {}),
          },
        ).catch(() => undefined);
      }

      if (runtime.runSannysoftCheck) {
        const { runSannysoftCheck } = await import("@rdartus/patchright-kit");
        await runSannysoftCheck(session.page, logger, {
          diagnostics,
          captureOnWarn: true,
          alwaysCapture: runtime.logLevel !== "info",
        });
      }

      lastUrl = session.page.url();
    },
  );

  // Compile EPUBs after Chrome has completely exited to avoid peak RAM overlap
  for (const book of booksToBuild) {
    try {
      const built = await compileBookBySlug(runtime.ebookDir, book.slug, {
        engine: runtime.ebookEngine,
        force: runtime.ebookForceRebuild,
        lang: book.lang,
        logger,
      });
      if (!built.skipped) {
        epubsBuilt += 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ebookErrors.push({ url: book.url, message });
      logger.error("EBOOK_PIPELINE_ERROR", message, { url: book.url });
    }
  }

  const totalErrors = bookErrors.length + ebookErrors.length;
  const durationMs = Date.now() - runStartedAt;
  logger.event({
    step: "RUN_COMPLETE",
    status: totalErrors > 0 ? "WARN" : "SUCCESS",
    url: lastUrl,
    message:
      totalErrors > 0
        ? `automate-wx run completed with ${totalErrors} error(s)`
        : "automate-wx run completed successfully",
    data: {
      duration_ms: durationMs,
      unlocked_total: unlockedTotal,
      rewards_claimed_total: rewardsClaimedTotal,
      chapters_scraped_total: chaptersScrapedTotal,
      epubs_built: epubsBuilt,
      book_errors: bookErrors,
      ebook_errors: ebookErrors,
    },
  });

  if (runtime.runSummaryWebhookUrl) {
    await sendRunSummaryWebhook(
      runtime.runSummaryWebhookUrl,
      {
        version,
        dryRun: runtime.wxDryRun,
        durationMs,
        unlockedTotal,
        chaptersScrapedTotal,
        epubsBuilt,
        bookErrors,
        ebookErrors,
      },
      logger,
    );
  }

  if (totalErrors > 0) {
    throw new Error(
      `automate-wx completed with ${totalErrors} error(s): ${[...bookErrors, ...ebookErrors]
        .map((e) => `${e.url}: ${e.message}`)
        .join(" | ")}`,
    );
  }
}

if (isDirectExecution(import.meta.url)) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
