import path from "node:path";
import type { Locator, Page } from "patchright";
import {
  findFirstVisible,
  waitForDomStable,
  writeFileAtomic,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import type { BookMetadata } from "../ebook/types.js";
import { fetchValidatedImageBytes } from "../sites/assets.js";
import { WX_BOOK_SELECTORS } from "./selectors.js";

/**
 * Timer values displayed when the daily free-chapter reset just occurred (safe to proceed).
 */
export const TIMER_READY = "23:00:00";
const READY_TIMERS = new Set([TIMER_READY, "24:00:00", "00:00:00"]);

export interface BookStatusSummary {
  isFreeForAll: boolean;
  freeCount: number;
  timer?: string;
  isTimerBlocking: boolean;
  accessReason?: "vip" | "champion";
  isDelisted?: boolean;
}

export interface ChapterListItem {
  index: number;
  href: string;
  url: string;
  slug: string;
  title: string;
  volume?: string;
  isOwned: boolean;
  isWait: boolean;
  isLocked: boolean;
  isReadable: boolean;
}

/**
 * Extracts and sanitizes a filesystem-safe slug from a book or chapter URL.
 * Guards against path traversal (`..`, `/`, `\`).
 */
export function extractBookSlug(bookUrl: string): string {
  const parsed = new URL(bookUrl);
  const segments = parsed.pathname.split("/").filter(Boolean);
  const raw = segments.pop();
  if (!raw) {
    throw new Error(`Impossible d'extraire le slug depuis l'URL : ${bookUrl}`);
  }
  const decoded = (() => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  })();
  const sanitized = decoded
    .toLowerCase()
    .replace(/\.\.+/g, "-")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!sanitized) {
    throw new Error(`Slug invalide après nettoyage pour l'URL : ${bookUrl}`);
  }
  return sanitized;
}

/**
 * Removes trailing single-token site branding suffixes (e.g. ` - ExampleSite`, ` | WX`)
 * while preserving multi-word subtitles (e.g. ` - Part 2`), and normalizes whitespace.
 */
export function cleanBookTitle(rawTitle: string, fallbackSlug: string): string {
  const cleaned = rawTitle
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(.+?)\s+[|\-–—]\s+[a-z0-9.-]+\s*$/i, "$1")
    .trim();
  return cleaned || fallbackSlug;
}

/**
 * Pure parser for the status badge texts displayed on a WX novel page.
 */
export function parseBookStatusTexts(
  texts: readonly string[],
): BookStatusSummary {
  let isFreeForAll = false;
  let accessReason: "vip" | "champion" | undefined;
  let directFreeCount: number | undefined;
  let quotaFreeCount: number | undefined;
  let timer: string | undefined;

  for (const raw of texts) {
    const text = raw.trim();
    if (!text) {
      continue;
    }

    if (/^free for all chapters$/i.test(text)) {
      isFreeForAll = true;
      continue;
    }

    if (/^vip access$/i.test(text)) {
      accessReason = "vip";
      continue;
    }

    if (/^subscribing$/i.test(text)) {
      accessReason = "champion";
      continue;
    }

    const quotaMatch = text.match(/^(\d+)\s+free chapters?\s+every\b/i);
    if (quotaMatch) {
      quotaFreeCount = Number(quotaMatch[1]);
      continue;
    }

    const freeMatch = text.match(/^(\d+)\s+free chapters?$/i);
    if (freeMatch) {
      directFreeCount = Number(freeMatch[1]);
      continue;
    }

    if (/^\d{2}:\d{2}:\d{2}$/.test(text)) {
      timer = text;
    }
  }

  const isTimerBlocking =
    !isFreeForAll &&
    !accessReason &&
    Boolean(timer && !READY_TIMERS.has(timer));

  let freeCount = 0;
  if (!isFreeForAll && !accessReason) {
    if (directFreeCount !== undefined) {
      freeCount = directFreeCount;
    } else if (
      quotaFreeCount !== undefined &&
      timer !== undefined &&
      READY_TIMERS.has(timer)
    ) {
      freeCount = quotaFreeCount;
    }
  }

  return {
    isFreeForAll,
    freeCount,
    ...(timer !== undefined ? { timer } : {}),
    isTimerBlocking,
    ...(accessReason ? { accessReason } : {}),
  };
}

async function collectBookStatusTexts(page: Page): Promise<string[]> {
  const rawTexts: string[] = [];

  const quotaLocator = page.locator(WX_BOOK_SELECTORS.statusQuotaCss);
  const quotaCount = await quotaLocator.count().catch(() => 0);
  for (let i = 0; i < quotaCount; i += 1) {
    const text = (await quotaLocator.nth(i).textContent().catch(() => null))?.trim() ?? "";
    if (text) {
      rawTexts.push(text);
    }
  }

  const statusTextLocator = page.locator("[data-testid='status-text']");
  const statusTextCount = await statusTextLocator.count().catch(() => 0);
  if (statusTextCount > 0) {
    for (let i = 0; i < statusTextCount; i += 1) {
      const text =
        (await statusTextLocator.nth(i).textContent().catch(() => null))?.trim() ?? "";
      if (text) {
        rawTexts.push(text);
      }
    }
  } else {
    const legacyLocator = page.locator(WX_BOOK_SELECTORS.statusTextsCss);
    const legacyCount = await legacyLocator.count().catch(() => 0);
    for (let i = 0; i < legacyCount; i += 1) {
      const text =
        (await legacyLocator.nth(i).textContent().catch(() => null))?.trim() ?? "";
      if (text) {
        rawTexts.push(text);
      }
    }
  }

  const hasFreeForAll = await page
    .evaluate(() => {
      const all = Array.from(document.querySelectorAll("div, span, p"));
      return all.some(
        (el) =>
          el.children.length === 0 &&
          /^free for all chapters$/i.test((el.textContent || "").trim()),
      );
    })
    .catch(() => false);
  if (hasFreeForAll && !rawTexts.some((t) => /^free for all chapters$/i.test(t))) {
    rawTexts.push("Free for all chapters");
  }

  return rawTexts;
}

