import { type Page } from "patchright";
import {
  isAnyVisible,
  resolveSiteUrl,
  waitForDomStable,
  type Humanizer,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import { ensureWxLoggedIn } from "./auth.js";
import { WX_REWARD_SELECTORS } from "./wx/selectors.js";

const MAX_REWARDS_PER_CHECKOUT = 50;

export interface RewardRunOptions {
  logger?: StructuredLogger;
  humanizer?: Humanizer;
  dryRun?: boolean;
}

export interface CheckinResult {
  checkedIn: boolean;
  alreadyDone: boolean;
}

export interface CheckoutResult {
  claimedCount: number;
  url: string;
}

export async function checkin(
  page: Page,
  url: string,
  options: RewardRunOptions = {},
): Promise<CheckinResult> {
  const { logger, humanizer, dryRun = false } = options;

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await ensureWxLoggedIn(page, { logger });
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
  const { logger, humanizer, dryRun = false } = options;
  const targetUrl = resolveSiteUrl(siteUrl, WX_REWARD_SELECTORS.dailyRewardsPath);

  logger?.info("CHECKOUT_NAV", "Opening daily rewards page", { url: targetUrl });
  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  await ensureWxLoggedIn(page, { logger });
  await waitForDomStable(page, { logger });

  const rewards = page.locator(WX_REWARD_SELECTORS.activeRewardButtonCss);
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

    // Wait briefly for the claimed button to disable or disappear so we never re-click it
    await nextButton
      .waitFor({ state: "hidden", timeout: 4_000 })
      .catch(() => page.waitForTimeout(450));

    const countAfter = await rewards.count();
    if (countAfter >= remaining) {
      // Wait one more moment in case the UI disables the button asynchronously
      await page.waitForTimeout(450);
      const countRetry = await rewards.count();
      if (countRetry >= remaining) {
        logger?.warn(
          "CHECKOUT_STALLED",
          "Reward button count did not decrease after click — stopping loop to prevent infinite retries",
          {
            url: page.url(),
            data: { before: remaining, after: countRetry, claimed: claimedCount },
          },
        );
        break;
      }
    }
  }

  logger?.info("CHECKOUT_DONE", `Collected ${claimedCount} reward(s)`, {
    url: page.url(),
    data: { claimed_count: claimedCount },
  });
  return { claimedCount, url: targetUrl };
}
