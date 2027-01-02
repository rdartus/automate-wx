import { readFile } from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import type { EpubValidationSummary, ValidateEpubOptions } from "./types.js";

export interface ZipInputEntry {
  name: string;
  data: Buffer;
  store?: boolean;
}

export interface ZipEntrySummary {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  localHeaderOffset: number;
  extraLength: number;
  flags: number;
}

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds an EPUB 3 compliant ZIP archive:
 * - `mimetype` MUST be the first entry, stored uncompressed (`method=0`), `extraLen=0`, `flags=0`.
 * - Subsequent entries use raw DEFLATE with IEEE 802.3 CRC-32 and UTF-8 filename flag.
 */
export function createEpubZip(entries: readonly ZipInputEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawData = entry.data;
    const isMimetype = i === 0 && entry.name === "mimetype";
    const useStore = isMimetype || entry.store === true;
    const compressedData = useStore ? rawData : zlib.deflateRawSync(rawData, { level: 6 });
    const method = useStore ? 0 : 8;
    const flags = isMimetype ? 0 : 0x0800; // UTF-8 flag for non-mimetype entries
    const checksum = crc32(rawData);

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date (deterministic)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length = 0

    localChunks.push(localHeader, nameBuf, compressedData);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0x5421, 14); // mod date
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedData.length;
  }

  const centralSize = centralChunks.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

function findEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      return i;
    }
  }
  throw new Error("Invalid ZIP archive: End of Central Directory record not found");
}

/**
 * Parses the Central Directory of a ZIP archive and returns entry metadata.
 */
