import type { BrowserContext, Page } from "patchright";
import {
  SecretValue,
  ensureConditionOrReload,
  isAnyVisible,
  performSimpleLogin,
  saveCookiesToFile,
  type AuthSelectors,
  type DiagnosticsCollector,
  type HumanInterventionLoginConfig,
  type Humanizer,
  type LoginResult,
  type StructuredLogger,
} from "@rdartus/patchright-kit";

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

export async function ensureWxLoggedIn(
  page: Page,
  options: EnsureWxLoggedInOptions = {},
): Promise<boolean> {
  const { logger, maxReloads = 1, throwOnFailure = false } = options;

  const isLoggedIn = await ensureConditionOrReload(
    page,
    async () => {
      const check = await isAnyVisible(page, WX_SESSION_INDICATORS, 1_500);
      return check.visible;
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