function extractJsonObjectAfter(source: string, startIndex: number): unknown {
  const openIdx = source.indexOf("{", startIndex);
  if (openIdx === -1) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(source.slice(openIdx, i + 1));
      }
    }
  }
  return undefined;
}

async function detectNovelDelisted(page: Page): Promise<boolean> {
  let currentSlug: string | undefined;
  try {
    currentSlug = extractBookSlug(page.url());
  } catch {
    currentSlug = undefined;
  }

  // Read the dehydrated <script> text from the DOM instead of window.__REACT_QUERY_STATE__
  // because Patchright evaluates page.evaluate() in an isolated world where page globals
  // are not visible.
  const scripts = await page
    .evaluate(() =>
      Array.from(document.querySelectorAll("script"))
        .map((s) => s.textContent || "")
        .filter((t) => t.includes("__REACT_QUERY_STATE__")),
    )
    .catch(() => [] as string[]);

  for (const script of scripts) {
    const markerIdx = script.indexOf("__REACT_QUERY_STATE__");
    if (markerIdx === -1) {
      continue;
    }
    const eqIdx = script.indexOf("=", markerIdx);
    if (eqIdx === -1) {
      continue;
    }
    let parsed: {
      queries?: Array<{
        queryKey?: unknown[];
        state?: {
          data?: {
            item?: {
              slug?: string;
              series?: { isDelisted?: boolean };
            };
          };
        };
      }>;
    };
    try {
      const extracted = extractJsonObjectAfter(script, eqIdx);
      if (!extracted || typeof extracted !== "object") {
        continue;
      }
      parsed = extracted as typeof parsed;
    } catch {
      continue;
    }

    const queries = parsed.queries;
    if (!Array.isArray(queries)) {
      continue;
    }
    const delisted = queries.some((q) => {
      const qk = q?.queryKey;
      if (!Array.isArray(qk) || qk[0] !== "novel") {
        return false;
      }
      const item = q?.state?.data?.item;
      if (!item) {
        return false;
      }
      if (currentSlug && qk[1] !== currentSlug && item.slug !== currentSlug) {
        return false;
      }
      return Boolean(item.series?.isDelisted);
    });
    if (delisted) {
      return true;
    }
  }

  return false;
}

/**
 * Reads and parses free-chapter availability status from a novel page.
 */
export async function readBookStatus(
  page: Page,
  logger?: StructuredLogger,
): Promise<BookStatusSummary> {
  const isDelisted = await detectNovelDelisted(page);
  const readyLocator = page
    .locator(
      `${WX_BOOK_SELECTORS.statusQuotaCss}, ${WX_BOOK_SELECTORS.statusValueCss}`,
    )
    .or(page.getByText(/^free for all chapters$/i))
    .first();

  try {
    await readyLocator.waitFor({ state: "attached", timeout: 10_000 });
  } catch {
    logger?.debug("BOOK_STATUS_EMPTY", "No free-chapter status badge found", {
      url: page.url(),
    });
    return {
      isFreeForAll: false,
      freeCount: 0,
      isTimerBlocking: false,
      ...(isDelisted ? { isDelisted: true } : {}),
    };
  }

  let parsed = parseBookStatusTexts(await collectBookStatusTexts(page));

  // On WX, SSR initially renders 23:00:00 inside [data-testid="status-text"]
  // before client-side getNovel(slug, userId) resolves with the real user WTU state.
  if (
    parsed.timer === TIMER_READY &&
    (await page.locator("[data-testid='status-text']").count().catch(() => 0)) > 0
  ) {
    await page
      .waitForFunction(
        () => {
          const el = document.querySelector("[data-testid='status-text']");
          return Boolean(el && (el.textContent || "").trim() !== "23:00:00");
        },
        undefined,
        { timeout: 1_200 },
      )
      .catch(() => undefined);
    parsed = parseBookStatusTexts(await collectBookStatusTexts(page));
  }

  return {
    ...parsed,
    ...(isDelisted ? { isDelisted: true } : {}),
  };
}

