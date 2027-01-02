import path from "node:path";
import { writeFileAtomic } from "@rdartus/patchright-kit";
import { escapeXml, markdownToXhtmlFragment, wrapXhtmlDocument } from "./markdownToXhtml.js";
import type { EpubBuildInput, EpubEngine, EpubValidationSummary } from "./types.js";
import { createEpubZip, validateEpubBuffer, type ZipInputEntry } from "./zip.js";

function extensionFromMediaType(mediaType: string): string {
  switch (mediaType.toLowerCase()) {
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/svg+xml":
      return "svg";
    case "image/jpeg":
    case "image/jpg":
    default:
      return "jpg";
  }
}

function formatUtcIsoNoMs(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function pad4(num: number): string {
  return String(num).padStart(4, "0");
}

/**
 * Pure Node.js EPUB 3.0 generator requiring zero external binaries.
 * Produces valid EPUB3 packages with `nav.xhtml`, `toc.ncx`, CSS, optional cover,
 * embedded local chapter assets, and bidirectional footnotes.
 */
export class NativeEpubEngine implements EpubEngine {
  readonly name = "native" as const;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async build(input: EpubBuildInput, outputPath: string): Promise<EpubValidationSummary> {
    const lang = input.metadata.lang?.trim() || "en";
    const bookTitle = input.metadata.title?.trim() || input.slug;
    const author = input.metadata.author?.trim() || "Unknown";
    const identifier =
      input.metadata.identifier?.trim() ||
      input.metadata.sourceUrl?.trim() ||
      `urn:automate-wx:${input.slug}`;
    const modified = formatUtcIsoNoMs();

    const entries: ZipInputEntry[] = [
      {
        name: "mimetype",
        data: Buffer.from("application/epub+zip", "ascii"),
        store: true,
      },
      {
        name: "META-INF/container.xml",
        data: Buffer.from(
          `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`,
          "utf8",
        ),
      },
      {
        name: "OEBPS/styles.css",
        data: Buffer.from(input.css, "utf8"),
      },
    ];

    const manifestItems: string[] = [
      `<item id="css" href="styles.css" media-type="text/css"/>`,
      `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
      `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
    ];
    const spineItems: string[] = [];
    const metadataExtra: string[] = [];

    // Cover image + cover XHTML page
    const hasCover = Boolean(input.coverBytes && input.coverBytes.byteLength > 0);
    if (hasCover && input.coverBytes) {
      const coverMediaType = input.coverMediaType || "image/jpeg";
      const coverExt = extensionFromMediaType(coverMediaType);
      const coverHref = `images/cover.${coverExt}`;
      entries.push({
        name: `OEBPS/${coverHref}`,
        data: Buffer.from(input.coverBytes),
      });
      manifestItems.push(
        `<item id="cover-image" href="${coverHref}" media-type="${escapeXml(coverMediaType)}" properties="cover-image"/>`,
      );
      metadataExtra.push(`<meta name="cover" content="cover-image"/>`);

      const coverXhtml = wrapXhtmlDocument({
        title: bookTitle,
        lang,
        cssHref: "styles.css",
        bodyClass: "cover-page",
        bodyHtml: `<div class="cover-page"><img class="cover-image" src="${coverHref}" alt="${escapeXml(bookTitle)}"/></div>`,
      });
      entries.push({
        name: "OEBPS/cover.xhtml",
        data: Buffer.from(coverXhtml, "utf8"),
      });
      manifestItems.push(
        `<item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/>`,
      );
      spineItems.push(`<itemref idref="cover-page" linear="yes"/>`);
    }

    // Embedded local chapter assets (images referenced inside Markdown)
    const assetMap = new Map<string, string>();
    for (let i = 0; i < input.assets.length; i += 1) {
      const asset = input.assets[i];
      const normalizedRel = asset.relativePath.replace(/\\/g, "/").replace(/^\.?\//, "");
      const baseName = path.posix.basename(normalizedRel);
      const epubHref = `images/asset-${pad4(i + 1)}-${baseName.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      entries.push({
        name: `OEBPS/${epubHref}`,
        data: Buffer.from(asset.bytes),
      });
      manifestItems.push(
        `<item id="asset-${pad4(i + 1)}" href="${escapeXml(epubHref)}" media-type="${escapeXml(asset.mediaType)}"/>`,
      );
      assetMap.set(normalizedRel, `../${epubHref}`);
      assetMap.set(baseName, `../${epubHref}`);
    }

    const rewriteAssetPath = (src: string): string => {
      const clean = src.replace(/\\/g, "/").replace(/^(?:\.\.?\/)+/, "");
      return (
        assetMap.get(clean) ??
        assetMap.get(path.posix.basename(clean)) ??
        src
      );
    };

    // Chapters
    interface TocEntry {
      id: string;
      href: string;
      title: string;
      volume?: string;
    }
    const tocEntries: TocEntry[] = [];

    for (let i = 0; i < input.chapters.length; i += 1) {
      const chapter = input.chapters[i];
      const num = pad4(i + 1);
      const itemId = `ch-${num}`;
      const href = `chapters/ch${num}.xhtml`;
      const fragment = markdownToXhtmlFragment(chapter.markdown, chapter.title, {
        rewriteAssetPath,
      });

      const xhtml = wrapXhtmlDocument({
        title: fragment.title,
        lang,
        cssHref: "../styles.css",
        bodyHtml: fragment.bodyHtml,
      });

      entries.push({
        name: `OEBPS/${href}`,
        data: Buffer.from(xhtml, "utf8"),
      });
      manifestItems.push(
        `<item id="${itemId}" href="${href}" media-type="application/xhtml+xml"/>`,
      );
      spineItems.push(`<itemref idref="${itemId}"/>`);
      tocEntries.push({
        id: itemId,
        href,
        title: fragment.title,
        ...(chapter.volume ? { volume: chapter.volume } : {}),
      });
    }

    // Group contiguous chapters by volume when volume metadata is present
    const hasVolumes = tocEntries.some((e) => Boolean(e.volume));
    interface TocGroup {
      volume?: string;
      items: TocEntry[];
    }
    const tocGroups: TocGroup[] = [];
    if (hasVolumes) {
      for (const entry of tocEntries) {
        const last = tocGroups[tocGroups.length - 1];
        if (last && last.volume === entry.volume) {
          last.items.push(entry);
        } else {
          tocGroups.push({
            ...(entry.volume ? { volume: entry.volume } : {}),
            items: [entry],
          });
        }
      }
    }

    // Navigation document (EPUB 3)
    const navListItems = hasVolumes
      ? tocGroups
          .map((group) => {
            if (!group.volume) {
              return group.items
                .map(
                  (entry) =>
                    `        <li><a href="${escapeXml(entry.href)}">${escapeXml(entry.title)}</a></li>`,
                )
                .join("\n");
            }
            const firstHref = group.items[0].href;
            const children = group.items
              .map(
                (entry) =>
                  `            <li><a href="${escapeXml(entry.href)}">${escapeXml(entry.title)}</a></li>`,
              )
              .join("\n");
            return `        <li>
          <a href="${escapeXml(firstHref)}">${escapeXml(group.volume)}</a>
          <ol>
${children}
          </ol>
        </li>`;
          })
          .join("\n")
      : tocEntries
          .map(
            (entry) =>
              `        <li><a href="${escapeXml(entry.href)}">${escapeXml(entry.title)}</a></li>`,
          )
          .join("\n");
    const navXhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(lang)}" lang="${escapeXml(lang)}">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(bookTitle)}</title>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Table of Contents</h1>
    <ol>
${navListItems}
    </ol>
  </nav>
</body>
</html>
`;
    entries.push({
      name: "OEBPS/nav.xhtml",
      data: Buffer.from(navXhtml, "utf8"),
    });

    // Legacy NCX (EPUB 2 compatibility for older readers)
    let playOrder = 1;
    let navPointCounter = 1;
    const ncxPoints = hasVolumes
      ? tocGroups
          .map((group) => {
            if (!group.volume) {
              return group.items
                .map((entry) => {
                  const id = navPointCounter++;
                  const order = playOrder++;
                  return `    <navPoint id="navPoint-${id}" playOrder="${order}">
      <navLabel><text>${escapeXml(entry.title)}</text></navLabel>
      <content src="${escapeXml(entry.href)}"/>
    </navPoint>`;
                })
                .join("\n");
            }
            const groupId = navPointCounter++;
            const groupOrder = playOrder++;
            const firstHref = group.items[0].href;
            const childXml = group.items
              .map((entry) => {
                const id = navPointCounter++;
                const order = playOrder++;
                return `      <navPoint id="navPoint-${id}" playOrder="${order}">
        <navLabel><text>${escapeXml(entry.title)}</text></navLabel>
        <content src="${escapeXml(entry.href)}"/>
      </navPoint>`;
              })
              .join("\n");
            return `    <navPoint id="navPoint-${groupId}" playOrder="${groupOrder}">
      <navLabel><text>${escapeXml(group.volume)}</text></navLabel>
      <content src="${escapeXml(firstHref)}"/>
${childXml}
    </navPoint>`;
          })
          .join("\n")
      : tocEntries
          .map(
            (entry, idx) => `    <navPoint id="navPoint-${idx + 1}" playOrder="${idx + 1}">
      <navLabel><text>${escapeXml(entry.title)}</text></navLabel>
      <content src="${escapeXml(entry.href)}"/>
    </navPoint>`,
          )
          .join("\n");
    const ncxDepth = hasVolumes ? 2 : 1;
    const tocNcx = `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(identifier)}"/>
    <meta name="dtb:depth" content="${ncxDepth}"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(bookTitle)}</text></docTitle>
  <navMap>
${ncxPoints}
  </navMap>
</ncx>
`;
    entries.push({
      name: "OEBPS/toc.ncx",
      data: Buffer.from(tocNcx, "utf8"),
    });

    // Optional metadata fields
    if (input.metadata.translator) {
      metadataExtra.push(
        `<dc:contributor id="translator">${escapeXml(input.metadata.translator)}</dc:contributor>`,
      );
    }
    if (input.metadata.description) {
      metadataExtra.push(
        `<dc:description>${escapeXml(input.metadata.description)}</dc:description>`,
      );
    }
    if (input.metadata.publisher) {
      metadataExtra.push(
        `<dc:publisher>${escapeXml(input.metadata.publisher)}</dc:publisher>`,
      );
    }
    if (input.metadata.date) {
      metadataExtra.push(
        `<dc:date>${escapeXml(input.metadata.date)}</dc:date>`,
      );
    }
    if (input.metadata.tags) {
      for (const tag of input.metadata.tags) {
        if (tag.trim()) {
          metadataExtra.push(`<dc:subject>${escapeXml(tag.trim())}</dc:subject>`);
        }
      }
    }

    const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="${escapeXml(lang)}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">${escapeXml(identifier)}</dc:identifier>
    <dc:title>${escapeXml(bookTitle)}</dc:title>
    <dc:creator>${escapeXml(author)}</dc:creator>
    <dc:language>${escapeXml(lang)}</dc:language>
    <meta property="dcterms:modified">${modified}</meta>
    ${metadataExtra.join("\n    ")}
  </metadata>
  <manifest>
    ${manifestItems.join("\n    ")}
  </manifest>
  <spine toc="ncx">
    ${spineItems.join("\n    ")}
  </spine>
</package>
`;
    entries.push({
      name: "OEBPS/content.opf",
      data: Buffer.from(opf, "utf8"),
    });

    const zipBuffer = createEpubZip(entries);
    const validation = validateEpubBuffer(zipBuffer, {
      expectedChapterCount: input.chapters.length,
    });
    if (!validation.valid) {
      throw new Error(
        `Native EPUB generation produced an invalid archive for "${input.slug}": ${validation.errors.join("; ")}`,
      );
    }

    await writeFileAtomic(outputPath, zipBuffer);
    return validation;
  }
}
