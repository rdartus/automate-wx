import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeJsonAtomic, type StructuredLogger } from "@rdartus/patchright-kit";
import { detectImageFormat } from "../wx/bookPage.js";
import {
  DEFAULT_EPUB_CSS,
  parseSimpleMetadataYaml,
  renderPandocMetadataYaml,
} from "./metadata.js";
import type {
  BookManifest,
  BookMetadata,
  EmbeddedAsset,
  EpubBuildInput,
  EpubChapterInput,
} from "./types.js";

export const MANIFEST_FILENAME = "manifest.json";
export const CHAPTERS_DIRNAME = "chapters";
export const ASSETS_DIRNAME = "assets";

export function formatChapterFilename(index: number, chapterSlug?: string): string {
  const prefix = String(index).padStart(4, "0");
  if (!chapterSlug) {
    return `${prefix}.md`;
  }
  const safe = chapterSlug
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return safe ? `${prefix}-${safe}.md` : `${prefix}.md`;
}

export function getBookDir(ebooksDir: string, slug: string): string {
  return path.join(ebooksDir, "books", slug);
}

export function getEpubsDir(ebooksDir: string): string {
  return path.join(ebooksDir, "epubs");
}

export function computeContentSha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export const EPUB_INPUT_HASH_VERSION = 2;

export function computeEpubInputHash(input: {
  metadataYaml: string;
  css: string;
  coverBytes?: Uint8Array;
  chapters: readonly { filename: string; markdown: string }[];
  assets?: readonly { relativePath: string; bytes: Uint8Array }[];
}): string {
  const hash = createHash("sha256");
  hash.update(`builder-version:${EPUB_INPUT_HASH_VERSION}\n`);
  hash.update("metadata:\n");
  hash.update(input.metadataYaml);
  hash.update("\ncss:\n");
  hash.update(input.css);
  if (input.coverBytes) {
    hash.update("\ncover:\n");
    hash.update(input.coverBytes);
  }
  for (const ch of input.chapters) {
    hash.update(`\nchapter:${ch.filename}\n`);
    hash.update(ch.markdown);
  }
  if (input.assets) {
    for (const asset of input.assets) {
      hash.update(`\nasset:${asset.relativePath}\n`);
      hash.update(asset.bytes);
    }
  }
  return hash.digest("hex");
}

