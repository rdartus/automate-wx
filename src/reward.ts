import type { BrowserContext, Locator, Page } from "patchright";
import {
  isAnyVisible,
  resolveSelector,
  resolveSiteUrl,
  waitForDomStable,
  type DiagnosticsCollector,
  type HumanInterventionLoginConfig,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import { ensureWxLoggedIn, guardAgainstHumanChallenge } from "./auth.js";
import { WX_REWARD_SELECTORS } from "./wx/selectors.js";

const MAX_REWARDS_PER_CHECKOUT = 50;

export interface RewardRunOptions {
  logger?: StructuredLogger;
  humanizer?: Humanizer;
  dryRun?: boolean;
  context?: BrowserContext;
  diagnostics?: DiagnosticsCollector;
  humanIntervention?: HumanInterventionLoginConfig;
  saveCookiesFile?: string;
  cookieOwnerUid?: number;
  cookieOwnerGid?: number;
}

export interface CheckinResult {
  checkedIn: boolean;
  alreadyDone: boolean;
}

export interface CheckoutResult {
  claimedCount: number;
  url: string;
}

async function resolveActiveRewardsLocator(page: Page): Promise<Locator> {
  for (const spec of WX_REWARD_SELECTORS.activeRewardButtons) {
    const candidate = resolveSelector(page, spec);
    const count = await candidate.count().catch(() => 0);
    if (count > 0) {
      return candidate;
    }
  }
  return page.locator(WX_REWARD_SELECTORS.activeRewardButtonCss);
}

async function waitForCountDecrease(
  page: Page,
  locator: Locator,
  previousCount: number,
  timeoutMs = 4_000,
  pollIntervalMs = 100,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let current = previousCount;
  while (Date.now() < deadline) {
    current = await locator.count().catch(() => previousCount);
    if (current < previousCount) {
      return current;
    }
    await page.waitForTimeout(pollIntervalMs);
  }
  return await locator.count().catch(() => previousCount);
}

export async function checkin(
  page: Page,
  url: string,
  options: RewardRunOptions = {},
): Promise<CheckinResult> {
  const { logger, humanizer, dryRun = false, context } = options;

  await page.goto(url, { waitUntil: "domcontentloaded" });
  if (context) {
    await guardAgainstHumanChallenge(page, context, {
      logger,
      diagnostics: options.diagnostics,
      humanIntervention: options.humanIntervention,
      saveCookiesFile: options.saveCookiesFile,
      cookieOwnerUid: options.cookieOwnerUid,
      cookieOwnerGid: options.cookieOwnerGid,
      storeId: "wx",
    });
  }
  await ensureWxLoggedIn(page, { logger, throwOnFailure: true });
  await waitForDomStable(page, { logger });

  const buttonCheck = await isAnyVisible(
    page,
    WX_REWARD_SELECTORS.checkinButton,
    2_000,
  );
  if (!buttonCheck.visible) {
    logger?.info("CHECKIN_SKIP", "Already checked in", { url: page.url() });
    return { checkedIn: false, alreadyDone: true };
  }

  if (dryRun) {
    logger?.info("CHECKIN_DRY_RUN", "Dry-run enabled — skipping check-in click", {
      url: page.url(),
    });
    return { checkedIn: false, alreadyDone: false };
  }

  const gotIt = page.getByRole("button", { name: /^got it$/i }).first();
  if (humanizer) {
    await humanizer.click(page, gotIt);
  } else {
    await gotIt.click();
  }
  logger?.info("CHECKIN_DONE", "Daily check-in completed", { url: page.url() });
  return { checkedIn: true, alreadyDone: false };
}

export async function checkout(
  page: Page,
  siteUrl: string,
  options: RewardRunOptions = {},
): Promise<CheckoutResult> {
  const { logger, humanizer, dryRun = false, context } = options;
  const targetUrl = resolveSiteUrl(siteUrl, WX_REWARD_SELECTORS.dailyRewardsPath);

  logger?.info("CHECKOUT_NAV", "Opening daily rewards page", { url: targetUrl });
  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  if (context) {
    await guardAgainstHumanChallenge(page, context, {
      logger,
      diagnostics: options.diagnostics,
      humanIntervention: options.humanIntervention,
      saveCookiesFile: options.saveCookiesFile,
      cookieOwnerUid: options.cookieOwnerUid,
      cookieOwnerGid: options.cookieOwnerGid,
      storeId: "wx",
    });
  }
  await ensureWxLoggedIn(page, { logger, throwOnFailure: true });
  await waitForDomStable(page, { logger });

  const rewards = await resolveActiveRewardsLocator(page);
  let claimedCount = 0;

  while (claimedCount < MAX_REWARDS_PER_CHECKOUT) {
    const remaining = await rewards.count();
    if (remaining === 0) {
      break;
    }

    if (dryRun) {
      logger?.info(
        "CHECKOUT_DRY_RUN",
        `Dry-run enabled — ${remaining} reward(s) available`,
        { url: page.url(), data: { available_count: remaining } },
      );
      return { claimedCount: 0, url: targetUrl };
    }

    const nextButton = rewards.first();
    const visible = await nextButton.isVisible().catch(() => false);
    if (!visible) {
      break;
    }

    if (humanizer) {
      await humanizer.click(page, nextButton);
    } else {
      await nextButton.click();
    }
    claimedCount += 1;

    // Poll the live count rather than waiting on `rewards.first()` (which shifts
    // to the next active button as soon as the clicked button becomes disabled).
    const countAfter = await waitForCountDecrease(page, rewards, remaining);
    if (countAfter >= remaining) {
      logger?.warn(
        "CHECKOUT_STALLED",
        "Reward button count did not decrease after click — stopping loop to prevent infinite retries",
        {
          url: page.url(),
          data: { before: remaining, after: countAfter, claimed: claimedCount },
        },
      );
      break;
    }
  }

  logger?.info("CHECKOUT_DONE", `Collected ${claimedCount} reward(s)`, {
    url: page.url(),
    data: { claimed_count: claimedCount },
  });
  return { claimedCount, url: targetUrl };
}