export function inspectZipEntries(buffer: Buffer): ZipEntrySummary[] {
  const eocdOffset = findEocdOffset(buffer);
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);

  const entries: ZipEntrySummary[] = [];
  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP archive: corrupt Central Directory entry at index ${i}`);
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      crc32: crc,
      localHeaderOffset,
      extraLength,
      flags,
    });

    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

/**
 * Extracts a single entry payload from a ZIP buffer (supports STORE and DEFLATE).
 */
export function readZipEntryBuffer(buffer: Buffer, entry: ZipEntrySummary): Buffer {
  const off = entry.localHeaderOffset;
  if (off + 30 > buffer.length || buffer.readUInt32LE(off) !== 0x04034b50) {
    throw new Error(`Invalid ZIP archive: corrupt local header for "${entry.name}"`);
  }
  const nameLen = buffer.readUInt16LE(off + 26);
  const extraLen = buffer.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  const slice = buffer.subarray(dataStart, dataEnd);

  if (entry.compressionMethod === 0) {
    return Buffer.from(slice);
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(slice);
  }
  throw new Error(
    `Unsupported ZIP compression method ${entry.compressionMethod} for "${entry.name}"`,
  );
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseXmlAttrs(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrSource)) !== null) {
    attrs[match[1].toLowerCase()] = decodeXmlEntities(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

function extractXmlIds(xml: string): Set<string> {
  const ids = new Set<string>();
  const idRe = /(?:^|[\s])(?:xml:)?id\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = idRe.exec(xml)) !== null) {
    const val = decodeXmlEntities(match[1] ?? match[2] ?? "");
    if (val) {
      ids.add(val);
    }
  }
  return ids;
}

interface OpfManifestItem {
  id: string;
  href: string;
  resolvedPath: string;
  mediaType: string;
  properties: string[];
}

function isFrontmatterEpubItem(
  entryPath: string,
  item?: Pick<OpfManifestItem, "id" | "properties">,
): boolean {
  if (item?.properties.includes("nav")) {
    return true;
  }
  if (
    item?.id &&
    /^(cover|title[_-]?page|nav|toc)(?:[_-]?xhtml)?$/i.test(item.id)
  ) {
    return true;
  }
  const base = path.posix.basename(entryPath);
  return /^(cover|title[_-]?page|nav|toc)\.x?html$/i.test(base);
}

/**
 * Validates core structural requirements of an EPUB archive generated by any engine,
 * including OPF manifest/spine integrity, chapter count, TOC links/anchors, and
 * intra-chapter fragment links.
 */
export function validateEpubBuffer(
  buffer: Buffer,
  options: ValidateEpubOptions = {},
): EpubValidationSummary {
  const errors: string[] = [];
  const brokenLinks: string[] = [];
  let entries: ZipEntrySummary[];
  try {
    entries = inspectZipEntries(buffer);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      valid: false,
      entryCount: 0,
      hasMimetypeFirst: false,
      mimetypeStoredUncompressed: false,
      hasContainerXml: false,
      hasOpf: false,
      xhtmlCount: 0,
      brokenLinks,
      errors: [msg],
    };
  }

  const entryMap = new Map<string, ZipEntrySummary>();
  for (const entry of entries) {
    entryMap.set(entry.name, entry);
  }

  const textCache = new Map<string, string>();
  const idCache = new Map<string, Set<string>>();
  const readEntryText = (entryName: string): string | undefined => {
    if (textCache.has(entryName)) {
      return textCache.get(entryName);
    }
    const entry = entryMap.get(entryName);
    if (!entry) {
      return undefined;
    }
    const text = readZipEntryBuffer(buffer, entry).toString("utf8");
    textCache.set(entryName, text);
    return text;
  };

  const getEntryIds = (entryName: string): Set<string> => {
    const cached = idCache.get(entryName);
    if (cached) {
      return cached;
    }
    const text = readEntryText(entryName);
    const ids = text ? extractXmlIds(text) : new Set<string>();
    idCache.set(entryName, ids);
    return ids;
  };

  const resolveRelativeEntryPath = (sourceEntry: string, rawPath: string): string => {
    const decoded = safeDecodeUriComponent(rawPath);
    const baseDir = path.posix.dirname(sourceEntry);
    const joined = baseDir === "." ? decoded : path.posix.join(baseDir, decoded);
    return path.posix.normalize(joined).replace(/^\.\//, "");
  };

  if (entries.length === 0) {
    errors.push("ZIP archive is empty");
  }

  const first = entries[0];
  const hasMimetypeFirst = Boolean(first && first.name === "mimetype");
  let mimetypeStoredUncompressed = false;

  if (!hasMimetypeFirst) {
    errors.push("First ZIP entry must be 'mimetype'");
  } else {
    mimetypeStoredUncompressed = first.compressionMethod === 0;
    if (!mimetypeStoredUncompressed) {
      errors.push("'mimetype' entry must be stored uncompressed (method 0)");
    }
    const content = readZipEntryBuffer(buffer, first).toString("ascii");
    if (content !== "application/epub+zip") {
      errors.push(`'mimetype' content mismatch: expected "application/epub+zip", got "${content}"`);
    }
  }

  let opfPath: string | undefined;
  const hasContainerXml = entryMap.has("META-INF/container.xml");
  if (!hasContainerXml) {
    errors.push("Missing 'META-INF/container.xml'");
  } else {
    const containerText = readZipEntryBuffer(
      buffer,
      entryMap.get("META-INF/container.xml")!,
    ).toString("utf8");
    const fullPathMatch = /full-path\s*=\s*"([^"]+)"/.exec(containerText);
    if (fullPathMatch?.[1]) {
      const targetOpf = decodeXmlEntities(fullPathMatch[1]);
      if (!entryMap.has(targetOpf)) {
        errors.push(`container.xml rootfile "${targetOpf}" not found in archive`);
      } else {
        opfPath = targetOpf;
      }
    }
  }

  if (!opfPath) {
    opfPath = entries.find((e) => e.name.toLowerCase().endsWith(".opf"))?.name;
  }
  const hasOpf = Boolean(opfPath);
  if (!hasOpf) {
    errors.push("Missing OPF package document (*.opf)");
  }

  const xhtmlCount = entries.filter((e) => /\.x?html$/i.test(e.name)).length;
  if (xhtmlCount === 0) {
    errors.push("Archive contains no XHTML/HTML content documents");
  }

  // Ensure XML/XHTML entries contain no illegal XML 1.0 control characters
  const illegalXmlRe = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
  for (const entry of entries) {
    if (
      entry.name === "META-INF/container.xml" ||
      /\.(opf|ncx|x?html|xml)$/i.test(entry.name)
    ) {
      try {
        const text = readEntryText(entry.name) ?? "";
        if (illegalXmlRe.test(text)) {
          errors.push(`Entry "${entry.name}" contains illegal XML 1.0 control character(s)`);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(`Failed to read entry "${entry.name}": ${msg}`);
      }
    }
  }

  const recordBrokenLink = (sourceEntry: string, href: string, reason: string): void => {
    const msg = `${sourceEntry} -> ${href} (${reason})`;
    brokenLinks.push(msg);
    errors.push(`Broken link in "${sourceEntry}": "${href}" (${reason})`);
  };

  const validateInternalHref = (
    sourceEntry: string,
    rawHref: string,
  ): { isExternal: boolean; targetEntry?: string; valid: boolean } => {
    const href = decodeXmlEntities(rawHref).trim();
    if (!href) {
      recordBrokenLink(sourceEntry, rawHref, "empty href");
      return { isExternal: false, valid: false };
    }
    if (/^(?:https?|mailto|data):/i.test(href)) {
      return { isExternal: true, valid: true };
    }

    const hashIdx = href.indexOf("#");
    const rawPath = hashIdx === -1 ? href : href.slice(0, hashIdx);
    const rawFragment = hashIdx === -1 ? "" : href.slice(hashIdx + 1);
    const decodedFragment = rawFragment ? safeDecodeUriComponent(rawFragment) : "";

    let targetEntry: string;
    if (!rawPath) {
      targetEntry = sourceEntry;
    } else {
      if (rawPath.endsWith("/")) {
        recordBrokenLink(sourceEntry, href, "missing target filename");
        return { isExternal: false, valid: false };
      }
      targetEntry = resolveRelativeEntryPath(sourceEntry, rawPath);
      if (!entryMap.has(targetEntry)) {
        recordBrokenLink(sourceEntry, href, `target "${targetEntry}" not found in archive`);
        return { isExternal: false, valid: false };
      }
    }

    if (decodedFragment) {
      try {
        const ids = getEntryIds(targetEntry);
        if (!ids.has(decodedFragment)) {
          recordBrokenLink(
            sourceEntry,
            href,
            `anchor "#${decodedFragment}" not found in "${targetEntry}"`,
          );
          return { isExternal: false, targetEntry, valid: false };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        recordBrokenLink(sourceEntry, href, `could not read "${targetEntry}": ${msg}`);
        return { isExternal: false, targetEntry, valid: false };
      }
    }

    return { isExternal: false, targetEntry, valid: true };
  };

  let chapterSpineCount: number | undefined;
  let tocLinkCount: number | undefined;
  const manifestById = new Map<string, OpfManifestItem>();
  const manifestByPath = new Map<string, OpfManifestItem>();
  const chapterSpineEntries: string[] = [];
  let navEntryPath: string | undefined;
  let ncxEntryPath: string | undefined;

  if (opfPath) {
    const opfText = readEntryText(opfPath) ?? "";
    const hasManifestTag = /<manifest[\s>]/i.test(opfText);
    const hasSpineTag = /<spine[\s>]/i.test(opfText);

    if (hasManifestTag || hasSpineTag || options.expectedChapterCount !== undefined) {
      if (!hasManifestTag) {
        errors.push(`OPF "${opfPath}" is missing <manifest>`);
      } else {
        const manifestMatch = /<manifest\b[^>]*>([\s\S]*?)<\/manifest>/i.exec(opfText);
        if (manifestMatch?.[1]) {
          const itemRe = /<item\b([^>]*?)\/?\s*>/gi;
          let itemMatch: RegExpExecArray | null;
          while ((itemMatch = itemRe.exec(manifestMatch[1])) !== null) {
            const attrs = parseXmlAttrs(itemMatch[1]);
            if (!attrs.id || !attrs.href) {
              continue;
            }
            const resolvedPath = resolveRelativeEntryPath(opfPath, attrs.href);
            const properties = (attrs.properties ?? "")
              .split(/\s+/)
              .map((p) => p.trim().toLowerCase())
              .filter(Boolean);
            const mediaType = (attrs["media-type"] ?? "").toLowerCase();
            const item: OpfManifestItem = {
              id: attrs.id,
              href: attrs.href,
              resolvedPath,
              mediaType,
              properties,
            };
            manifestById.set(item.id, item);
            manifestByPath.set(item.resolvedPath, item);
            if (!entryMap.has(resolvedPath)) {
              errors.push(
                `OPF manifest item "${item.id}" references missing file "${resolvedPath}"`,
              );
            }
            if (properties.includes("nav") && !navEntryPath) {
              navEntryPath = resolvedPath;
            }
            if (mediaType === "application/x-dtbncx+xml" && !ncxEntryPath) {
              ncxEntryPath = resolvedPath;
            }
          }
        }
      }

      if (!hasSpineTag) {
        errors.push(`OPF "${opfPath}" is missing <spine>`);
      } else {
        chapterSpineCount = 0;
        const spineMatch = /<spine\b[^>]*>([\s\S]*?)<\/spine>/i.exec(opfText);
        if (spineMatch?.[1]) {
          const itemrefRe = /<itemref\b([^>]*?)\/?\s*>/gi;
          let refMatch: RegExpExecArray | null;
          while ((refMatch = itemrefRe.exec(spineMatch[1])) !== null) {
            const attrs = parseXmlAttrs(refMatch[1]);
            const idref = attrs.idref;
            if (!idref) {
              continue;
            }
            const item = manifestById.get(idref);
            if (!item) {
              errors.push(`OPF spine itemref "${idref}" not declared in <manifest>`);
              continue;
            }
            if (!entryMap.has(item.resolvedPath)) {
              continue;
            }
            const isXhtml =
              item.mediaType === "application/xhtml+xml" ||
              item.mediaType === "text/html" ||
              /\.x?html$/i.test(item.resolvedPath);
            if (isXhtml && !isFrontmatterEpubItem(item.resolvedPath, item)) {
              chapterSpineCount += 1;
              chapterSpineEntries.push(item.resolvedPath);
            }
          }
        }

        if (
          options.expectedChapterCount !== undefined &&
          chapterSpineCount < options.expectedChapterCount
        ) {
          errors.push(
            `Expected at least ${options.expectedChapterCount} chapter XHTML document(s) in spine, found ${chapterSpineCount}`,
          );
        }
      }
    }
  }

  if (!navEntryPath) {
    navEntryPath = entries.find((e) => /(?:^|\/)nav\.xhtml$/i.test(e.name))?.name;
  }
  if (!ncxEntryPath) {
    ncxEntryPath = entries.find((e) => /\.ncx$/i.test(e.name))?.name;
  }

  // Validate HTML Table of Contents (nav.xhtml) links & anchors
  if (navEntryPath && entryMap.has(navEntryPath)) {
    const navText = readEntryText(navEntryPath) ?? "";
    const anchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
    let totalNavLinks = 0;
    const validTargetByRawHref = new Map<string, string>();
    let anchorMatch: RegExpExecArray | null;
    while ((anchorMatch = anchorRe.exec(navText)) !== null) {
      totalNavLinks += 1;
      const rawHref = anchorMatch[1] ?? anchorMatch[2] ?? "";
      const check = validateInternalHref(navEntryPath, rawHref);
      if (check.valid && !check.isExternal && check.targetEntry) {
        validTargetByRawHref.set(rawHref, check.targetEntry);
      }
    }
    tocLinkCount = totalNavLinks;

    if (options.expectedChapterCount !== undefined) {
      const tocNavMatch =
        /<nav\b[^>]*\bepub:type\s*=\s*(?:"toc"|'toc')[^>]*>([\s\S]*?)<\/nav>/i.exec(
          navText,
        );
      const tocScope = tocNavMatch?.[1] ?? navText;
      const tocTargets = new Set<string>();
      const tocAnchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
      let tocAnchorMatch: RegExpExecArray | null;
      while ((tocAnchorMatch = tocAnchorRe.exec(tocScope)) !== null) {
        const rawHref = tocAnchorMatch[1] ?? tocAnchorMatch[2] ?? "";
        const resolved = validTargetByRawHref.get(rawHref);
        if (!resolved) {
          continue;
        }
        if (!isFrontmatterEpubItem(resolved, manifestByPath.get(resolved))) {
          tocTargets.add(resolved);
        }
      }

      if (tocTargets.size < options.expectedChapterCount) {
        errors.push(
          `nav.xhtml TOC links to only ${tocTargets.size} chapter document(s), expected at least ${options.expectedChapterCount}`,
        );
      }
    }
  }

  // Validate legacy NCX (toc.ncx) links & anchors
  if (ncxEntryPath && entryMap.has(ncxEntryPath)) {
    const ncxText = readEntryText(ncxEntryPath) ?? "";
    const contentRe = /<content\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*\/?\s*>/gi;
    let contentMatch: RegExpExecArray | null;
    while ((contentMatch = contentRe.exec(ncxText)) !== null) {
      validateInternalHref(ncxEntryPath, contentMatch[1] ?? contentMatch[2] ?? "");
    }
  }

  // Validate same-document #fragment anchors inside chapter XHTML files (e.g., footnotes & backlinks)
  for (const chPath of chapterSpineEntries) {
    const chText = readEntryText(chPath) ?? "";
    const sameDocAnchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"(#[^"]*)"|'(#[^']*)')[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = sameDocAnchorRe.exec(chText)) !== null) {
      validateInternalHref(chPath, m[1] ?? m[2] ?? "");
    }
  }

  return {
    valid: errors.length === 0,
    entryCount: entries.length,
    hasMimetypeFirst,
    mimetypeStoredUncompressed,
    hasContainerXml,
    hasOpf,
    xhtmlCount,
    ...(chapterSpineCount !== undefined ? { chapterSpineCount } : {}),
    ...(tocLinkCount !== undefined ? { tocLinkCount } : {}),
    brokenLinks,
    errors,
  };
}

export async function validateEpubArchive(
  epubPath: string,
  options: ValidateEpubOptions = {},
): Promise<EpubValidationSummary> {
  const buffer = await readFile(epubPath);
  return validateEpubBuffer(buffer, options);
}
