import { access, stat } from "node:fs/promises";
import path from "node:path";
import type { StructuredLogger } from "@rdartus/patchright-kit";
import {
  getBookDir,
  getEpubsDir,
  readBookManifest,
  resolveBookBuildInputs,
  writeBookManifest,
} from "./manifest.js";
import { NativeEpubEngine } from "./nativeEngine.js";
import { PandocEpubEngine, type PandocExecRunner } from "./pandocEngine.js";
import type {
  BuildEpubOptions,
  BuildEpubResult,
  EpubEngine,
  EpubEngineType,
} from "./types.js";
import { validateEpubArchive } from "./zip.js";

export interface ResolveEngineOptions {
  pandocRunner?: PandocExecRunner;
  logger?: StructuredLogger;
}

/**
 * Resolves the active EPUB engine:
 * - `"native"` -> pure Node.js `NativeEpubEngine`
 * - `"pandoc"` -> `PandocEpubEngine` (throws if Pandoc is unavailable)
 * - `"auto"`   -> prefers `PandocEpubEngine` when available, otherwise falls back to `NativeEpubEngine`
 */
export async function resolveEpubEngine(
  preferred: EpubEngineType = "auto",
  options: ResolveEngineOptions = {},
): Promise<EpubEngine> {
  const pandoc = new PandocEpubEngine(options.pandocRunner);
  const native = new NativeEpubEngine();

  if (preferred === "native") {
    return native;
  }

  const pandocReady = await pandoc.isAvailable();
  if (preferred === "pandoc") {
    if (!pandocReady) {
      throw new Error(
        'EBOOK_ENGINE="pandoc" requested, but Pandoc is not installed or unavailable in PATH.',
      );
    }
    return pandoc;
  }

  if (pandocReady) {
    return pandoc;
  }

  options.logger?.warn(
    "EBOOK_ENGINE_FALLBACK",
    "Pandoc not found in PATH — falling back to built-in native EPUB3 engine",
  );
  return native;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Compiles a book directory (modern manifest layout or legacy flat layout) into
 * an EPUB3 file with incremental hash-based skipping and archive validation.
 */
export async function compileBookToEpub(
  bookDir: string,
  options: BuildEpubOptions & {
    logger?: StructuredLogger;
    pandocRunner?: PandocExecRunner;
  } = {},
): Promise<BuildEpubResult> {
  const input = await resolveBookBuildInputs(bookDir, {
    css: options.css,
    lang: options.lang,
    logger: options.logger,
  });

  const targetDir =
    options.epubsDir ??
    (input.layout === "manifest"
      ? path.join(path.dirname(path.dirname(path.resolve(bookDir))), "epubs")
      : bookDir);
  const epubPath = path.join(targetDir, `${input.slug}.epub`);

  const manifest = input.layout === "manifest" ? await readBookManifest(bookDir) : null;
  const preferredEngine = options.engine ?? "auto";
  const engine = await resolveEpubEngine(preferredEngine, {
    pandocRunner: options.pandocRunner,
    logger: options.logger,
  });

  if (
    !options.force &&
    manifest?.lastBuild &&
    manifest.lastBuild.inputHash === input.inputHash &&
    manifest.lastBuild.engine === engine.name &&
    (await fileExists(epubPath))
  ) {
    const existingValidation = await validateEpubArchive(epubPath, {
      expectedChapterCount: input.chapters.length,
    });
    if (existingValidation.valid) {
      const info = await stat(epubPath);
      options.logger?.info(
        "EBOOK_BUILD_SKIP",
        `EPUB for "${input.slug}" is up-to-date (hash unchanged, engine=${engine.name})`,
        { data: { slug: input.slug, epub_path: epubPath, engine: engine.name } },
      );
      return {
        slug: input.slug,
        epubPath,
        engine: engine.name,
        skipped: true,
        chapterCount: input.chapters.length,
        sizeBytes: info.size,
        inputHash: input.inputHash,
        validation: existingValidation,
      };
    }
    options.logger?.warn(
      "EBOOK_BUILD_INVALID_CACHED",
      `Existing EPUB for "${input.slug}" failed validation — rebuilding: ${existingValidation.errors.join("; ")}`,
      {
        data: {
          slug: input.slug,
          epub_path: epubPath,
          errors: existingValidation.errors,
        },
      },
    );
  }

  options.logger?.info(
    "EBOOK_BUILD_START",
    `Building EPUB for "${input.slug}" (${input.chapters.length} chapter(s), engine=${engine.name})`,
    { data: { slug: input.slug, layout: input.layout, engine: engine.name } },
  );

  const validation = await engine.build(input, epubPath);
  const info = await stat(epubPath);

  if (manifest) {
    manifest.lastBuild = {
      builtAt: new Date().toISOString(),
      engine: engine.name,
      inputHash: input.inputHash,
      epubPath,
      chapterCount: input.chapters.length,
      sizeBytes: info.size,
    };
    await writeBookManifest(bookDir, manifest);
  }

  options.logger?.event({
    step: "EBOOK_BUILD_COMPLETE",
    status: "SUCCESS",
    message: `Built "${epubPath}" (${info.size} bytes, ${input.chapters.length} chapter(s), engine=${engine.name})`,
    data: {
      slug: input.slug,
      engine: engine.name,
      size_bytes: info.size,
      chapter_count: input.chapters.length,
      entry_count: validation.entryCount,
    },
  });

  return {
    slug: input.slug,
    epubPath,
    engine: engine.name,
    skipped: false,
    chapterCount: input.chapters.length,
    sizeBytes: info.size,
    inputHash: input.inputHash,
    validation,
  };
}

/**
 * Compiles a book by slug from the canonical `<ebooksDir>/books/<slug>` directory.
 */
export async function compileBookBySlug(
  ebooksDir: string,
  slug: string,
  options: Omit<BuildEpubOptions, "epubsDir"> & {
    epubsDir?: string;
    logger?: StructuredLogger;
    pandocRunner?: PandocExecRunner;
  } = {},
): Promise<BuildEpubResult> {
  return compileBookToEpub(getBookDir(ebooksDir, slug), {
    ...options,
    epubsDir: options.epubsDir ?? getEpubsDir(ebooksDir),
  });
}