async function waitForElementPositionStable(
  locator: Locator,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 500;
  const intervalMs = options.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;

  let prev: { top: number; left: number; scrollY: number } | null = null;
  while (Date.now() < deadline) {
    const curr = await locator
      .evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, left: r.left, scrollY: window.scrollY };
      })
      .catch(() => null);
    if (!curr) {
      return;
    }
    if (
      prev &&
      Math.abs(curr.top - prev.top) <= 1 &&
      Math.abs(curr.left - prev.left) <= 1 &&
      Math.abs(curr.scrollY - prev.scrollY) <= 1
    ) {
      return;
    }
    prev = curr;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function ensureTriggerUnobstructed(
  page: Page,
  trigger: Locator,
  humanizer: Humanizer,
): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const info = await trigger
      .evaluate((el) => {
        const r = el.getBoundingClientRect();
        const vh = window.innerHeight;
        const vw = window.innerWidth;
        let topOcclusion = 0;
        let bottomOcclusion = 0;
        const candidates = document.querySelectorAll(
          'header, [role="banner"], nav, [class*="AppBar"], [class*="sticky"], [class*="fixed"], [style*="sticky"], [style*="fixed"]',
        );
        for (let c = 0; c < candidates.length; c += 1) {
          const node = candidates[c];
          const s = window.getComputedStyle(node);
          if (
            (s.position !== "fixed" && s.position !== "sticky") ||
            s.display === "none" ||
            s.visibility === "hidden" ||
            Number(s.opacity) === 0 ||
            s.pointerEvents === "none"
          ) {
            continue;
          }
          const nr = node.getBoundingClientRect();
          if (nr.width < vw * 0.3 || nr.height <= 0) {
            continue;
          }
          if (nr.top <= 10 && nr.bottom > topOcclusion && nr.bottom < vh * 0.5) {
            topOcclusion = nr.bottom;
          }
          if (
            nr.bottom >= vh - 10 &&
            vh - nr.top > bottomOcclusion &&
            nr.top > vh * 0.5
          ) {
            bottomOcclusion = vh - nr.top;
          }
        }

        let safeTop = Math.max(topOcclusion + 24, Math.min(140, Math.round(vh * 0.2)));
        let safeBottom = Math.min(vh - bottomOcclusion - 24, Math.round(vh * 0.85));
        if (safeBottom - safeTop < r.height + 16) {
          safeTop = topOcclusion + 12;
          safeBottom = vh - bottomOcclusion - 12;
        }

        const padX = r.width > 10 ? 5 : r.width * 0.2;
        const padY = r.height > 10 ? 5 : r.height * 0.2;
        const xs = [r.left + padX, r.left + r.width / 2, r.right - padX];
        const ys = [r.top + padY, r.top + r.height / 2, r.bottom - padY];
        let occluded = r.width <= 0 || r.height <= 0;
        if (!occluded) {
          for (let yi = 0; yi < ys.length; yi += 1) {
            for (let xi = 0; xi < xs.length; xi += 1) {
              const sx = xs[xi];
              const sy = ys[yi];
              if (sx < 0 || sx >= vw || sy < 0 || sy >= vh) {
                occluded = true;
                break;
              }
              const hit = document.elementFromPoint(sx, sy);
              if (!hit || (hit !== el && !el.contains(hit))) {
                occluded = true;
                break;
              }
            }
            if (occluded) {
              break;
            }
          }
        }

        return {
          top: r.top,
          bottom: r.bottom,
          height: r.height,
          vh,
          scrollY: window.scrollY,
          maxScrollY: Math.max(0, document.documentElement.scrollHeight - vh),
          safeTop,
          safeBottom,
          occluded,
        };
      })
      .catch(() => null);

    if (!info) {
      return false;
    }

    const inSafeBand = info.top >= info.safeTop && info.bottom <= info.safeBottom;
    const desiredTop = Math.max(
      info.safeTop + 16,
      Math.min(Math.round(info.vh * 0.42), info.safeBottom - info.height),
    );
    const deltaY = Math.round(info.top - desiredTop);

    if (
      !info.occluded &&
      (inSafeBand ||
        (deltaY < 0 && info.scrollY <= 1) ||
        (deltaY > 0 && info.scrollY >= info.maxScrollY - 1))
    ) {
      await waitForElementPositionStable(trigger);
      return true;
    }

    if (Math.abs(deltaY) < 4) {
      if (!info.occluded) {
        await waitForElementPositionStable(trigger);
        return true;
      }
      break;
    }

    await humanizer.scroll(page, deltaY);
    await humanizer.delay(50, 120);
    await waitForElementPositionStable(trigger);

    const newScrollY = await page.evaluate(() => window.scrollY).catch(() => info.scrollY);
    if (Math.abs(newScrollY - info.scrollY) < 2) {
      const stillOccluded = await trigger
        .evaluate((el) => {
          const r = el.getBoundingClientRect();
          const vh = window.innerHeight;
          const vw = window.innerWidth;
          if (r.width <= 0 || r.height <= 0) {
            return true;
          }
          const padX = r.width > 10 ? 5 : r.width * 0.2;
          const padY = r.height > 10 ? 5 : r.height * 0.2;
          const xs = [r.left + padX, r.left + r.width / 2, r.right - padX];
          const ys = [r.top + padY, r.top + r.height / 2, r.bottom - padY];
          for (let yi = 0; yi < ys.length; yi += 1) {
            for (let xi = 0; xi < xs.length; xi += 1) {
              const sx = xs[xi];
              const sy = ys[yi];
              if (sx < 0 || sx >= vw || sy < 0 || sy >= vh) {
                return true;
              }
              const hit = document.elementFromPoint(sx, sy);
              if (!hit || (hit !== el && !el.contains(hit))) {
                return true;
              }
            }
          }
          return false;
        })
        .catch(() => true);
      return !stillOccluded;
    }
  }

  return false;
}

