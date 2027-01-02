import type { SelectorChain } from "@rdartus/patchright-kit";

export const WX_REWARD_SELECTORS = {
  checkinButton: [
    { css: ".streaks-dialog button.streaks-action-button" },
    { css: '[role="dialog"] button:has-text("Continue Reading")' },
    { role: "button", name: "^got\\s+it$" },
  ] as SelectorChain,
  dailyRewardsPath: "manage/subscriptions/daily-rewards",
  missionsHeading: [{ text: "Mission rewards" }] as SelectorChain,
  loadingIndicatorsCss:
    "#loading-container-replacement, main .MuiCircularProgress-root, #app .MuiCircularProgress-root",
  activeRewardButtonCss: "main button:not(:disabled), #app button:not(:disabled)",
  legacyActiveRewardButtonCss:
    "#app div.mx-auto > div.flex div:nth-child(2) button:not(:disabled)",
} as const;

export const WX_BOOK_SELECTORS = {
  statusTextsCss: "div span[role='status'] ~ span div[class*=text]",
  statusQuotaCss: "div span[role='status']",
  statusValueCss:
    "[data-testid='status-text'], div span[role='status'] ~ span div[class*=text]",
  chaptersTab: [
    { role: "tab", name: "^chapters$" },
    { role: "tab", name: "chapters" },
  ] as SelectorChain,
  volumeHeadersCss: "#novel-tabs h3, div[role='tabpanel']:not(.visibility-hidden) h3",
  chapterLinks: [
    { css: 'div[role="tabpanel"]:not(.visibility-hidden) div[role="region"] a[href]' },
    { css: 'div[role="tabpanel"] div[role="region"] a[href]' },
    { css: 'div[role="tabpanel"]:not(.visibility-hidden) div:has(> h3) a[href]' },
    { css: 'div[role="tabpanel"] div:has(> h3) a[href]' },
    { css: 'div[role="tabpanel"]:not(.visibility-hidden) a[href*="chapter"]:not([data-testid="chapter-number"])' },
  ] as SelectorChain,
  title: [
    { css: "h1" },
    { css: 'meta[property="og:title"]' },
  ] as SelectorChain,
  authorCss: [
    'meta[name="author"]',
    'a[href*="/author/"]',
    '[class*="author"]',
  ],
  cover: [
    { css: 'img[src*="/covers/"]' },
    { css: 'meta[property="og:image"]' },
  ] as SelectorChain,
} as const;

export const WX_CHAPTER_SELECTORS = {
  content: [
    { css: "div.prose" },
    { css: "#chapter-content" },
    { css: "article .chapter-content" },
    { css: "main article" },
  ] as SelectorChain,
  title: [
    { css: 'h4[data-testid="heading"] [data-testid="title"]' },
    { css: 'h4[data-testid="heading"]' },
    { css: '[data-testid="heading"] [data-testid="title"]' },
    { css: '[class*="chapter-title"]' },
    { css: "h1" },
    { css: "h2" },
    { css: "h4" },
  ] as SelectorChain,
  paywallIndicators: [
    { testId: "lock-icon" },
    { text: "Time Until Free Chapter" },
    { text: "Commenting is disabled until the chapter is unlocked" },
    { text: "Unlock Chapter" },
    { text: "Subscribe to VIP" },
    { text: "Advance Chapters" },
    { text: "Buy with Karma" },
    { css: "div[title='wait']" },
  ] as SelectorChain,
  unavailableIndicators: [
    { text: "Content not available" },
    { text: "currently unavailable" },
    { text: "This content is no longer available" },
  ] as SelectorChain,
  readFreeButton: [
    { role: "button", name: "^read\\s+for\\s+free$" },
  ] as SelectorChain,
} as const;
