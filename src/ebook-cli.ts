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
  const adapterChoice: SiteAdapterChoice = adapterFlag
    ? parseSiteAdapterChoice(adapterFlag)
    : runtime.ebookAdapter;
  const engine: EpubEngineType = engineFlag
    ? parseEpubEngineType(engineFlag)
    : runtime.ebookEngine;
  const force = hasCliFlag(argv, "--force") || runtime.ebookForceRebuild;
  const includeImages =
    hasCliFlag(argv, "--include-images") || runtime.ebookIncludeImages;
  const dryRun = hasCliFlag(argv, "--dry-run") || runtime.wxDryRun;
  const maxChapters = maxChaptersFlag ?? runtime.ebookMaxChaptersPerRun;
  const delayMinMs =
    delayMinFlag !== undefined
      ? parseDurationMs(delayMinFlag, 0)
      : runtime.ebookChapterDelayMinMs;
  const delayMaxMs =
    delayMaxFlag !== undefined
      ? parseDurationMs(delayMaxFlag, delayMinMs ?? 0)
      : runtime.ebookChapterDelayMaxMs;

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
      adapter: adapterChoice,
      ...(slugFlag ? { slug: slugFlag } : {}),
      ...(startChapterFlag !== undefined ? { startChapter: startChapterFlag } : {}),
      ...(endChapterFlag !== undefined ? { endChapter: endChapterFlag } : {}),
      ...(maxChapters !== undefined ? { maxChapters } : {}),
      ...(delayMinMs !== undefined ? { chapterDelayMinMs: delayMinMs } : {}),
      ...(delayMaxMs !== undefined ? { chapterDelayMaxMs: delayMaxMs } : {}),
      includeImages,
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

  await withStealthBrowserSession(
    {
      runtime,
      secrets: [process.env.USER_WX, process.env.PASSWORD_WX],
      loadCookies: true,
    },
    async (session) => {
      session.logger.event({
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
            ebook_engine: engine,
            ebook_dir: ebooksDir,
          },
        ),
      });

      if (requiresWxAuth) {
        if (!wxSiteUrl) {
          throw new Error(
            "WX target requires a resolvable WX origin (set WX_SITE_URL or use a wx.example.com URL).",
          );
        }
        await login(session.page, session.context, wxSiteUrl, {
          logger: session.logger,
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

      const errors: Array<{ url: string; message: string }> = [];

      for (const target of targets) {
        try {
          const scraped = await scrapeBookToMarkdown(
            session.page,
            session.context,
            {
              bookUrl: target.url,
              ebooksDir,
              adapter: target.adapter ?? adapterChoice,
              wxSiteUrl: wxSiteUrl,
              slugOverride: target.slug,
              customSelectors: target.selectors,
              lang: target.lang ?? runtime.ebookLang,
              startChapter: target.startChapter ?? startChapterFlag,
              endChapter: target.endChapter ?? endChapterFlag,
              maxChapters: target.maxChapters ?? maxChapters,
              recycleEveryChapters: runtime.ebookRecycleEveryChapters,
              chapterDelayMinMs: target.chapterDelayMinMs ?? delayMinMs,
              chapterDelayMaxMs: target.chapterDelayMaxMs ?? delayMaxMs,
              includeImages: target.includeImages ?? includeImages,
              dryRun,
              logger: session.logger,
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

          if (command === "sync" && !dryRun) {
            const built = await compileBookBySlug(ebooksDir, scraped.slug, {
              engine,
              force,
              lang: target.lang ?? runtime.ebookLang,
              logger: session.logger,
            });
            process.stdout.write(
              `[${built.skipped ? "SKIP" : "BUILT"}] ${built.slug} -> ${built.epubPath} (${built.engine}, ${built.chapterCount} ch, ${built.sizeBytes} bytes)\n`,
            );
          }

          if (scraped.errorCount > 0) {
            errors.push({
              url: target.url,
              message: `${scraped.errorCount} chapter error(s)`,
            });
          }
        } catch (error) {
          session.markError();
          const message = error instanceof Error ? error.message : String(error);
          errors.push({ url: target.url, message });
          const safeLabel = target.slug || extractBookSlug(target.url);
          const artifacts = await session.diagnostics.captureBundle(
            session.page,
            `ebook_err_${safeLabel}`,
          );
          session.logger.error("EBOOK_CLI_ERROR", message, {
            url: target.url,
            artifacts,
          });
        }
      }

      if (runtime.saveSessionCookies) {
        await saveCookiesToFile(
          session.context,
          runtime.sessionCookiesFile,
          session.logger,
          {
            mergeWithExisting: true,
            pruneExpired: true,
            ownerUid: runtime.cookieOwnerUid,
            ownerGid: runtime.cookieOwnerGid,
          },
        ).catch(() => undefined);
      }

      if (errors.length > 0) {
        throw new Error(
          `ebook-cli ${command} finished with ${errors.length} error(s): ${errors.map((e) => `${e.url}: ${e.message}`).join(" | ")}`,
        );
      }
    },
  );
}

if (isDirectExecution(import.meta.url)) {
  runEbookCli().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