/**
 * Clicks an accordion (or tab) trigger using patchright-kit's Humanizer after
 * scrolling it into an unobstructed viewport band safe from sticky/fixed headers.
 * Falls back to Playwright's actionability-checked click only if an overlay
 * still occludes the element after scrolling or humanization is disabled.
 */
export async function clickAccordionTriggerHumanized(
  page: Page,
  trigger: Locator,
  options: { humanizer?: Humanizer; logger?: StructuredLogger } = {},
): Promise<"humanizer" | "fallback"> {
  const { humanizer, logger } = options;
  if (!humanizer || !humanizer.enabled) {
    await trigger.click();
    return "fallback";
  }

  const unobstructed = await ensureTriggerUnobstructed(page, trigger, humanizer);
  if (unobstructed) {
    await humanizer.click(page, trigger);
    return "humanizer";
  }

  logger?.warn(
    "BOOK_UNFOLD_OCCLUDED_FALLBACK",
    "Accordion trigger remained occluded after scrolling; falling back to actionability-checked click",
    { url: page.url() },
  );
  await trigger.click();
  return "fallback";
}

async function waitForAccordionExpanded(
  page: Page,
  trigger: Locator,
  hasAriaExpanded: boolean,
): Promise<boolean> {
  if (hasAriaExpanded) {
    const handle = await trigger.elementHandle().catch(() => null);
    if (handle) {
      try {
        await page
          .waitForFunction(
            (el) => el.getAttribute("aria-expanded") === "true",
            handle,
            { timeout: 1_500 },
          )
          .catch(() => undefined);
      } finally {
        await handle.dispose().catch(() => undefined);
      }
    }
    const expanded = await trigger.getAttribute("aria-expanded").catch(() => null);
    if (expanded !== "true") {
      return false;
    }
  }

  const collapseInfo = await trigger
    .evaluate((el) => {
      const accordion = el.closest(".MuiAccordion-root");
      const collapse = accordion?.querySelector(".MuiCollapse-root");
      if (!collapse) {
        return { hasCollapse: false, animating: false };
      }
      const style = window.getComputedStyle(collapse);
      const rawDuration = style.transitionDuration || "0s";
      const parts = rawDuration.split(",");
      let maxDurationMs = 0;
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i].trim();
        const value = parseFloat(part);
        if (Number.isFinite(value) && value > 0) {
          const ms = part.endsWith("ms") ? value : value * 1000;
          if (ms > maxDurationMs) {
            maxDurationMs = ms;
          }
        }
      }
      const entered = collapse.classList.contains("MuiCollapse-entered");
      return { hasCollapse: true, animating: maxDurationMs > 0 && !entered };
    })
    .catch(() => ({ hasCollapse: false, animating: false }));

  if (collapseInfo.hasCollapse && collapseInfo.animating) {
    const deadline = Date.now() + 700;
    let prevHeight: number | null = null;
    while (Date.now() < deadline) {
      const state = await trigger
        .evaluate((el) => {
          const accordion = el.closest(".MuiAccordion-root");
          const collapse = accordion?.querySelector(".MuiCollapse-root");
          if (!collapse) {
            return { done: true, height: 0 };
          }
          const h = collapse.getBoundingClientRect().height;
          return {
            done: collapse.classList.contains("MuiCollapse-entered"),
            height: h,
          };
        })
        .catch(() => ({ done: true, height: 0 }));
      if (state.done) {
        break;
      }
      if (prevHeight !== null && Math.abs(state.height - prevHeight) <= 1) {
        break;
      }
      prevHeight = state.height;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  } else if (!hasAriaExpanded && !collapseInfo.hasCollapse) {
    await page.waitForTimeout(150);
  }

  return true;
}

/**
 * Opens the Chapters tab and unfolds only collapsed volume accordions so
 * already-expanded sections are never accidentally toggled closed.
 */
