import { GenericSiteAdapter } from "./generic.js";
import { ThemesiaSiteAdapter } from "./themesia.js";
import type { SiteAdapter, SiteAdapterChoice } from "./types.js";
import { WxSiteAdapter } from "./wx.js";

const WX_ADAPTER = new WxSiteAdapter();
const THEMESIA_ADAPTER = new ThemesiaSiteAdapter();
const GENERIC_ADAPTER = new GenericSiteAdapter();

const ADAPTERS: readonly SiteAdapter[] = [
  WX_ADAPTER,
  THEMESIA_ADAPTER,
  GENERIC_ADAPTER,
];

export function parseSiteAdapterChoice(
  value: string | undefined,
): SiteAdapterChoice {
  if (!value || value.trim() === "") {
    return "auto";
  }
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "auto" ||
    normalized === "wx" ||
    normalized === "themesia" ||
    normalized === "generic"
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid site adapter "${value}" (expected: auto, wx, themesia, generic)`,
  );
}

/**
 * Resolves the appropriate SiteAdapter for a novel URL.
 */
export function resolveSiteAdapter(
  url: string,
  options: { adapter?: SiteAdapterChoice | SiteAdapter; wxSiteUrl?: string } = {},
): SiteAdapter {
  const explicit = options.adapter;
  if (explicit && typeof explicit === "object") {
    return explicit;
  }

  if (explicit && explicit !== "auto") {
    const match = ADAPTERS.find((a) => a.id === explicit);
    if (match) {
      return match;
    }
  }

  if (options.wxSiteUrl) {
    try {
      if (new URL(url).origin === new URL(options.wxSiteUrl).origin) {
        return WX_ADAPTER;
      }
    } catch {
      // Ignore malformed URLs
    }
  }

  if (WX_ADAPTER.matchesUrl(url)) {
    return WX_ADAPTER;
  }
  if (THEMESIA_ADAPTER.matchesUrl(url)) {
    return THEMESIA_ADAPTER;
  }
  return GENERIC_ADAPTER;
}
