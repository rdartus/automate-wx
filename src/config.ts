import {
  loadCoreRuntimeConfig,
  loadJsonConfig,
  parseBooleanEnv,
  parseDurationMs,
  parsePositiveIntEnv,
  type CoreRuntimeConfig,
} from "@rdartus/patchright-kit";
import type { EpubEngineType } from "./ebook/types.js";
import { parseSiteAdapterChoice, resolveSiteAdapter } from "./sites/registry.js";
import type { CustomSiteSelectors, SiteAdapterChoice } from "./sites/types.js";

export interface NovelSourceConfig {
  url: string;
  adapter?: SiteAdapterChoice;
  slug?: string;
  lang?: string;
  enabled?: boolean;
  startChapter?: number;
  endChapter?: number;
  maxChapters?: number;
  chapterDelayMinMs?: number;
  chapterDelayMaxMs?: number;
  includeImages?: boolean;
  selectors?: CustomSiteSelectors;
}

export interface Config {
  /** WX book URLs for daily free-chapter unlocking (check-in / checkout / open free chapters) */
  unlock: string[];
  /** Multi-site webnovels to scrape and compile into EPUB3 */
  novels: NovelSourceConfig[];
}

export interface WxRuntimeConfig extends CoreRuntimeConfig {
  /**
   * Dry-run flag specific to automate-wx.
   * Defaults to false (unlike store-relay's fail-safe true) so existing daily
   * CronJobs continue opening free chapters unless DRY_RUN=true is set explicitly.
   */
  wxDryRun: boolean;
  recycleEveryBooks: number;
  saveSessionCookies: boolean;
  /** Enabled by default; having active entries in `novels` triggers the eBook pipeline */
  ebookEnabled: boolean;
  ebookDir: string;
  ebookEngine: EpubEngineType;
  ebookAdapter: SiteAdapterChoice;
  ebookAutoScrapeCompleted: boolean;
  ebookForceRebuild: boolean;
  ebookMaxChaptersPerRun?: number;
  ebookRecycleEveryChapters?: number;
  /** Only populated when EBOOK_CHAPTER_DELAY_MIN was explicitly set in env */
  ebookChapterDelayMinMs?: number;
  /** Only populated when EBOOK_CHAPTER_DELAY_MAX was explicitly set in env */
  ebookChapterDelayMaxMs?: number;
  ebookIncludeImages: boolean;
  ebookLang: string;
}

const DEPRECATED_LIST_KEYS = ["site", "books", "done", "ebooks"] as const;

function assertHttpUrl(value: unknown, fieldLabel: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `list.json invalide : ${fieldLabel} doit être une URL non vide`,
    );
  }
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `list.json invalide : ${fieldLabel} n'est pas une URL valide ("${trimmed}")`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `list.json invalide : ${fieldLabel} doit utiliser http:// ou https:// ("${trimmed}")`,
    );
  }
  return parsed.href;
}

function assertOptionalPositiveInt(value: unknown, fieldLabel: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `list.json invalide : ${fieldLabel} doit être un entier >= 1`,
    );
  }
  return value;
}

function assertOptionalStringArray(value: unknown, fieldLabel: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v.trim() !== "")) {
    throw new Error(
      `list.json invalide : ${fieldLabel} doit être un tableau de chaînes non vides`,
    );
  }
  return value.map((v) => v.trim());
}

function validateCustomSelectors(raw: unknown, fieldLabel: string): CustomSiteSelectors {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`list.json invalide : ${fieldLabel} doit être un objet`);
  }
  const obj = raw as Record<string, unknown>;
  const content = assertOptionalStringArray(obj.content, `${fieldLabel}.content`);
  const title = assertOptionalStringArray(obj.title, `${fieldLabel}.title`);
  const chapterLinks = assertOptionalStringArray(obj.chapterLinks, `${fieldLabel}.chapterLinks`);
  const cover = assertOptionalStringArray(obj.cover, `${fieldLabel}.cover`);
  const author = assertOptionalStringArray(obj.author, `${fieldLabel}.author`);
  const description = assertOptionalStringArray(obj.description, `${fieldLabel}.description`);
  const exclude = assertOptionalStringArray(obj.exclude, `${fieldLabel}.exclude`);
  const reverseChapters =
    typeof obj.reverseChapters === "boolean" ? obj.reverseChapters : undefined;

  return {
    ...(content ? { content } : {}),
    ...(title ? { title } : {}),
    ...(chapterLinks ? { chapterLinks } : {}),
    ...(cover ? { cover } : {}),
    ...(author ? { author } : {}),
    ...(description ? { description } : {}),
    ...(exclude ? { exclude } : {}),
    ...(reverseChapters !== undefined ? { reverseChapters } : {}),
  };
}

