import type { BrowserContext, Page } from "patchright";
import type {
  DiagnosticsCollector,
  HumanInterventionLoginConfig,
} from "@rdartus/patchright-kit";
import type { ContainerMemorySnapshot } from "../memory.js";
import type {
  CustomSiteSelectors,
  SiteAdapter,
  SiteAdapterChoice,
  SiteAdapterId,
} from "../sites/types.js";

export type EpubEngineType = "auto" | "pandoc" | "native";
export type ResolvedEpubEngineName = "pandoc" | "native";

export interface BookMetadata {
  slug: string;
  title: string;
  author: string;
  translator?: string;
  description?: string;
  tags?: string[];
  lang: string;
  sourceUrl?: string;
  publisher?: string;
  date?: string;
  identifier?: string;
  coverUrl?: string;
}

export type ChapterManifestStatus = "ok" | "locked" | "error";

export interface ChapterManifestEntry {
  index: number;
  slug: string;
  url: string;
  title: string;
  volume?: string;
  filename: string;
  status: ChapterManifestStatus;
  wordCount?: number;
  sha256?: string;
  scrapedAt?: string;
  error?: string;
}

export interface BookBuildRecord {
  builtAt: string;
  engine: ResolvedEpubEngineName;
  inputHash: string;
  epubPath: string;
  chapterCount: number;
  sizeBytes: number;
}

export interface BookManifest {
  version: 1;
  slug: string;
  sourceUrl: string;
  adapter?: SiteAdapterId;
  metadata: BookMetadata;
  coverFile?: string;
  isFreeForAll?: boolean;
  updatedAt: string;
  chapters: ChapterManifestEntry[];
  lastBuild?: BookBuildRecord;
}

export interface EmbeddedAsset {
  /** Relative path inside the book directory and XHTML (e.g. "assets/img-0001.jpg") */
  relativePath: string;
  /** Absolute path on disk */
  absolutePath: string;
  mediaType: string;
  bytes: Uint8Array;
}

export interface EpubChapterInput {
  index: number;
  title: string;
  volume?: string;
  filename: string;
  absolutePath: string;
  markdown: string;
}

export interface EpubBuildInput {
  bookDir: string;
  slug: string;
  layout: "manifest" | "legacy";
  metadata: BookMetadata;
  metadataYaml: string;
  metadataFilePath?: string;
  css: string;
  coverFilePath?: string;
  coverMediaType?: string;
  coverBytes?: Uint8Array;
  chapters: EpubChapterInput[];
  assets: EmbeddedAsset[];
  inputHash: string;
}

export interface ValidateEpubOptions {
  expectedChapterCount?: number;
}

export interface EpubValidationSummary {
  valid: boolean;
  entryCount: number;
  hasMimetypeFirst: boolean;
  mimetypeStoredUncompressed: boolean;
  hasContainerXml: boolean;
  hasOpf: boolean;
  xhtmlCount: number;
  chapterSpineCount?: number;
  tocLinkCount?: number;
  brokenLinks?: string[];
  errors: string[];
}

export interface BuildEpubOptions {
  /** Directory where `<slug>.epub` is written (defaults to `<bookDir>/../../epubs` or `<bookDir>`) */
  epubsDir?: string;
  engine?: EpubEngineType;
  force?: boolean;
  css?: string;
  lang?: string;
}

export interface BuildEpubResult {
  slug: string;
  epubPath: string;
  engine: ResolvedEpubEngineName;
  skipped: boolean;
  chapterCount: number;
  sizeBytes: number;
  inputHash: string;
  validation?: EpubValidationSummary;
}

export interface EpubEngine {
  readonly name: ResolvedEpubEngineName;
  isAvailable(): Promise<boolean>;
  build(input: EpubBuildInput, outputPath: string): Promise<EpubValidationSummary>;
}

export interface ScrapeBookOptions {
  bookUrl: string;
  ebooksDir: string;
  adapter?: SiteAdapter | SiteAdapterChoice;
  wxSiteUrl?: string;
  slugOverride?: string;
  customSelectors?: CustomSiteSelectors;
  lang?: string;
  startChapter?: number;
  endChapter?: number;
  maxChapters?: number;
  recycleEveryChapters?: number;
  tabRecycleEveryChapters?: number;
  memoryRecycleRatio?: number;
  memoryRecycleMaxBytes?: number;
  readMemorySnapshot?: () => Promise<ContainerMemorySnapshot | null>;
  manifestFlushEvery?: number;
  chapterDelayMinMs?: number;
  chapterDelayMaxMs?: number;
  includeImages?: boolean;
  convertCoverWebpToJpeg?: boolean;
  dryRun?: boolean;
  minContentLength?: number;
  humanIntervention?: HumanInterventionLoginConfig;
  diagnostics?: DiagnosticsCollector;
  saveCookiesFile?: string;
  cookieOwnerUid?: number;
  cookieOwnerGid?: number;
  onRecycleBrowser?: () => Promise<{ context: BrowserContext; page: Page } | void>;
}

export interface ScrapeBookResult {
  slug: string;
  adapter: SiteAdapterId;
  bookDir: string;
  manifestPath: string;
  totalListed: number;
  totalReadable: number;
  scrapedCount: number;
  skippedCount: number;
  lockedCount: number;
  errorCount: number;
  coverFile?: string;
}