export async function openChaptersTabAndUnfold(
  page: Page,
  options: { logger?: StructuredLogger; humanizer?: Humanizer } = {},
): Promise<void> {
  const { logger, humanizer } = options;
  const expectedPath = new URL(page.url()).pathname.replace(/\/+$/, "");

  const tab = await findFirstVisible(page, WX_BOOK_SELECTORS.chaptersTab, {
    timeoutMs: 10_000,
  });
  let controlledPanelId = await tab.locator
    .getAttribute("aria-controls")
    .catch(() => null);

  if (humanizer && humanizer.enabled) {
    await clickAccordionTriggerHumanized(page, tab.locator, {
      humanizer,
      logger,
    });
  } else {
    await tab.locator.click();
  }

  if (!controlledPanelId) {
    controlledPanelId = await tab.locator
      .getAttribute("aria-controls")
      .catch(() => null);
  }

  // Wait for the Chapters tabpanel content to mount (headers or chapter links).
  const hasControlledPanel = Boolean(
    controlledPanelId &&
      (await page
        .locator(`[id="${controlledPanelId}"]`)
        .count()
        .catch(() => 0)) > 0,
  );
  const activePanelSelector = hasControlledPanel
    ? `[id="${controlledPanelId}"]`
    : 'div[role="tabpanel"]:not(.visibility-hidden):not([hidden])';

  const panelLocator =
    hasControlledPanel
      ? page.locator(`[id="${controlledPanelId}"]`).first()
      : (await page
            .locator('div[role="tabpanel"]:not(.visibility-hidden):not([hidden])')
            .count()
            .catch(() => 0)) > 0
        ? page
            .locator('div[role="tabpanel"]:not(.visibility-hidden):not([hidden])')
            .first()
        : page;

  await page
    .locator(
      `${activePanelSelector} h3, ${activePanelSelector} div[role="region"] a[href], ${activePanelSelector} a[href*="chapter"]:not([data-testid="chapter-number"])`,
    )
    .first()
    .waitFor({ state: "attached", timeout: 3_000 })
    .catch(async () => {
      await page.waitForTimeout(400);
    });

  let headers = panelLocator.locator("h3");
  let headerCount = await headers.count();
  if (headerCount === 0) {
    headers = page.locator(WX_BOOK_SELECTORS.volumeHeadersCss);
    headerCount = await headers.count();
  }

  let clickedCount = 0;
  let humanizedClicks = 0;
  let fallbackClicks = 0;

  // Iterate bottom-to-top so expanding lower volumes never shifts the layout of
  // upper volume headers while clicking.
  for (let i = headerCount - 1; i >= 0; i -= 1) {
    const currentPath = new URL(page.url()).pathname.replace(/\/+$/, "");
    if (currentPath !== expectedPath) {
      logger?.error(
        "BOOK_UNFOLD_DRIFT",
        `Unexpected navigation to ${page.url()} while unfolding volumes (expected ${expectedPath})`,
        { url: page.url() },
      );
      throw new Error(
        `Unexpected navigation to ${page.url()} while unfolding volumes`,
      );
    }

    const header = headers.nth(i);
    const shouldExpand = await header
      .evaluate((el) => {
        const trigger =
          el.closest("button, [aria-expanded]") ??
          el.querySelector("button, [aria-expanded]") ??
          el;
        const expanded = trigger.getAttribute("aria-expanded");
        if (expanded === "true") {
          return false;
        }
        if (expanded === "false") {
          return true;
        }
        // Fallback when no aria-expanded exists: inspect sibling region visibility
        const next = trigger.nextElementSibling;
        if (next instanceof HTMLElement) {
          const style = window.getComputedStyle(next);
          if (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            next.querySelector("a[href]") !== null
          ) {
            return false;
          }
        }
        return true;
      })
      .catch(() => true);

    if (!shouldExpand) {
      continue;
    }

    const innerButton = header.locator("button[aria-expanded]");
    const ancestorButton = header.locator(
      "xpath=ancestor::button[@aria-expanded][1]",
    );
    const trigger =
      (await innerButton.count().catch(() => 0)) > 0
        ? innerButton.first()
        : (await ancestorButton.count().catch(() => 0)) > 0
          ? ancestorButton.first()
          : header;

    const hasAriaExpanded =
      (await trigger.getAttribute("aria-expanded").catch(() => null)) !== null;

    const mode = await clickAccordionTriggerHumanized(page, trigger, {
      humanizer,
      logger,
    });
    if (mode === "humanizer") {
      humanizedClicks += 1;
    } else {
      fallbackClicks += 1;
    }
    clickedCount += 1;

    const afterClickPath = new URL(page.url()).pathname.replace(/\/+$/, "");
    if (afterClickPath !== expectedPath) {
      logger?.error(
        "BOOK_UNFOLD_DRIFT",
        `Unexpected navigation to ${page.url()} while unfolding volumes (expected ${expectedPath})`,
        { url: page.url() },
      );
      throw new Error(
        `Unexpected navigation to ${page.url()} while unfolding volumes`,
      );
    }

    let expanded = await waitForAccordionExpanded(
      page,
      trigger,
      hasAriaExpanded,
    );
    if (hasAriaExpanded && !expanded) {
      const retryMode = await clickAccordionTriggerHumanized(page, trigger, {
        humanizer,
        logger,
      });
      if (retryMode === "humanizer") {
        humanizedClicks += 1;
      } else {
        fallbackClicks += 1;
      }
      const retryPath = new URL(page.url()).pathname.replace(/\/+$/, "");
      if (retryPath !== expectedPath) {
        logger?.error(
          "BOOK_UNFOLD_DRIFT",
          `Unexpected navigation to ${page.url()} while unfolding volumes (expected ${expectedPath})`,
          { url: page.url() },
        );
        throw new Error(
          `Unexpected navigation to ${page.url()} while unfolding volumes`,
        );
      }
      expanded = await waitForAccordionExpanded(page, trigger, hasAriaExpanded);
      if (!expanded) {
        logger?.warn(
          "BOOK_UNFOLD_NOT_EXPANDED",
          `Volume header ${i} did not report aria-expanded="true" after retry`,
          { url: page.url() },
        );
      }
    }

    if (humanizer) {
      await humanizer.delay(120, 260);
    }
  }

  const finalPath = new URL(page.url()).pathname.replace(/\/+$/, "");
  if (finalPath !== expectedPath) {
    logger?.error(
      "BOOK_UNFOLD_DRIFT",
      `Unexpected navigation to ${page.url()} after unfolding volumes (expected ${expectedPath})`,
      { url: page.url() },
    );
    throw new Error(
      `Unexpected navigation to ${page.url()} while unfolding volumes`,
    );
  }

  logger?.debug(
    "BOOK_CHAPTERS_UNFOLD",
    `Inspected ${headerCount} volume header(s), expanded ${clickedCount}`,
    {
      url: page.url(),
      data: {
        header_count: headerCount,
        clicked_count: clickedCount,
        humanized_clicks: humanizedClicks,
        fallback_clicks: fallbackClicks,
      },
    },
  );

  // Scroll back to top so the sticky header stays visible for subsequent pages.
  if (humanizer && humanizer.enabled) {
    const scrollY = await page.evaluate(() => window.scrollY).catch(() => 0);
    if (scrollY > 0) {
      await humanizer.scroll(page, -scrollY).catch(() => undefined);
    }
  }
  await page
    .evaluate(() => {
      if (window.scrollY > 0) {
        window.scrollTo(0, 0);
      }
    })
    .catch(() => undefined);

  await waitForDomStable(page, { logger, settleDelay: 800 });

  await findFirstVisible(page, WX_BOOK_SELECTORS.chapterLinks, {
    timeoutMs: 12_000,
  });
}