export async function readBookManifest(bookDir: string): Promise<BookManifest | null> {
  const manifestPath = path.join(bookDir, MANIFEST_FILENAME);
  try {
    const raw = await readFile(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as BookManifest;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
      return null;
    }
    return parsed;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function writeBookManifest(
  bookDir: string,
  manifest: BookManifest,
): Promise<string> {
  const manifestPath = path.join(bookDir, MANIFEST_FILENAME);
  manifest.updatedAt = new Date().toISOString();
  await writeJsonAtomic(manifestPath, manifest);
  return manifestPath;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await readFile(filePath);
    return true;
  } catch {
    return false;
  }
}

async function loadCoverCandidate(
  candidates: readonly string[],
): Promise<{ path: string; bytes: Buffer; mediaType: string } | undefined> {
  for (const candidate of candidates) {
    try {
      const bytes = await readFile(candidate);
      if (bytes.length === 0) {
        continue;
      }
      const { mediaType } = detectImageFormat(bytes);
      return { path: candidate, bytes, mediaType };
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

async function loadAssets(bookDir: string): Promise<EmbeddedAsset[]> {
  const assetsDir = path.join(bookDir, ASSETS_DIRNAME);
  let entries: string[];
  try {
    entries = (await readdir(assetsDir)).sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }),
    );
  } catch {
    return [];
  }

  const assets: EmbeddedAsset[] = [];
  for (const name of entries) {
    const abs = path.join(assetsDir, name);
    try {
      const bytes = await readFile(abs);
      if (bytes.length === 0) {
        continue;
      }
      const { mediaType } = detectImageFormat(bytes);
      assets.push({
        relativePath: path.posix.join(ASSETS_DIRNAME, name),
        absolutePath: abs,
        mediaType,
        bytes,
      });
    } catch {
      // Skip unreadable entries
    }
  }
  return assets;
}

function deriveChapterTitle(filename: string, markdown: string): string {
  const headingMatch = markdown.match(/^#\s+(.+)$/m);
  if (headingMatch?.[1]) {
    return headingMatch[1].replace(/\\(.)/g, "$1").trim();
  }
  return filename.replace(/\.md$/i, "").replace(/^\d+-?/, "").replace(/-/g, " ") || filename;
}

/**
 * Resolves all build inputs for a book directory, supporting BOTH:
 * - Modern layout (`manifest.json` + `chapters/*.md` + `cover.*` + `assets/*`)
 * - Legacy layout (`<bookDir>/0001.md` + optional `metadata.yaml` + `../covers/<slug>.(webp|jpg|png)`)
 */
export async function resolveBookBuildInputs(
  bookDir: string,
  options: { css?: string; lang?: string; logger?: StructuredLogger } = {},
): Promise<EpubBuildInput> {
  const slug = path.basename(path.resolve(bookDir));
  const css = options.css ?? DEFAULT_EPUB_CSS;
  const manifest = await readBookManifest(bookDir);

  if (manifest) {
    const okChapters = [...manifest.chapters]
      .filter((c) => c.status === "ok")
      .sort((a, b) => a.index - b.index);

    const chapters: EpubChapterInput[] = [];
    const chaptersDir = path.join(bookDir, CHAPTERS_DIRNAME);

    for (const entry of okChapters) {
      const absPath = path.join(chaptersDir, entry.filename);
      try {
        const markdown = await readFile(absPath, "utf8");
        if (!markdown.trim()) {
          continue;
        }
        chapters.push({
          index: entry.index,
          title: entry.title || deriveChapterTitle(entry.filename, markdown),
          ...(entry.volume ? { volume: entry.volume } : {}),
          filename: entry.filename,
          absolutePath: absPath,
          markdown,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          options.logger?.warn(
            "EBOOK_CHAPTER_MISSING",
            `Manifest references missing chapter file "${entry.filename}"`,
            { data: { slug, file: entry.filename } },
          );
          continue;
        }
        throw error;
      }
    }

    if (chapters.length === 0) {
      throw new Error(`Aucun chapitre Markdown valide trouvé dans ${chaptersDir}`);
    }

    const metadata: BookMetadata = {
      ...manifest.metadata,
      slug: manifest.metadata.slug || slug,
      lang: manifest.metadata.lang || options.lang || "en",
    };

    const metadataFilePath = path.join(bookDir, "metadata.yaml");
    const metadataYaml = (await fileExists(metadataFilePath))
      ? await readFile(metadataFilePath, "utf8")
      : renderPandocMetadataYaml(metadata);

    const coverCandidates = [
      ...(manifest.coverFile ? [path.join(bookDir, manifest.coverFile)] : []),
      path.join(bookDir, "cover.jpg"),
      path.join(bookDir, "cover.jpeg"),
      path.join(bookDir, "cover.png"),
      path.join(bookDir, "cover.webp"),
    ];
    const cover = await loadCoverCandidate(coverCandidates);
    const assets = await loadAssets(bookDir);

    const inputHash = computeEpubInputHash({
      metadataYaml,
      css,
      coverBytes: cover?.bytes,
      chapters,
      assets,
    });

    return {
      bookDir,
      slug,
      layout: "manifest",
      metadata,
      metadataYaml,
      ...(await fileExists(metadataFilePath) ? { metadataFilePath } : {}),
      css,
      ...(cover
        ? {
            coverFilePath: cover.path,
            coverMediaType: cover.mediaType,
            coverBytes: cover.bytes,
          }
        : {}),
      chapters,
      assets,
      inputHash,
    };
  }

  // Legacy flat directory fallback (`<bookDir>/0001.md`)
  const allEntries = await readdir(bookDir);
  const mdFiles = allEntries
    .filter((f) => f.toLowerCase().endsWith(".md"))
    .sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }),
    );

  if (mdFiles.length === 0) {
    throw new Error(`Aucun fichier .md trouvé dans ${bookDir}.`);
  }

  const chapters: EpubChapterInput[] = [];
  for (let i = 0; i < mdFiles.length; i += 1) {
    const filename = mdFiles[i];
    const absPath = path.join(bookDir, filename);
    const markdown = await readFile(absPath, "utf8");
    if (!markdown.trim()) {
      continue;
    }
    chapters.push({
      index: i + 1,
      title: deriveChapterTitle(filename, markdown),
      filename,
      absolutePath: absPath,
      markdown,
    });
  }

  if (chapters.length === 0) {
    throw new Error(`Aucun fichier .md non vide trouvé dans ${bookDir}.`);
  }

  const metadataFilePath = path.join(bookDir, "metadata.yaml");
  const hasMetadataFile = await fileExists(metadataFilePath);
  const metadataYamlRaw = hasMetadataFile
    ? await readFile(metadataFilePath, "utf8")
    : "";
  const metadata: BookMetadata = hasMetadataFile
    ? parseSimpleMetadataYaml(metadataYamlRaw, slug, options.lang || "en")
    : {
        slug,
        title: slug,
        author: "Unknown",
        lang: options.lang || "en",
      };
  const metadataYaml = hasMetadataFile
    ? metadataYamlRaw
    : renderPandocMetadataYaml(metadata);

  const cover = await loadCoverCandidate([
    path.join(bookDir, "cover.jpg"),
    path.join(bookDir, "cover.jpeg"),
    path.join(bookDir, "cover.png"),
    path.join(bookDir, "cover.webp"),
    path.join(bookDir, "..", "covers", `${slug}.jpg`),
    path.join(bookDir, "..", "covers", `${slug}.png`),
    path.join(bookDir, "..", "covers", `${slug}.webp`),
  ]);

  const inputHash = computeEpubInputHash({
    metadataYaml,
    css,
    coverBytes: cover?.bytes,
    chapters,
  });

  return {
    bookDir,
    slug,
    layout: "legacy",
    metadata,
    metadataYaml,
    ...(hasMetadataFile ? { metadataFilePath } : {}),
    css,
    ...(cover
      ? {
          coverFilePath: cover.path,
          coverMediaType: cover.mediaType,
          coverBytes: cover.bytes,
        }
      : {}),
    chapters,
    assets: [],
    inputHash,
  };
}
