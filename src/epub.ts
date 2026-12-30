import path from "node:path";
import type { BrowserContext, Page } from "patchright";
import { writeFileAtomic, type Humanizer, type StructuredLogger } from "@rdartus/patchright-kit";
import type { Config } from "./config.js";
import {
  compileBookToEpub,
  extractChapterMarkdownFromPage,
  getBookDir,
  getEpubsDir,
  renderPandocMetadataYaml,
  scrapeBookToMarkdown,
  type BuildEpubOptions,
  type BuildEpubResult,
  type EpubEngineType,
} from "./ebook/index.js";
import {
  downloadBookCover,
  extractBookMetadataFromPage,
  extractBookSlug,
} from "./wx/bookPage.js";

export * from "./ebook/index.js";

/**
 * @deprecated Legacy wrapper — use `renderPandocMetadataYaml` + `extractBookMetadataFromPage` from `./ebook/` and `./wx/bookPage.js`.
 */
export async function generateMetadata(
  page: Page,
  outputDir: string,
  defaultLang = "en",
): Promise<void> {
  const metadata = await extractBookMetadataFromPage(page, page.url(), defaultLang);
  await writeFileAtomic(
    path.join(outputDir, "metadata.yaml"),
    renderPandocMetadataYaml(metadata),
  );
}

/**
 * @deprecated Legacy wrapper — use `downloadBookCover` from `./wx/bookPage.js`.
 */
export async function generateCover(
  page: Page,
  outputDir: string,
  logger?: StructuredLogger,
): Promise<string | undefined> {
  const slug = extractBookSlug(page.url());
  const bookDir = path.join(outputDir, "covers");
  const saved = await downloadBookCover(page, bookDir, undefined, {
    logger,
    filenameBase: slug,
  });
  if (!saved) {
    return undefined;
  }
  return path.join(bookDir, saved);
}

/**
 * @deprecated Legacy wrapper — use `WxSiteAdapter.extractChapterContent` from `./sites/wx.js`.
 */
export async function getTextChapter(
  context: BrowserContext,
  chapterUrl: string,
  options: { chapterId?: string; fallbackTitle?: string; logger?: StructuredLogger } = {},
): Promise<string> {
  const page = await context.newPage();
  try {
    const result = await extractChapterMarkdownFromPage(page, chapterUrl, {
      chapterId: options.chapterId ?? "ch0001",
      fallbackTitle: options.fallbackTitle ?? extractBookSlug(chapterUrl),
      logger: options.logger,
    });
    if (result.status === "locked") {
      throw new Error(`Chapter is locked: ${result.reason}`);
    }
    return result.markdown;
  } finally {
    await page.close().catch(() => undefined);
  }
}

/**
 * @deprecated Legacy wrapper — use `scrapeBookToMarkdown` from `./ebook/index.js` or `ebook-cli.ts`.
 */
export async function generateText(
  page: Page,
  context: BrowserContext,
  outputDir: string,
  options: { logger?: StructuredLogger; humanizer?: Humanizer; lang?: string } = {},
): Promise<void> {
  await scrapeBookToMarkdown(page, context, {
    bookUrl: page.url(),
    ebooksDir: outputDir,
    lang: options.lang,
    logger: options.logger,
    humanizer: options.humanizer,
  });
}

/**
 * @deprecated Legacy wrapper — use `compileBookToEpub` from `./ebook/index.js` or `ebook-cli.ts build`.
 */
export async function generateEpub(
  outputDir: string,
  epubsDir?: string,
  options: Omit<BuildEpubOptions, "epubsDir"> & { logger?: StructuredLogger } = {},
): Promise<BuildEpubResult> {
  return compileBookToEpub(outputDir, {
    ...options,
    ...(epubsDir ? { epubsDir } : {}),
  });
}

export interface GenerateEpubForNovelsResult {
  results: BuildEpubResult[];
  errors: Array<{ slug: string; url: string; message: string }>;
}

/**
 * Compiles EPUBs for every active entry listed in `config.novels`, supporting both
 * the canonical `<baseOutputDir>/books/<slug>` layout and legacy `<baseOutputDir>/<slug>`.
 */
export async function generateEpubForNovels(
  config: Config,
  baseOutputDir: string,
  options: {
    engine?: EpubEngineType;
    force?: boolean;
    lang?: string;
    logger?: StructuredLogger;
  } = {},
): Promise<GenerateEpubForNovelsResult> {
  const activeNovels = config.novels.filter((n) => n.enabled !== false);
  const results: BuildEpubResult[] = [];
  const errors: Array<{ slug: string; url: string; message: string }> = [];

  if (activeNovels.length === 0) {
    options.logger?.info("EBOOK_NOVELS_EMPTY", "No active books listed in 'novels'");
    return { results, errors };
  }

  const epubsDir = getEpubsDir(baseOutputDir);

  for (const novel of activeNovels) {
    let slug: string;
    try {
      slug = novel.slug ?? extractBookSlug(novel.url);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      errors.push({ slug: "unknown", url: novel.url, message: msg });
      options.logger?.error("EBOOK_SLUG_ERROR", msg, { url: novel.url });
      continue;
    }

    const modernDir = getBookDir(baseOutputDir, slug);
    const legacyDir = path.join(baseOutputDir, slug);

    try {
      let result: BuildEpubResult;
      try {
        result = await compileBookToEpub(modernDir, {
          epubsDir,
          engine: options.engine,
          force: options.force,
          lang: novel.lang ?? options.lang,
          logger: options.logger,
        });
      } catch (modernErr) {
        const code = (modernErr as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          throw modernErr;
        }
        result = await compileBookToEpub(legacyDir, {
          epubsDir,
          engine: options.engine,
          force: options.force,
          lang: novel.lang ?? options.lang,
          logger: options.logger,
        });
      }
      results.push(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ slug, url: novel.url, message });
      options.logger?.error("EBOOK_BUILD_ERROR", `Failed to build EPUB for "${slug}": ${message}`, {
        url: novel.url,
        data: { slug },
      });
    }
  }

  return { results, errors };
}
