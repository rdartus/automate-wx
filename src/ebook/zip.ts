import { readFile } from "node:fs/promises";
import zlib from "node:zlib";
import type { EpubValidationSummary } from "./types.js";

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

/**
 * Validates core structural requirements of an EPUB archive generated by any engine.
 */
export function validateEpubBuffer(buffer: Buffer): EpubValidationSummary {
  const errors: string[] = [];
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
      errors: [msg],
    };
  }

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

  const hasContainerXml = entries.some((e) => e.name === "META-INF/container.xml");
  if (!hasContainerXml) {
    errors.push("Missing 'META-INF/container.xml'");
  } else {
    const containerEntry = entries.find((e) => e.name === "META-INF/container.xml")!;
    const containerText = readZipEntryBuffer(buffer, containerEntry).toString("utf8");
    const fullPathMatch = /full-path\s*=\s*"([^"]+)"/.exec(containerText);
    if (fullPathMatch?.[1]) {
      const targetOpf = fullPathMatch[1];
      if (!entries.some((e) => e.name === targetOpf)) {
        errors.push(`container.xml rootfile "${targetOpf}" not found in archive`);
      }
    }
  }

  const hasOpf = entries.some((e) => e.name.toLowerCase().endsWith(".opf"));
  if (!hasOpf) {
    errors.push("Missing OPF package document (*.opf)");
  }

  const xhtmlCount = entries.filter((e) =>
    /\.x?html$/i.test(e.name),
  ).length;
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
        const text = readZipEntryBuffer(buffer, entry).toString("utf8");
        if (illegalXmlRe.test(text)) {
          errors.push(`Entry "${entry.name}" contains illegal XML 1.0 control character(s)`);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(`Failed to read entry "${entry.name}": ${msg}`);
      }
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
    errors,
  };
}

export async function validateEpubArchive(
  epubPath: string,
): Promise<EpubValidationSummary> {
  const buffer = await readFile(epubPath);
  return validateEpubBuffer(buffer);
}
