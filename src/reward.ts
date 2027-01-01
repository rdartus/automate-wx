import type { BrowserContext, ElementHandle, Locator, Page } from "patchright";
import {
  SelectorNotFoundError,
  findFirstVisible,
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
  failedCount: number;
  url: string;
}

interface RewardsPageSnapshot {
  placeholderPresent: boolean;
  spinnerVisible: boolean;
  missionsHeadingVisible: boolean;
  totalMissionButtons: number;
  totalRedeemButtons: number;
  enabledRedeemButtons: number;
  totalRedeemedButtons: number;
  legacyButtonCount: number;
}

type RedeemOutcome = "claimed" | "failed" | "stalled";

async function inspectRewardsState(page: Page): Promise<RewardsPageSnapshot> {
  return page
    .evaluate(() => {
      const placeholderPresent = Boolean(
        document.querySelector("#loading-container-replacement"),
      );
      const spinners = Array.from(
        document.querySelectorAll(
          "main .MuiCircularProgress-root, #app .MuiCircularProgress-root",
        ),
      );
      const spinnerVisible = spinners.some((el) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== "hidden" &&
          style.display !== "none"
        );
      });

      const roots = Array.from(document.querySelectorAll("main, #app"));
      const uniqueRoots = roots.filter(
        (el, idx) => roots.findIndex((other) => other === el) === idx,
      );

      let missionsHeadingVisible = false;
      const seenButtons = new Set<HTMLButtonElement>();
      for (const root of uniqueRoots) {
        if (!missionsHeadingVisible) {
          const candidates = Array.from(
            root.querySelectorAll("h1, h2, h3, h4, h5, h6, div, span, p"),
          );
          missionsHeadingVisible = candidates.some((el) => {
            if (el.children.length > 0) {
              return false;
            }
            return /^mission rewards$/i.test((el.textContent || "").trim());
          });
        }
        for (const btn of Array.from(root.querySelectorAll("button"))) {
          seenButtons.add(btn);
        }
      }

      let totalRedeemButtons = 0;
      let enabledRedeemButtons = 0;
      let totalRedeemedButtons = 0;
      let claimButtonCount = 0;

      for (const btn of seenButtons) {
        const text = (btn.textContent || "").replace(/\s+/g, " ").trim();
        if (/^redeem$/i.test(text)) {
          totalRedeemButtons += 1;
          if (!btn.disabled) {
            enabledRedeemButtons += 1;
          }
        } else if (/^redeemed$/i.test(text)) {
          totalRedeemedButtons += 1;
        } else if (/^claim(?:\s+#?\d+)?$/i.test(text)) {
          claimButtonCount += 1;
        }
      }

      const legacyButtonCount = document.querySelectorAll(
        "#app div.mx-auto > div.flex div:nth-child(2) button",
      ).length;

      return {
        placeholderPresent,
        spinnerVisible,
        missionsHeadingVisible,
        totalMissionButtons:
          totalRedeemButtons + totalRedeemedButtons + claimButtonCount,
        totalRedeemButtons,
        enabledRedeemButtons,
        totalRedeemedButtons,
        legacyButtonCount,
      };
    })
    .catch(() => ({
      placeholderPresent: false,
      spinnerVisible: false,
      missionsHeadingVisible: false,
      totalMissionButtons: 0,
      totalRedeemButtons: 0,
      enabledRedeemButtons: 0,
      totalRedeemedButtons: 0,
      legacyButtonCount: 0,
    }));
}

async function waitForDailyRewardsReady(
  page: Page,
  logger?: StructuredLogger,
  timeoutMs = 15_000,
  pollIntervalMs = 150,
): Promise<{ ready: boolean } & RewardsPageSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let snapshot = await inspectRewardsState(page);

  while (Date.now() < deadline) {
    const isReady =
      !snapshot.placeholderPresent &&
      !snapshot.spinnerVisible &&
      (snapshot.missionsHeadingVisible ||
        snapshot.totalMissionButtons > 0 ||
        snapshot.legacyButtonCount > 0);
    if (isReady) {
      await page.waitForTimeout(150);
      snapshot = await inspectRewardsState(page);
      return { ready: true, ...snapshot };
    }
    await page.waitForTimeout(pollIntervalMs);
    snapshot = await inspectRewardsState(page);
  }

  logger?.warn(
    "CHECKOUT_LOAD_TIMEOUT",
    "Timed out waiting for daily rewards UI to finish loading",
    {
      url: page.url(),
      data: {
        placeholder_present: snapshot.placeholderPresent,
        spinner_visible: snapshot.spinnerVisible,
        missions_heading_visible: snapshot.missionsHeadingVisible,
        total_mission_buttons: snapshot.totalMissionButtons,
        legacy_button_count: snapshot.legacyButtonCount,
      },
    },
  );
  return { ready: false, ...snapshot };
}