/**
 * Extracts all chapter entries from the open Chapters tab in a single DOM pass.
 */
export async function extractChapterList(
  page: Page,
  options: { isFreeForAll?: boolean } = {},
): Promise<ChapterListItem[]> {
  const isFreeForAll = Boolean(options.isFreeForAll);
  const pageUrl = page.url();

  const { items: rawItems, isNewestFirst } = await page.evaluate(() => {
    const allPanels = Array.from(
      document.querySelectorAll('div[role="tabpanel"]'),
    );
    const allTabs = Array.from(document.querySelectorAll('[role="tab"]'));
    const selectedTab =
      allTabs.find(
        (t) =>
          t.getAttribute("aria-selected") === "true" &&
          /chapters/i.test(t.textContent || ""),
      ) ||
      allTabs.find((t) => /chapters/i.test(t.textContent || "")) ||
      allTabs.find((t) => t.getAttribute("aria-selected") === "true");
    const controlledId = selectedTab?.getAttribute("aria-controls");
    const controlledPanel = controlledId
      ? document.getElementById(controlledId)
      : null;
    const visiblePanel = allPanels.find((p) => {
      if (p.classList.contains("visibility-hidden") || p.hasAttribute("hidden")) {
        return false;
      }
      const style = window.getComputedStyle(p);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        p.getBoundingClientRect().height > 0
      );
    });
    const panel = controlledPanel || visiblePanel || allPanels[0] || document;

    const regionLinks = Array.from(
      panel.querySelectorAll('div[role="region"] a[href]'),
    );
    const headingLinks =
      regionLinks.length > 0
        ? regionLinks
        : Array.from(
            panel.querySelectorAll(
              'div a[href]:not([data-testid="chapter-number"])',
            ),
          );

    const isNewestFirst = Array.from(panel.querySelectorAll("button")).some(
      (btn) => /^newest$/i.test((btn.textContent || "").trim()),
    );

    const seen = new Set<string>();
    const results: Array<{
      href: string;
      text: string;
      title: string;
      volume?: string;
      isOwned: boolean;
      isWait: boolean;
      isLocked: boolean;
    }> = [];

    for (const anchor of headingLinks) {
      const href = anchor.getAttribute("href") || "";
      if (!href || href.startsWith("#") || seen.has(href)) {
        continue;
      }
      const isChapterHref =
        /(?:\/|-)chapter(?:[-_/0-9]|$)/i.test(href) ||
        /^\/novel\/[^/]+\/[^/]+/i.test(href);
      if (!isChapterHref && !anchor.closest('[role="region"]')) {
        continue;
      }
      seen.add(href);

      // Inline checks avoid inner named functions (which esbuild/tsx wraps with
      // `__name(...)`, causing ReferenceError inside browser page.evaluate()).
      const badgeOnlyRe = /^(owned|wait|free|locked|vip|advance)$/i;
      const dateOrCountRe = /^\d{4}\.\d{2}\.\d{2}$|^[·•\s\d]+$/;

      // Extract the chapter title from non-badge elements/text tokens so words like
      // "Free", "Wait", "Owned", or "VIP" inside a real chapter title are preserved intact.
      const titleParts: string[] = [];
      const textParts: string[] = [];
      const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
      let currentNode: Node | null = walker.nextNode();
      while (currentNode) {
        const part = (currentNode.textContent || "").replace(/\s+/g, " ").trim();
        if (part) {
          textParts.push(part);
          let insideBadge = false;
          let parent = currentNode.parentElement;
          while (parent && parent !== anchor) {
            const pTitle = (parent.getAttribute("title") || "").toLowerCase();
            if (
              pTitle === "wait" ||
              pTitle.includes("lock") ||
              pTitle.includes("vip") ||
              parent.getAttribute("data-locked") === "true"
            ) {
              insideBadge = true;
              break;
            }
            parent = parent.parentElement;
          }
          if (!insideBadge && !badgeOnlyRe.test(part)) {
            titleParts.push(part);
          }
        }
        currentNode = walker.nextNode();
      }
      const text = textParts.join(" ").trim();
      const candidateEls = Array.from(anchor.querySelectorAll("span, div, p"));
      let firstNonBadgeLeaf: Element | undefined;
      let firstNonBadgeChild: Element | undefined;
      for (const el of candidateEls) {
        const elTitle = (el.getAttribute("title") || "").toLowerCase();
        if (
          elTitle === "wait" ||
          elTitle.includes("lock") ||
          elTitle.includes("vip") ||
          el.getAttribute("data-locked") === "true"
        ) {
          continue;
        }
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!t || badgeOnlyRe.test(t)) {
          continue;
        }
        if (
          !firstNonBadgeLeaf &&
          (el.tagName === "SPAN" || el.tagName === "P") &&
          el.children.length === 0 &&
          !dateOrCountRe.test(t)
        ) {
          firstNonBadgeLeaf = el;
        }
        if (!firstNonBadgeChild) {
          firstNonBadgeChild = el;
        }
        if (firstNonBadgeLeaf && firstNonBadgeChild) {
          break;
        }
      }
      const rawTitle = (
        firstNonBadgeLeaf?.textContent ||
        firstNonBadgeChild?.textContent ||
        titleParts.join(" ") ||
        text
      )
        .replace(/\s+/g, " ")
        .trim();
      const isOwned =
        /\bowned\b/i.test(text) ||
        textParts.some((part) => /^owned$/i.test(part));
      const isWait = Boolean(anchor.querySelector('div[title="wait"], [title="wait"]'));
      const isLocked =
        isWait ||
        Boolean(
          anchor.querySelector(
            '[title*="lock" i], [title*="vip" i], [data-locked="true"], svg.lucide-lock',
          ),
        ) ||
        /\b(locked|vip only|advance)\b/i.test(text);

      // Walk up to find the nearest volume heading (h3)
      let volume: string | undefined;
      const accordionH3 = anchor.closest(".MuiAccordion-root")?.querySelector("h3");
      if (accordionH3) {
        const rawVol = accordionH3.innerText || accordionH3.textContent || "";
        volume = rawVol.replace(/\s+/g, " ").trim() || undefined;
      } else {
        let cursor: Element | null = anchor.closest('[role="region"]') || anchor.parentElement;
        if (cursor) {
          const prevHeading = cursor.previousElementSibling;
          if (prevHeading && /H[234]/.test(prevHeading.tagName)) {
            volume = (prevHeading.textContent || "").replace(/\s+/g, " ").trim() || undefined;
          } else {
            const parentH3 = cursor.parentElement?.querySelector(":scope > h3");
            if (parentH3) {
              volume = (parentH3.textContent || "").replace(/\s+/g, " ").trim() || undefined;
            }
          }
        }
      }

      results.push({
        href,
        text,
        title: rawTitle || href,
        ...(volume ? { volume } : {}),
        isOwned,
        isWait,
        isLocked,
      });
    }

    return { items: results, isNewestFirst };
  });

  if (isNewestFirst && rawItems.length > 1) {
    rawItems.reverse();
  }

  return rawItems.map((item, idx) => {
    const absoluteUrl = new URL(item.href, pageUrl).href;
    let slug: string;
    try {
      slug = extractBookSlug(absoluteUrl);
    } catch {
      slug = `chapter-${idx + 1}`;
    }
    const isReadable =
      isFreeForAll || item.isOwned || (!item.isWait && !item.isLocked);

    return {
      index: idx + 1,
      href: item.href,
      url: absoluteUrl,
      slug,
      title: item.title || `Chapter ${idx + 1}`,
      ...(item.volume ? { volume: item.volume } : {}),
      isOwned: item.isOwned,
      isWait: item.isWait,
      isLocked: item.isLocked,
      isReadable,
    };
  });
}

