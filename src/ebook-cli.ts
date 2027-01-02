import "dotenv/config";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  StructuredLogger,
  buildRuntimeLogData,
  createRunId,
  hasCliFlag,
  isDirectExecution,
  parseDurationMs,
  readCliFlag,
  saveCookiesToFile,
  withStealthBrowserSession,
} from "@rdartus/patchright-kit";
import { login } from "./auth.js";
import {
  loadConfig,
  loadWxRuntimeConfig,
  parseEpubEngineType,
  resolveWxSiteUrl,
  type NovelSourceConfig,
  type WxRuntimeConfig,
} from "./config.js";
import {
  compileBookBySlug,
  compileBookToEpub,
  getBookDir,
  getEpubsDir,
  scrapeBookToMarkdown,
  type EpubEngineType,
} from "./ebook/index.js";
import { parseSiteAdapterChoice, resolveSiteAdapter } from "./sites/registry.js";
import type { SiteAdapterChoice } from "./sites/types.js";
import { extractBookSlug } from "./wx/bookPage.js";

type EbookCommand = "scrape" | "build" | "sync";

function printHelp(): void {
  process.stdout.write(`Usage: ebook-cli [scrape|build|sync] [options]

Commands:
  scrape   Scrape readable chapters into Markdown + manifest.json (launches Chrome)
  build    Compile existing Markdown chapters into EPUB3 (offline, no Chrome)
  sync     Scrape then build EPUB3 (default)

Options:
  --book <url>          Target book URL (may be omitted to use config.novels)
  --slug <slug>         Override book slug (for offline build or custom directory name)
  --adapter <type>      Site adapter: auto | wx | themesia | generic (default: auto)
  --engine <type>       EPUB engine: auto | pandoc | native (default: EBOOK_ENGINE or auto)
  --output <dir>        Base eBooks directory (default: EBOOK_DIR or ./ebooks)
  --start-chapter <n>   First chapter index to scrape (1-based chronological)
  --end-chapter <n>     Last chapter index to scrape (1-based chronological)
  --max-chapters <n>    Limit chapters scraped in this run
  --delay-min <dur>     Minimum delay between chapters (e.g. 2500ms, 3s)
  --delay-max <dur>     Maximum delay between chapters (e.g. 5500ms, 6s)
  --force               Force EPUB rebuild even if input hash is unchanged
  --include-images      Download and embed chapter images locally
  --dry-run             Simulate without writing chapters or modifying files
  --help, -h            Show this help message
`);
}

function parseCommand(argv: readonly string[]): EbookCommand {
  const first = argv[0];
  if (first === "scrape" || first === "build" || first === "sync") {
    return first;
  }
  return "sync";
}

