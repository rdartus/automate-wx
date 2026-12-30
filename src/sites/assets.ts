import path from "node:path";
import type { Page } from "patchright";
import { writeFileAtomic, type StructuredLogger } from "@rdartus/patchright-kit";
import { detectImageFormat } from "../wx/bookPage.js";

export const ASSETS_DIRNAME = "assets";
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const IMAGE_FETCH_TIMEOUT_MS = 15_000;

export interface FetchValidatedImageOptions {
  maxBytes?: number;
  timeoutMs?: number;
}

export interface FetchedImage {
  absoluteUrl: string;
  bytes: Buffer;
  contentType?: string;
}

/**
 * Fetches an image URL safely over HTTP(S) with an explicit timeout and size cap.
 */
export async function fetchValidatedImageBytes(
  page: Page,
  rawUrl: string,
  options: FetchValidatedImageOptions = {},
): Promise<FetchedImage> {
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const timeoutMs = options.timeoutMs ?? IMAGE_FETCH_TIMEOUT_MS;

  const parsed = new URL(rawUrl, page.url());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported image URL protocol "${parsed.protocol}" (${parsed.href})`,
    );
  }

  const absoluteUrl = parsed.href;
  const res = await page.context().request.get(absoluteUrl, {
    timeout: timeoutMs,
  });
  if (!res.ok()) {
    throw new Error(
      `Failed to fetch image (${res.status()}): ${absoluteUrl}`,
    );
  }

  const contentType = res.headers()["content-type"];
  const contentLengthRaw = res.headers()["content-length"];
  if (contentLengthRaw) {
    const declared = Number.parseInt(contentLengthRaw, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(
        `Image too large (content-length=${declared} > ${maxBytes}): ${absoluteUrl}`,
      );
    }
  }

  const bytes = await res.body();
  if (bytes.byteLength === 0) {
    throw new Error(`Downloaded empty image: ${absoluteUrl}`);
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `Image too large (${bytes.byteLength} bytes > ${maxBytes}): ${absoluteUrl}`,
    );
  }

  return {
    absoluteUrl,
    bytes,
    ...(contentType ? { contentType } : {}),
  };
}

/**
 * Downloads images referenced inside a chapter content Locator into `<bookDir>/assets/`
 * and returns a map of original/resolved URL -> relative Markdown path.
 */
export async function downloadChapterImages(
  chapterPage: Page,
  contentLocator: ReturnType<Page["locator"]>,
  bookDir: string,
  chapterPad: string,
  logger?: StructuredLogger,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const srcs = await contentLocator
    .evaluate((root) => {
      return Array.from(root.querySelectorAll("img"))
        .map((img) => img.getAttribute("src") || img.getAttribute("data-src") || "")
        .filter((s) => s.length > 0 && !/^data:/i.test(s));
    })
    .catch(() => [] as string[]);

  if (srcs.length === 0) {
    return map;
  }

  const assetsDir = path.join(bookDir, ASSETS_DIRNAME);
  for (let i = 0; i < srcs.length; i += 1) {
    const rawSrc = srcs[i];
    try {
      const resolved = new URL(rawSrc, chapterPage.url()).href;
      if (map.has(resolved)) {
        continue;
      }
      const fetched = await fetchValidatedImageBytes(chapterPage, rawSrc);
      const { ext } = detectImageFormat(fetched.bytes, fetched.contentType);
      const filename = `ch${chapterPad}-${String(i + 1).padStart(2, "0")}.${ext}`;
      await writeFileAtomic(path.join(assetsDir, filename), fetched.bytes);
      const relPath = `../${ASSETS_DIRNAME}/${filename}`;
      map.set(rawSrc, relPath);
      map.set(fetched.absoluteUrl, relPath);
    } catch (error) {
      logger?.warn("EBOOK_IMAGE_DOWNLOAD_WARN", "Error downloading chapter image", {
        url: rawSrc,
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  return map;
}
