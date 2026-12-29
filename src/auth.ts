import type { BrowserContext, Page } from "patchright";
import {
  SecretValue,
  StructuredLogger,
  ensureConditionOrReload,
  performSimpleLogin,
  type AuthSelectors,
  type DiagnosticsCollector,
  type Humanizer,
} from "@rdartus/patchright-kit";

export const WX_AUTH_SELECTORS: AuthSelectors = {
  profileMenuTrigger: [{ role: "button", name: "profile" }],
  loggedInIndicators: [{ text: "Log out", exact: true }],
  loginTrigger: [{ role: "button", name: "^log\\s*in$" }],
  usernameInput: [{ css: "#Username" }],
  passwordInput: [{ css: "#Password" }],
  submitButton: [{ css: "button[value='login']" }],
  postLoginIndicators: [{ role: "button", name: "vip" }],
};

export async function ensureWxLoggedIn(
  page: Page,
  logger?: StructuredLogger,
): Promise<boolean> {
  return ensureConditionOrReload(
    page,
    async () =>
      page
        .getByRole("button", { name: /vip/i })
        .isVisible()
        .catch(() => false),
    { maxReloads: 1, logger },
  );
}

export interface WxLoginOptions {
  logger: StructuredLogger;
  humanizer?: Humanizer;
  diagnostics?: DiagnosticsCollector;
  username?: SecretValue;
  password?: SecretValue;
}

export async function login(
  page: Page,
  context: BrowserContext,
  siteUrl: string,
  options: WxLoginOptions,
): Promise<void> {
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

  await performSimpleLogin(page, context, {
    siteUrl,
    username,
    password,
    selectors: WX_AUTH_SELECTORS,
    logger: options.logger,
    humanizer: options.humanizer,
    diagnostics: options.diagnostics,
    loginTimeoutMs: 20_000,
  });
}