function validateNovelSource(raw: unknown, idx: number): NovelSourceConfig {
  const label = `"novels[${idx}]"`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`list.json invalide : ${label} doit être un objet`);
  }
  const obj = raw as Record<string, unknown>;
  const url = assertHttpUrl(obj.url, `${label}.url`);
  const adapter =
    typeof obj.adapter === "string" ? parseSiteAdapterChoice(obj.adapter) : undefined;
  const startChapter = assertOptionalPositiveInt(obj.startChapter, `${label}.startChapter`);
  const endChapter = assertOptionalPositiveInt(obj.endChapter, `${label}.endChapter`);
  if (
    startChapter !== undefined &&
    endChapter !== undefined &&
    endChapter < startChapter
  ) {
    throw new Error(
      `list.json invalide : ${label}.endChapter (${endChapter}) doit être >= startChapter (${startChapter})`,
    );
  }
  const maxChapters = assertOptionalPositiveInt(obj.maxChapters, `${label}.maxChapters`);
  const chapterDelayMinMs =
    typeof obj.chapterDelayMinMs === "number" && obj.chapterDelayMinMs >= 0
      ? obj.chapterDelayMinMs
      : undefined;
  const chapterDelayMaxMs =
    typeof obj.chapterDelayMaxMs === "number" && obj.chapterDelayMaxMs >= 0
      ? obj.chapterDelayMaxMs
      : undefined;
  const selectors =
    obj.selectors !== undefined
      ? validateCustomSelectors(obj.selectors, `${label}.selectors`)
      : undefined;

  return {
    url,
    ...(adapter ? { adapter } : {}),
    ...(typeof obj.slug === "string" && obj.slug.trim() ? { slug: obj.slug.trim() } : {}),
    ...(typeof obj.lang === "string" && obj.lang.trim() ? { lang: obj.lang.trim() } : {}),
    ...(typeof obj.enabled === "boolean" ? { enabled: obj.enabled } : {}),
    ...(startChapter !== undefined ? { startChapter } : {}),
    ...(endChapter !== undefined ? { endChapter } : {}),
    ...(maxChapters !== undefined ? { maxChapters } : {}),
    ...(chapterDelayMinMs !== undefined ? { chapterDelayMinMs } : {}),
    ...(chapterDelayMaxMs !== undefined ? { chapterDelayMaxMs } : {}),
    ...(typeof obj.includeImages === "boolean" ? { includeImages: obj.includeImages } : {}),
    ...(selectors ? { selectors } : {}),
  };
}

export function parseEpubEngineType(value: string | undefined): EpubEngineType {
  if (!value || value.trim() === "") {
    return "auto";
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto" || normalized === "pandoc" || normalized === "native") {
    return normalized;
  }
  throw new Error(
    `Invalid EBOOK_ENGINE "${value}" (expected: auto, pandoc, native)`,
  );
}

function validateWxConfig(raw: unknown): Config {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("list.json invalide : un objet JSON est attendu");
  }

  const parsed = raw as Record<string, unknown>;
  const deprecatedFound = DEPRECATED_LIST_KEYS.filter((key) => key in parsed);
  if (deprecatedFound.length > 0) {
    throw new Error(
      `list.json invalide : clé(s) obsolète(s) détectée(s) (${deprecatedFound.join(", ")}). Utilisez uniquement "unlock" (URLs WX) et "novels" (eBooks multi-sites).`,
    );
  }

  const rawUnlock = parsed.unlock ?? [];
  if (!Array.isArray(rawUnlock)) {
    throw new Error('list.json invalide : "unlock" doit être un tableau');
  }
  const unlock = rawUnlock.map((item, idx) =>
    assertHttpUrl(item, `"unlock[${idx}]"`),
  );

  const rawNovels = parsed.novels ?? [];
  if (!Array.isArray(rawNovels)) {
    throw new Error('list.json invalide : "novels" doit être un tableau');
  }
  const novels = rawNovels.map((item, idx) => validateNovelSource(item, idx));

  return { unlock, novels };
}

/**
 * Infers the root WX site URL (for login / check-in / checkout):
 * 1. Explicit `WX_SITE_URL` or `SITE_URL` env variable
 * 2. Origin of the first URL in `config.unlock`
 * 3. Origin of the first active WX entry in `config.novels`
 * 4. `undefined` when no WX activity is configured
 */
