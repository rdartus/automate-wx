import type { BrowserContext, Page } from "patchright";
import {
  HumanInterventionRequiredError,
  SecretValue,
  detectHumanIntervention,
  ensureConditionOrReload,
  isAnyVisible,
  performSimpleLogin,
  saveCookiesToFile,
  waitForHumanIntervention,
  type AuthSelectors,
  type DiagnosticsCollector,
  type HumanInterventionLoginConfig,
  type Humanizer,
  type LoginResult,
  type StructuredLogger,
} from "@rdartus/patchright-kit";

export interface GuardHumanChallengeOptions {
  logger?: StructuredLogger;
  diagnostics?: DiagnosticsCollector;
  humanIntervention?: HumanInterventionLoginConfig;
  saveCookiesFile?: string;
  cookieOwnerUid?: number;
  cookieOwnerGid?: number;
  storeId: string;
}

/**
 * Detects anti-bot / Cloudflare interstitials and either fails fast or pauses
 * for human resolution via noVNC when REMOTE_UI_ENABLED=1.
 * Shared across WX automation flows and multi-site scraping.
 */
export async function guardAgainstHumanChallenge(
  page: Page,
  context: BrowserContext,
  options: GuardHumanChallengeOptions,
): Promise<boolean> {
  const check = await detectHumanIntervention(page, undefined, 800);
  if (!check.needed) {
    return false;
  }

  if (!options.logger) {
    throw new HumanInterventionRequiredError(
      `Human verification / anti-bot challenge detected (${check.selectorText ?? "challenge"}) on ${page.url()}`,
      check.selectorText ?? "challenge_detected",
      options.humanIntervention?.remoteUiUrl,
    );
  }

  await waitForHumanIntervention(page, {
    reason: check.selectorText ?? "challenge_detected",
    logger: options.logger,
    diagnostics: options.diagnostics,
    remoteUiEnabled: options.humanIntervention?.enabled ?? false,
    remoteUiUrl: options.humanIntervention?.remoteUiUrl,
    notifyWebhookUrl: options.humanIntervention?.notifyWebhookUrl,
    timeoutMs: options.humanIntervention?.timeoutMs ?? 0,
  });

  if (options.saveCookiesFile) {
    await saveCookiesToFile(context, options.saveCookiesFile, options.logger, {
      mergeWithExisting: true,
      pruneExpired: true,
      ownerUid: options.cookieOwnerUid,
      ownerGid: options.cookieOwnerGid,
      storeMetadata: {
        storeId: options.storeId,
        verified: true,
        status: "CHALLENGE_CLEARED",
      },
    }).catch(() => undefined);
  }

  return true;
}

export const WX_AUTH_SELECTORS: AuthSelectors = {
  profileMenuTrigger: [{ role: "button", name: "profile" }],
  loggedInIndicators: [
    { text: "Log out", exact: true },
    { role: "button", name: "^vip$" },
  ],
  loginTrigger: [{ role: "button", name: "^log\\s*in$" }],
  usernameInput: [{ css: "#Username" }],
  passwordInput: [{ css: "#Password" }],
  submitButton: [{ css: "button[value='login']" }],
  postLoginIndicators: [
    { role: "button", name: "vip" },
    { text: "Log out", exact: true },
  ],
};

const WX_SESSION_INDICATORS = [
  { role: "button" as const, name: "vip" },
  { text: "Log out", exact: true },
];

export class WxSessionError extends Error {
  constructor(message = "WX session is not authenticated") {
    super(message);
    this.name = "WxSessionError";
  }
}

export interface EnsureWxLoggedInOptions {
  logger?: StructuredLogger;
  maxReloads?: number;
  throwOnFailure?: boolean;
}

async function revealStickyHeaderIfHidden(page: Page): Promise<void> {
  const needsScrollReset = await page
    .evaluate(() => {
      if (window.scrollY > 0) {
        return true;
      }
      const header = document.querySelector("#header, header");
      if (!header) {
        return false;
      }
      return window.getComputedStyle(header).visibility === "hidden";
    })
    .catch(() => false);

  if (!needsScrollReset) {
    return;
  }

  await page
    .evaluate(() => {
      window.scrollTo(0, 0);
    })
    .catch(() => undefined);
  await page.waitForTimeout(250).catch(() => undefined);
}