async function resolveActiveRewardsLocator(page: Page): Promise<Locator> {
  const baseButtons = page.locator(WX_REWARD_SELECTORS.activeRewardButtonCss);
  const candidates: Locator[] = [
    baseButtons.filter({ hasText: /^\s*redeem\s*$/i }),
    baseButtons.filter({ hasText: /^\s*claim(?:\s+#?\d+)?\s*$/i }),
    page.locator(WX_REWARD_SELECTORS.legacyActiveRewardButtonCss),
  ];
  for (const candidate of candidates) {
    const count = await candidate.count().catch(() => 0);
    if (count > 0) {
      return candidate;
    }
  }
  return candidates[0];
}

async function hasFailedMissionAlert(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const alerts = Array.from(document.querySelectorAll('[role="alert"]'));
      return alerts.some((el) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        const visible =
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== "hidden" &&
          style.display !== "none";
        return (
          visible &&
          /failed to complete mission/i.test(el.textContent || "")
        );
      });
    })
    .catch(() => false);
}

async function waitForRedeemOutcome(
  page: Page,
  buttonHandle: ElementHandle<Element> | null,
  rewardsLocator: Locator,
  previousCount: number,
  isRedeemButton: boolean,
  timeoutMs = 8_000,
  pollIntervalMs = 100,
): Promise<RedeemOutcome> {
  const deadline = Date.now() + timeoutMs;
  let sawDisabled = false;
  let lastState: { detached: boolean; disabled: boolean; text: string } | null =
    null;

  while (Date.now() < deadline) {
    if (buttonHandle) {
      try {
        lastState = await buttonHandle.evaluate((el) => ({
          detached: !el.isConnected,
          disabled:
            el instanceof HTMLButtonElement
              ? el.disabled
              : el.hasAttribute("disabled"),
          text: (el.textContent || "").replace(/\s+/g, " ").trim(),
        }));
      } catch {
        lastState = { detached: true, disabled: true, text: "" };
      }

      if (isRedeemButton) {
        if (lastState.detached || /^redeemed$/i.test(lastState.text)) {
          return "claimed";
        }
        if (lastState.disabled) {
          sawDisabled = true;
        } else {
          if (sawDisabled) {
            return "failed";
          }
          if (await hasFailedMissionAlert(page)) {
            return "failed";
          }
        }
      } else {
        if (lastState.detached || lastState.disabled) {
          return "claimed";
        }
        const currentCount = await rewardsLocator
          .count()
          .catch(() => previousCount);
        if (currentCount < previousCount) {
          return "claimed";
        }
      }
    } else {
      const currentCount = await rewardsLocator
        .count()
        .catch(() => previousCount);
      if (currentCount < previousCount) {
        return "claimed";
      }
    }

    await page.waitForTimeout(pollIntervalMs);
  }

  const finalCount = await rewardsLocator.count().catch(() => previousCount);
  if (isRedeemButton) {
    if (lastState && !lastState.detached && !lastState.disabled) {
      return "failed";
    }
    if (
      lastState &&
      !lastState.detached &&
      lastState.disabled &&
      !(await hasFailedMissionAlert(page)) &&
      finalCount < previousCount
    ) {
      return "claimed";
    }
    return "stalled";
  }

  return finalCount < previousCount ? "claimed" : "stalled";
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

  let found: Awaited<ReturnType<typeof findFirstVisible>> | null = null;
  try {
    found = await findFirstVisible(page, WX_REWARD_SELECTORS.checkinButton, {
      timeoutMs: 3_000,
    });
  } catch (error) {
    if (!(error instanceof SelectorNotFoundError)) {
      throw error;
    }
  }
  if (!found) {
    logger?.info("CHECKIN_SKIP", "Already checked in", { url: page.url() });
    return { checkedIn: false, alreadyDone: true };
  }

  if (dryRun) {
    logger?.info("CHECKIN_DRY_RUN", "Dry-run enabled — skipping check-in click", {
      url: page.url(),
      data: { matched_selector: found.selectorText },
    });
    return { checkedIn: false, alreadyDone: false };
  }

  if (humanizer) {
    await humanizer.click(page, found.locator);
  } else {
    await found.locator.click();
  }
  await found.locator.waitFor({ state: "hidden", timeout: 2_000 }).catch(() => undefined);
  logger?.info("CHECKIN_DONE", "Daily check-in completed", {
    url: page.url(),
    data: { matched_selector: found.selectorText },
  });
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

  const beforeSnapshot = await waitForDailyRewardsReady(page, logger);
  if (
    !beforeSnapshot.missionsHeadingVisible &&
    beforeSnapshot.totalMissionButtons === 0 &&
    beforeSnapshot.legacyButtonCount === 0
  ) {
    const artifacts = options.diagnostics
      ? await options.diagnostics
          .captureBundle(page, "checkout_ui_missing")
          .catch(() => undefined)
      : undefined;
    logger?.warn(
      "CHECKOUT_UI_MISSING",
      "Daily rewards UI did not render missions heading or reward buttons",
      {
        url: page.url(),
        ...(artifacts ? { artifacts } : {}),
        data: {
          ready: beforeSnapshot.ready,
          placeholder_present: beforeSnapshot.placeholderPresent,
          spinner_visible: beforeSnapshot.spinnerVisible,
        },
      },
    );
  }

  const rewards = await resolveActiveRewardsLocator(page);
  let claimedCount = 0;
  let failedCount = 0;
  let skipIndex = 0;

  while (claimedCount + failedCount < MAX_REWARDS_PER_CHECKOUT) {
    const remaining = await rewards.count();
    if (remaining <= skipIndex) {
      break;
    }

    if (dryRun) {
      logger?.info(
        "CHECKOUT_DRY_RUN",
        `Dry-run enabled — ${remaining} reward(s) available`,
        {
          url: page.url(),
          data: {
            available_count: remaining,
            total_redeem_buttons: beforeSnapshot.totalRedeemButtons,
            total_redeemed_buttons: beforeSnapshot.totalRedeemedButtons,
          },
        },
      );
      return { claimedCount: 0, failedCount: 0, url: targetUrl };
    }

    const nextButton = rewards.nth(skipIndex);
    const visible = await nextButton.isVisible().catch(() => false);
    if (!visible) {
      skipIndex += 1;
      continue;
    }

    const initialText = (
      (await nextButton.textContent().catch(() => "")) ?? ""
    )
      .replace(/\s+/g, " ")
      .trim();
    const isRedeemButton = /^redeem$/i.test(initialText);
    const buttonHandle = await nextButton.elementHandle().catch(() => null);

    let outcome: RedeemOutcome;
    try {
      if (humanizer) {
        await humanizer.click(page, nextButton);
      } else {
        await nextButton.click();
      }
      outcome = await waitForRedeemOutcome(
        page,
        buttonHandle,
        rewards,
        remaining,
        isRedeemButton,
      );
    } finally {
      await buttonHandle?.dispose().catch(() => undefined);
    }

    if (outcome === "claimed") {
      claimedCount += 1;
      if (humanizer && (await rewards.count().catch(() => 0)) > skipIndex) {
        await humanizer.delay(250, 600);
      }
    } else if (outcome === "failed") {
      failedCount += 1;
      skipIndex += 1;
      logger?.warn(
        "CHECKOUT_REDEEM_FAILED",
        "Reward redeem did not complete — skipping button",
        {
          url: page.url(),
          data: {
            button_text: initialText,
            claimed: claimedCount,
            failed: failedCount,
          },
        },
      );
    } else {
      logger?.warn(
        "CHECKOUT_STALLED",
        "Reward button state did not settle after click — stopping loop to prevent infinite retries",
        {
          url: page.url(),
          data: {
            before: remaining,
            claimed: claimedCount,
            failed: failedCount,
            button_text: initialText,
          },
        },
      );
      break;
    }
  }

  logger?.info("CHECKOUT_DONE", `Collected ${claimedCount} reward(s)`, {
    url: page.url(),
    data: {
      claimed_count: claimedCount,
      failed_count: failedCount,
      available_before: beforeSnapshot.enabledRedeemButtons,
      total_redeem_buttons: beforeSnapshot.totalRedeemButtons,
      total_redeemed_buttons: beforeSnapshot.totalRedeemedButtons,
    },
  });
  return { claimedCount, failedCount, url: targetUrl };
}