/**
 * Extracts rich book metadata (title, author, translator, synopsis, tags, cover URL)
 * from an open WX novel page.
 */
export async function extractBookMetadataFromPage(
  page: Page,
  bookUrl: string,
  defaultLang = "en",
): Promise<BookMetadata> {
  const slug = extractBookSlug(bookUrl);

  const raw = await page.evaluate(() => {
    const h1 = document.querySelector("h1")?.textContent?.replace(/\s+/g, " ").trim() || undefined;
    const ogTitle =
      document.querySelector('meta[property="og:title"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      undefined;

    let author =
      document.querySelector('meta[name="author"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      document.querySelector('a[href*="/author/"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      document.querySelector('[class*="author"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      undefined;

    let translator =
      document.querySelector('a[href*="/translator/"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      document.querySelector('[class*="translator"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      undefined;

    if (!author || !translator) {
      const labelNodes = Array.from(document.querySelectorAll("div, span, dt"));
      for (const el of labelNodes) {
        if (el.children.length > 0) {
          continue;
        }
        const label = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!author && /^author:?$/i.test(label)) {
          const val = el.nextElementSibling?.textContent?.replace(/\s+/g, " ").trim();
          if (val) {
            author = val;
          }
        } else if (!translator && /^translator:?$/i.test(label)) {
          const val = el.nextElementSibling?.textContent?.replace(/\s+/g, " ").trim();
          if (val) {
            translator = val;
          }
        }
        if (author && translator) {
          break;
        }
      }
    }

    const description =
      document.querySelector('meta[property="og:description"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      document.querySelector('meta[name="description"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      document.querySelector('[class*="synopsis"], [data-testid="novel-synopsis"]')?.textContent?.replace(/\s+/g, " ").trim() ||
      undefined;

    const tagNodes = Array.from(
      document.querySelectorAll('a[href*="/genres/"], a[href*="/tags/"], [data-testid="novel-tag"]'),
    );
    const tags = Array.from(
      new Set(
        tagNodes
          .map((n) => (n.textContent || "").replace(/\s+/g, " ").trim())
          .filter((t) => t.length > 0 && t.length <= 40),
      ),
    );

    const coverEl = document.querySelector('img[src*="/covers/"]');
    const coverUrl =
      coverEl?.getAttribute("src")?.trim() ||
      document.querySelector('meta[property="og:image"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim() ||
      undefined;

    return {
      h1,
      ogTitle,
      author,
      translator,
      description,
      tags,
      coverUrl,
    };
  });

  const titleSource = raw.h1 || raw.ogTitle || slug;
  const title = cleanBookTitle(titleSource, slug);

  return {
    slug,
    title,
    author: raw.author || "Unknown",
    ...(raw.translator ? { translator: raw.translator } : {}),
    ...(raw.description ? { description: raw.description } : {}),
    ...(raw.tags.length > 0 ? { tags: raw.tags } : {}),
    lang: defaultLang,
    sourceUrl: bookUrl,
    identifier: bookUrl,
    ...(raw.coverUrl ? { coverUrl: new URL(raw.coverUrl, page.url()).href } : {}),
  };
}

/**
 * Detects image format and extension from magic bytes and Content-Type header.
 */
export function detectImageFormat(
  bytes: Uint8Array,
  contentType?: string,
): { ext: string; mediaType: string } {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mediaType: "image/jpeg" };
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { ext: "png", mediaType: "image/png" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: "webp", mediaType: "image/webp" };
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    return { ext: "gif", mediaType: "image/gif" };
  }

  const ct = (contentType || "").toLowerCase();
  if (ct.includes("png")) return { ext: "png", mediaType: "image/png" };
  if (ct.includes("webp")) return { ext: "webp", mediaType: "image/webp" };
  if (ct.includes("gif")) return { ext: "gif", mediaType: "image/gif" };
  return { ext: "jpg", mediaType: "image/jpeg" };
}

async function tryConvertWebpToJpegInBrowser(
  page: Page,
  webpBytes: Uint8Array,
): Promise<Buffer | null> {
  try {
    const base64In = Buffer.from(webpBytes).toString("base64");
    const jpegBase64 = await page.evaluate(async (b64: string) => {
      const binary = atob(b64);
      const arr = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        arr[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([arr], { type: "image/webp" });
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        bitmap.close();
        return null;
      }
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
      return dataUrl.replace(/^data:image\/jpeg;base64,/, "");
    }, base64In);

    if (!jpegBase64) {
      return null;
    }
    return Buffer.from(jpegBase64, "base64");
  } catch {
    return null;
  }
}

/**
 * Downloads the book cover image atomically into `<bookDir>/cover.<ext>`,
 * converting WebP to JPEG in-browser by default for universal EPUB3 reader support.
 */
export async function downloadBookCover(
  page: Page,
  bookDir: string,
  coverUrl: string | undefined,
  options: {
    logger?: StructuredLogger;
    convertWebpToJpeg?: boolean;
    filenameBase?: string;
  } = {},
): Promise<string | undefined> {
  const { logger, convertWebpToJpeg = true, filenameBase = "cover" } = options;

  let resolvedUrl = coverUrl;
  if (!resolvedUrl) {
    resolvedUrl = await page
      .locator(WX_BOOK_SELECTORS.cover.map((s) => ("css" in s ? s.css : "")).filter(Boolean).join(", "))
      .first()
      .evaluate(
        (el) => el.getAttribute("src") || el.getAttribute("content") || undefined,
        undefined,
        { timeout: 1_500 },
      )
      .catch(() => undefined);
  }
  if (!resolvedUrl) {
    logger?.warn("BOOK_COVER_MISSING", "No cover URL found on novel page", {
      url: page.url(),
    });
    return undefined;
  }

  const fetched = await fetchValidatedImageBytes(page, resolvedUrl);
  let bytes: Uint8Array = fetched.bytes;
  let format = detectImageFormat(bytes, fetched.contentType);

  if (format.ext === "webp" && convertWebpToJpeg) {
    const converted = await tryConvertWebpToJpegInBrowser(page, bytes);
    if (converted && converted.length > 0) {
      bytes = converted;
      format = { ext: "jpg", mediaType: "image/jpeg" };
    } else {
      logger?.debug(
        "BOOK_COVER_WEBP_FALLBACK",
        "Could not transcode WebP cover to JPEG; saving original WebP",
      );
    }
  }

  const filename = `${filenameBase}.${format.ext}`;
  await writeFileAtomic(path.join(bookDir, filename), bytes);
  logger?.info("BOOK_COVER_SAVED", `Saved cover image ${filename}`, {
    data: { file: filename, media_type: format.mediaType, bytes: bytes.byteLength },
  });
  return filename;
}