function parseOptionalPositiveFlag(
  raw: string | undefined,
  flagName: string,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${flagName} value: "${raw}"`);
  }
  return parsed;
}

async function discoverBookDirs(ebooksDir: string): Promise<string[]> {
  const booksRoot = path.join(ebooksDir, "books");
  try {
    const entries = await readdir(booksRoot, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => path.join(booksRoot, e.name))
      .sort();
  } catch {
    return [];
  }
}

export interface CliScrapeOverrides {
  adapter?: SiteAdapterChoice;
  startChapter?: number;
  endChapter?: number;
  maxChapters?: number;
  delayMinMs?: number;
  delayMaxMs?: number;
  includeImages?: boolean;
}

/**
 * Resolves effective scrape options with strict precedence:
 * CLI flags > `list.json` novel entry > `.env` runtime defaults > adapter defaults.
 */
export function resolveTargetScrapeOptions(
  target: NovelSourceConfig,
  cli: CliScrapeOverrides,
  runtime: Pick<
    WxRuntimeConfig,
    | "ebookAdapter"
    | "ebookMaxChaptersPerRun"
    | "ebookChapterDelayMinMs"
    | "ebookChapterDelayMaxMs"
    | "ebookIncludeImages"
  >,
): {
  adapter: SiteAdapterChoice;
  startChapter?: number;
  endChapter?: number;
  maxChapters?: number;
  chapterDelayMinMs?: number;
  chapterDelayMaxMs?: number;
  includeImages: boolean;
} {
  const startChapter = cli.startChapter ?? target.startChapter;
  const endChapter = cli.endChapter ?? target.endChapter;
  const maxChapters =
    cli.maxChapters ?? target.maxChapters ?? runtime.ebookMaxChaptersPerRun;
  const chapterDelayMinMs =
    cli.delayMinMs ?? target.chapterDelayMinMs ?? runtime.ebookChapterDelayMinMs;
  const chapterDelayMaxMs =
    cli.delayMaxMs ?? target.chapterDelayMaxMs ?? runtime.ebookChapterDelayMaxMs;

  return {
    adapter: cli.adapter ?? target.adapter ?? runtime.ebookAdapter,
    ...(startChapter !== undefined ? { startChapter } : {}),
    ...(endChapter !== undefined ? { endChapter } : {}),
    ...(maxChapters !== undefined ? { maxChapters } : {}),
    ...(chapterDelayMinMs !== undefined ? { chapterDelayMinMs } : {}),
    ...(chapterDelayMaxMs !== undefined ? { chapterDelayMaxMs } : {}),
    includeImages:
      cli.includeImages ?? target.includeImages ?? runtime.ebookIncludeImages,
  };
}

export async function runEbookCli(
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  if (hasCliFlag(argv, "--help", "-h")) {
    printHelp();
    return;
  }

  const runtime = loadWxRuntimeConfig();
  const command = parseCommand(argv);
  const bookFlag = readCliFlag(argv, "--book");
  const slugFlag = readCliFlag(argv, "--slug");
  const adapterFlag = readCliFlag(argv, "--adapter");
  const engineFlag = readCliFlag(argv, "--engine");
  const outputFlag = readCliFlag(argv, "--output");
  const startChapterFlag = parseOptionalPositiveFlag(
    readCliFlag(argv, "--start-chapter"),
    "--start-chapter",
  );
  const endChapterFlag = parseOptionalPositiveFlag(
    readCliFlag(argv, "--end-chapter"),
    "--end-chapter",
  );
  const maxChaptersFlag = parseOptionalPositiveFlag(
    readCliFlag(argv, "--max-chapters"),
    "--max-chapters",
  );
  const delayMinFlag = readCliFlag(argv, "--delay-min");
  const delayMaxFlag = readCliFlag(argv, "--delay-max");
  const includeImagesFlag = hasCliFlag(argv, "--include-images")
    ? true
    : undefined;

  if (
    startChapterFlag !== undefined &&
    endChapterFlag !== undefined &&
    endChapterFlag < startChapterFlag
  ) {
    throw new Error(
      `--end-chapter (${endChapterFlag}) must be >= --start-chapter (${startChapterFlag})`,
    );
  }

  const ebooksDir = outputFlag || runtime.ebookDir;
  const adapterCliOverride: SiteAdapterChoice | undefined = adapterFlag
    ? parseSiteAdapterChoice(adapterFlag)
    : undefined;
  const adapterChoice: SiteAdapterChoice =
    adapterCliOverride ?? runtime.ebookAdapter;
  const engine: EpubEngineType = engineFlag
    ? parseEpubEngineType(engineFlag)
    : runtime.ebookEngine;
  const force = hasCliFlag(argv, "--force") || runtime.ebookForceRebuild;
  const dryRun = hasCliFlag(argv, "--dry-run") || runtime.wxDryRun;
  const delayMinCliOverride =
    delayMinFlag !== undefined ? parseDurationMs(delayMinFlag, 0) : undefined;
  const delayMaxCliOverride =
    delayMaxFlag !== undefined
      ? parseDurationMs(delayMaxFlag, delayMinCliOverride ?? 0)
      : undefined;

  const cliOverrides: CliScrapeOverrides = {
    ...(adapterCliOverride !== undefined ? { adapter: adapterCliOverride } : {}),
    ...(startChapterFlag !== undefined ? { startChapter: startChapterFlag } : {}),
    ...(endChapterFlag !== undefined ? { endChapter: endChapterFlag } : {}),
    ...(maxChaptersFlag !== undefined ? { maxChapters: maxChaptersFlag } : {}),
    ...(delayMinCliOverride !== undefined
      ? { delayMinMs: delayMinCliOverride }
      : {}),
    ...(delayMaxCliOverride !== undefined
      ? { delayMaxMs: delayMaxCliOverride }
      : {}),
    ...(includeImagesFlag !== undefined
      ? { includeImages: includeImagesFlag }
      : {}),
  };

  // Offline build path: NEVER launches Chromium!
  if (command === "build") {
    const logger = new StructuredLogger({
      runId: createRunId(),
      artifactsDir: runtime.artifactsDir,
      logLevel: runtime.logLevel,
    });

    const epubsDir = getEpubsDir(ebooksDir);
    let targets: string[];
    if (slugFlag) {
      targets = [getBookDir(ebooksDir, slugFlag)];
    } else if (bookFlag) {
      targets = [getBookDir(ebooksDir, extractBookSlug(bookFlag))];
    } else {
      const config = await loadConfig().catch(() => null);
      const configuredSlugs = new Set<string>();
      for (const novel of config?.novels ?? []) {
        if (novel.enabled !== false) {
          configuredSlugs.add(novel.slug ?? extractBookSlug(novel.url));
        }
      }
      if (configuredSlugs.size > 0) {
        targets = Array.from(configuredSlugs).map((s) =>
          getBookDir(ebooksDir, s),
        );
      } else {
        targets = await discoverBookDirs(ebooksDir);
      }
    }

    if (targets.length === 0) {
      logger.warn("EBOOK_CLI_EMPTY", `No books found to build in ${ebooksDir}`);
      return;
    }

    const errors: Array<{ target: string; message: string }> = [];
    for (const dir of targets) {
      try {
        const res = await compileBookToEpub(dir, {
          epubsDir,
          engine,
          force,
          lang: runtime.ebookLang,
          logger,
        });
        process.stdout.write(
          `[${res.skipped ? "SKIP" : "BUILT"}] ${res.slug} -> ${res.epubPath} (${res.engine}, ${res.chapterCount} ch, ${res.sizeBytes} bytes)\n`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ target: dir, message });
        logger.error("EBOOK_CLI_BUILD_ERROR", message, { data: { dir } });
      }
    }

    if (errors.length > 0) {
      throw new Error(
        `EPUB build failed for ${errors.length} book(s): ${errors.map((e) => `${path.basename(e.target)}: ${e.message}`).join(" | ")}`,
      );
    }
    return;
  }

  // Online commands (scrape / sync): allow running without list.json when --book is passed!
  const config = await loadConfig().catch((error) => {
    if (bookFlag) {
      return null;
    }
    throw error;
  });

  const targets: NovelSourceConfig[] = [];
  if (bookFlag) {
    targets.push({
      url: bookFlag,
      ...(adapterCliOverride ? { adapter: adapterCliOverride } : {}),
      ...(slugFlag ? { slug: slugFlag } : {}),
      ...(startChapterFlag !== undefined ? { startChapter: startChapterFlag } : {}),
      ...(endChapterFlag !== undefined ? { endChapter: endChapterFlag } : {}),
      ...(maxChaptersFlag !== undefined ? { maxChapters: maxChaptersFlag } : {}),
      ...(delayMinCliOverride !== undefined
        ? { chapterDelayMinMs: delayMinCliOverride }
        : {}),
      ...(delayMaxCliOverride !== undefined
        ? { chapterDelayMaxMs: delayMaxCliOverride }
        : {}),
      ...(includeImagesFlag !== undefined
        ? { includeImages: includeImagesFlag }
        : {}),
    });
  } else if (config) {
    for (const novel of config.novels) {
      if (novel.enabled !== false) {
        targets.push(novel);
      }
    }
  }

  if (targets.length === 0) {
    throw new Error(
      'No book target specified. Pass --book <url> or populate "novels" in list.json.',
    );
  }

  const wxSiteUrl = resolveWxSiteUrl(
    config ?? { unlock: [], novels: targets },
  );

  const requiresWxAuth = targets.some((t) => {
    const resolved = resolveSiteAdapter(t.url, {
      adapter: t.adapter ?? adapterChoice,
      wxSiteUrl: wxSiteUrl,
    });
    return resolved.capabilities.requiresAuth;
  });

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
  const errors: Array<{ url: string; message: string }> = [];
  const booksToBuild: Array<{ slug: string; url: string; lang: string }> = [];

  await withStealthBrowserSession(
    {
      runtime,
      runId,
      logger,
      secrets: [process.env.USER_WX, process.env.PASSWORD_WX],
      loadCookies: true,
    },
    async (session) => {
      logger.event({
        step: "RUN_START",
        status: "START",
        message: `Starting ebook-cli ${command}`,
        data: buildRuntimeLogData(
          runtime,
          session.resolvedAngle,
          session.diagnostics,
          {
            command,
            target_count: targets.length,
            requires_wx_auth: requiresWxAuth,
            browser_memory_recycle_ratio: runtime.browserMemoryRecycleRatio,
            ...(runtime.browserMemoryRecycleMb !== undefined
              ? { browser_memory_recycle_mb: runtime.browserMemoryRecycleMb }
              : {}),
            ebook_engine: engine,
            ebook_dir: ebooksDir,
          },
        ),
      });

      if (requiresWxAuth) {
        if (!wxSiteUrl) {
          throw new Error(
            "WX target requires a resolvable WX origin (set WX_SITE_URL or configure unlock/adapter: \"wx\").",
          );
        }
        await login(session.page, session.context, wxSiteUrl, {
          logger,
          humanizer: session.humanizer,
          diagnostics: session.diagnostics,
          humanIntervention: session.humanIntervention,
          saveCookiesFile: runtime.saveSessionCookies
            ? runtime.sessionCookiesFile
            : undefined,
          cookieOwnerUid: runtime.cookieOwnerUid,
          cookieOwnerGid: runtime.cookieOwnerGid,
        });
      }

      let prevNovelVisitedChapters = false;
      for (const target of targets) {
        if (prevNovelVisitedChapters) {
          logger.info(
            "BROWSER_RECYCLE_NOVEL",
            `Recycling Chrome before scraping "${target.url}"`,
          );
          await session.recycle();
          await session.restoreSessionCookies();
          prevNovelVisitedChapters = false;
        }

        const effective = resolveTargetScrapeOptions(
          target,
          cliOverrides,
          runtime,
        );
        try {
          const scraped = await scrapeBookToMarkdown(
            session.page,
            session.context,
            {
              bookUrl: target.url,
              ebooksDir,
              adapter: effective.adapter,
              wxSiteUrl: wxSiteUrl,
              slugOverride: target.slug,
              customSelectors: target.selectors,
              lang: target.lang ?? runtime.ebookLang,
              startChapter: effective.startChapter,
              endChapter: effective.endChapter,
              maxChapters: effective.maxChapters,
              recycleEveryChapters: runtime.ebookRecycleEveryChapters,
              memoryRecycleRatio: runtime.browserMemoryRecycleRatio,
              memoryRecycleMaxBytes,
              manifestFlushEvery: runtime.ebookManifestFlushEvery,
              chapterDelayMinMs: effective.chapterDelayMinMs,
              chapterDelayMaxMs: effective.chapterDelayMaxMs,
              includeImages: effective.includeImages,
              dryRun,
              logger,
              humanizer: session.humanizer,
              diagnostics: session.diagnostics,
              humanIntervention: session.humanIntervention,
              saveCookiesFile: runtime.saveSessionCookies
                ? runtime.sessionCookiesFile
                : undefined,
              cookieOwnerUid: runtime.cookieOwnerUid,
              cookieOwnerGid: runtime.cookieOwnerGid,
              onRecycleBrowser: async () => {
                const recycled = await session.recycle();
                await session.restoreSessionCookies();
                return recycled;
              },
            },
          );

          process.stdout.write(
            `[SCRAPED] ${scraped.slug} (${scraped.adapter}): +${scraped.scrapedCount}, skipped=${scraped.skippedCount}, locked=${scraped.lockedCount}, errors=${scraped.errorCount}\n`,
          );
          prevNovelVisitedChapters =
            scraped.scrapedCount + scraped.lockedCount + scraped.errorCount > 0;

          if (command === "sync" && !dryRun) {
            booksToBuild.push({
              slug: scraped.slug,
              url: target.url,
              lang: target.lang ?? runtime.ebookLang,
            });
          }

          if (scraped.errorCount > 0) {
            errors.push({
              url: target.url,
              message: `${scraped.errorCount} chapter error(s)`,
            });
          }
        } catch (error) {
          session.markError();
          prevNovelVisitedChapters = true;
          const message = error instanceof Error ? error.message : String(error);
          errors.push({ url: target.url, message });
          const safeLabel = target.slug || extractBookSlug(target.url);
          const artifacts = await session.diagnostics.captureBundle(
            session.page,
            `ebook_err_${safeLabel}`,
          );
          logger.error("EBOOK_CLI_ERROR", message, {
            url: target.url,
            artifacts,
          });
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
          },
        ).catch(() => undefined);
      }
    },
  );

  // Compile EPUBs after Chrome has completely exited to avoid peak RAM overlap
  for (const book of booksToBuild) {
    try {
      const built = await compileBookBySlug(ebooksDir, book.slug, {
        engine,
        force,
        lang: book.lang,
        logger,
      });
      process.stdout.write(
        `[${built.skipped ? "SKIP" : "BUILT"}] ${built.slug} -> ${built.epubPath} (${built.engine}, ${built.chapterCount} ch, ${built.sizeBytes} bytes)\n`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ url: book.url, message });
      logger.error("EBOOK_CLI_BUILD_ERROR", message, {
        url: book.url,
        data: { slug: book.slug },
      });
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `ebook-cli ${command} finished with ${errors.length} error(s): ${errors.map((e) => `${e.url}: ${e.message}`).join(" | ")}`,
    );
  }
}

if (isDirectExecution(import.meta.url)) {
  runEbookCli().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