async function hasHiddenHeaderSessionIndicator(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const header = document.querySelector("#header, header");
      if (!header) {
        return false;
      }
      if (window.getComputedStyle(header).visibility !== "hidden") {
        return false;
      }
      const buttons = Array.from(header.querySelectorAll("button"));
      const hasLoginButton = buttons.some((btn) => {
        const text = (btn.textContent || "").trim();
        const ariaLabel = (btn.getAttribute("aria-label") || "").trim();
        return /^log\s*in$/i.test(text) || /^log\s*in$/i.test(ariaLabel);
      });
      if (hasLoginButton) {
        return false;
      }
      // Never use "profile nav" here: WX renders it even when logged out.
      return Boolean(
        header.querySelector(
          'button[aria-label="VIP" i], button[aria-label="Notifications" i]',
        ),
      );
    })
    .catch(() => false);
}

export async function ensureWxLoggedIn(
  page: Page,
  options: EnsureWxLoggedInOptions = {},
): Promise<boolean> {
  const { logger, maxReloads = 1, throwOnFailure = false } = options;

  const isLoggedIn = await ensureConditionOrReload(
    page,
    async () => {
      await revealStickyHeaderIfHidden(page);
      const check = await isAnyVisible(page, WX_SESSION_INDICATORS, 1_500);
      if (check.visible) {
        return true;
      }
      return hasHiddenHeaderSessionIndicator(page);
    },
    { maxReloads, logger },
  );

  if (!isLoggedIn) {
    logger?.warn("AUTH_SESSION_LOST", "WX session indicator not found", {
      url: page.url(),
    });
    if (throwOnFailure) {
      throw new WxSessionError(
        `WX session not detected on ${page.url()}`,
      );
    }
  }

  return isLoggedIn;
}

export interface WxLoginOptions {
  logger: StructuredLogger;
  humanizer?: Humanizer;
  diagnostics?: DiagnosticsCollector;
  humanIntervention?: HumanInterventionLoginConfig;
  username?: SecretValue;
  password?: SecretValue;
  saveCookiesFile?: string;
  cookieOwnerUid?: number;
  cookieOwnerGid?: number;
}

export async function login(
  page: Page,
  context: BrowserContext,
  siteUrl: string,
  options: WxLoginOptions,
): Promise<LoginResult> {
  const rawUser = options.username?.reveal() ?? process.env.USER_WX;
  const rawPassword = options.password?.reveal() ?? process.env.PASSWORD_WX;

  if (!rawUser) {
    throw new Error("USER_WX is not defined");
  }
  if (!rawPassword) {
    throw new Error("PASSWORD_WX is not defined");
  }

  const username = options.username ?? new SecretValue(rawUser);
  const password = options.password ?? new SecretValue(rawPassword);

  options.logger.registerSecret(username);
  options.logger.registerSecret(password);

  const result = await performSimpleLogin(page, context, {
    siteUrl,
    username,
    password,
    selectors: WX_AUTH_SELECTORS,
    logger: options.logger,
    humanizer: options.humanizer,
    diagnostics: options.diagnostics,
    humanIntervention: options.humanIntervention,
    loginTimeoutMs: 20_000,
  });

  if (options.saveCookiesFile) {
    await saveCookiesToFile(context, options.saveCookiesFile, options.logger, {
      mergeWithExisting: true,
      pruneExpired: true,
      ownerUid: options.cookieOwnerUid,
      ownerGid: options.cookieOwnerGid,
      storeMetadata: {
        storeId: "wx",
        verified: true,
        status: "AUTHENTICATED",
      },
    }).catch((error) => {
      options.logger.warn("AUTH_COOKIES_SAVE_WARN", "Failed to save session cookies", {
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    });
  }

  return result;
}
