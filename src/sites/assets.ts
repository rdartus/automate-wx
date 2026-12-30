import path from "node:path";
import type { Page } from "patchright";
import { writeFileAtomic, type StructuredLogger } from "@rdartus/patchright-kit";
import { detectImageFormat } from "../wx/bookPage.js";

export const ASSETS_DIRNAME = "assets";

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
      const absolute = new URL(rawSrc, chapterPage.url()).href;
      if (map.has(absolute)) {
        continue;
      }
      const res = await chapterPage.context().request.get(absolute);
      if (!res.ok()) {
        logger?.warn("EBOOK_IMAGE_DOWNLOAD_WARN", `Failed to fetch image (${res.status()})`, {
          url: absolute,
        });
        continue;
      }
      const bytes = await res.body();
      const { ext } = detectImageFormat(bytes, res.headers()["content-type"]);
      const filename = `ch${chapterPad}-${String(i + 1).padStart(2, "0")}.${ext}`;
      await writeFileAtomic(path.join(assetsDir, filename), bytes);
      const relPath = `../${ASSETS_DIRNAME}/${filename}`;
      map.set(rawSrc, relPath);
      map.set(absolute, relPath);
    } catch (error) {
      logger?.warn("EBOOK_IMAGE_DOWNLOAD_WARN", "Error downloading chapter image", {
        url: rawSrc,
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  return map;
}