export function resolveWxSiteUrl(
  config: Pick<Config, "unlock" | "novels">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const envUrl = env.WX_SITE_URL?.trim() || env.SITE_URL?.trim();
  if (envUrl) {
    return assertHttpUrl(envUrl, "WX_SITE_URL/SITE_URL");
  }

  if (config.unlock.length > 0) {
    return `${new URL(config.unlock[0]).origin}/`;
  }

  for (const novel of config.novels) {
    if (novel.enabled === false) {
      continue;
    }
    const adapter = resolveSiteAdapter(novel.url, { adapter: novel.adapter });
    if (adapter.id === "wx") {
      return `${new URL(novel.url).origin}/`;
    }
  }

  return undefined;
}

export function resolveConfigCandidatePaths(
  explicit?: string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const envPath =
    env.WX_CONFIG_FILE?.trim() || env.LIST_CONFIG_FILE?.trim() || undefined;
  return [
    ...(envPath ? [envPath] : []),
    "/config/list.json",
    "./list.json",
  ];
}

export async function loadConfig(
  candidatePaths?: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Config> {
  const candidates = resolveConfigCandidatePaths(candidatePaths, env);
  const loaded = await loadJsonConfig(candidates, validateWxConfig);
  if (!loaded) {
    throw new Error(
      `list.json not found (searched: ${candidates.join(", ")})`,
    );
  }
  return loaded.data;
}

export function loadWxRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): WxRuntimeConfig {
  const core = loadCoreRuntimeConfig(env);
  const maxChaptersRaw = env.EBOOK_MAX_CHAPTERS_PER_RUN?.trim();
  const ebookMaxChaptersPerRun = maxChaptersRaw
    ? parsePositiveIntEnv(maxChaptersRaw, 1, "EBOOK_MAX_CHAPTERS_PER_RUN")
    : undefined;

  const recycleChaptersRaw = env.EBOOK_RECYCLE_EVERY_CHAPTERS?.trim();
  const ebookRecycleEveryChapters = recycleChaptersRaw
    ? parsePositiveIntEnv(recycleChaptersRaw, 60, "EBOOK_RECYCLE_EVERY_CHAPTERS")
    : undefined;

  const delayMinRaw = env.EBOOK_CHAPTER_DELAY_MIN?.trim();
  const delayMaxRaw = env.EBOOK_CHAPTER_DELAY_MAX?.trim();
  const ebookChapterDelayMinMs = delayMinRaw
    ? parseDurationMs(delayMinRaw, 0)
    : undefined;
  const ebookChapterDelayMaxMs = delayMaxRaw
    ? parseDurationMs(delayMaxRaw, ebookChapterDelayMinMs ?? 0)
    : undefined;

  return {
    ...core,
    wxDryRun: parseBooleanEnv(env.DRY_RUN, false),
    recycleEveryBooks: parsePositiveIntEnv(
      env.RECYCLE_EVERY,
      10,
      "RECYCLE_EVERY",
    ),
    saveSessionCookies: parseBooleanEnv(env.SAVE_SESSION_COOKIES, true),
    ebookEnabled: parseBooleanEnv(env.EBOOK_ENABLED, true),
    ebookDir: env.EBOOK_DIR?.trim() || "./ebooks",
    ebookEngine: parseEpubEngineType(env.EBOOK_ENGINE),
    ebookAdapter: parseSiteAdapterChoice(env.EBOOK_ADAPTER),
    ebookAutoScrapeCompleted: parseBooleanEnv(
      env.EBOOK_AUTO_SCRAPE_COMPLETED,
      false,
    ),
    ebookForceRebuild: parseBooleanEnv(env.EBOOK_FORCE_REBUILD, false),
    ...(ebookMaxChaptersPerRun !== undefined
      ? { ebookMaxChaptersPerRun }
      : {}),
    ...(ebookRecycleEveryChapters !== undefined
      ? { ebookRecycleEveryChapters }
      : {}),
    ...(ebookChapterDelayMinMs !== undefined ? { ebookChapterDelayMinMs } : {}),
    ...(ebookChapterDelayMaxMs !== undefined ? { ebookChapterDelayMaxMs } : {}),
    ebookIncludeImages: parseBooleanEnv(env.EBOOK_INCLUDE_IMAGES, false),
    ebookLang: env.EBOOK_LANG?.trim() || "en",
  };
}
