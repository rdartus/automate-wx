import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ThemesiaSiteAdapter,
  WxSiteAdapter,
  cleanThemesiaChapterTitle,
  cleanThemesiaTitle,
  normalizeThemesiaLanguage,
  orderChaptersChronologically,
  parseSiteAdapterChoice,
  resolveSiteAdapter,
} from "../src/sites/index.js";

describe("multi-site adapter registry", () => {
  it("resolves adapters automatically and respects explicit overrides", () => {
    assert.equal(
      resolveSiteAdapter("https://wx.example.com/novel/demo", {
        wxSiteUrl: "https://wx.example.com/",
      }).id,
      "wx",
    );
    assert.equal(
      resolveSiteAdapter("https://wx.example.com/novel/demo", {
        adapter: "wx",
      }).id,
      "wx",
    );
    assert.equal(
      resolveSiteAdapter("https://wx.example.com/novel/demo").id,
      "generic",
    );
    assert.equal(
      resolveSiteAdapter("https://lightnovelworld.net/novel/shadow-slave/").id,
      "themesia",
    );
    assert.equal(
      resolveSiteAdapter("https://some-other-novels.example/book/1").id,
      "generic",
    );
    assert.equal(
      resolveSiteAdapter("https://custom.example/book/1", { adapter: "themesia" }).id,
      "themesia",
    );
    assert.equal(
      resolveSiteAdapter("https://mirror.example/novel/abc", {
        wxSiteUrl: "https://mirror.example/",
      }).id,
      "wx",
    );
    assert.equal(parseSiteAdapterChoice("THEMESIA"), "themesia");
    assert.throws(() => parseSiteAdapterChoice("unknown-site"));
  });

  it("uses conservative pacing defaults on Themesia compared to WX", () => {
    const wx = new WxSiteAdapter();
    const th = new ThemesiaSiteAdapter();
    assert.equal(wx.capabilities.requiresAuth, true);
    assert.equal(wx.capabilities.supportsDailyUnlock, true);
    assert.equal(th.capabilities.requiresAuth, false);
    assert.equal(th.capabilities.supportsDailyUnlock, false);
    assert.equal(th.capabilities.conservativePacing, true);
    assert.ok(th.defaultPacing.chapterDelayMinMs >= 2_500);
    assert.ok(th.defaultPacing.chapterDelayMaxMs > th.defaultPacing.chapterDelayMinMs);
    assert.equal(th.defaultPacing.simulateReadingScroll, true);
  });
});

describe("Themesia pure parsing helpers", () => {
  it("cleans SEO titles and maps language labels", () => {
    assert.equal(
      cleanThemesiaTitle("Read Shadow Slave English Online Free - Light Novel world", "shadow-slave"),
      "Shadow Slave",
    );
    assert.equal(normalizeThemesiaLanguage("English", "fr"), "en");
    assert.equal(normalizeThemesiaLanguage("Français", "en"), "fr");
    assert.equal(normalizeThemesiaLanguage(undefined, "en"), "en");
  });

  it("cleans chapter titles and removes word-count placeholders", () => {
    assert.deepEqual(
      cleanThemesiaChapterTitle("Vol. 10 Ch. 3286", "A brief stalemate[ ... words ]", 1),
      {
        title: "Chapter 3286: A brief stalemate",
        volume: "Vol. 10",
        chapterNumber: 3286,
      },
    );
    assert.deepEqual(
      cleanThemesiaChapterTitle("Vol. 1 Ch. 1", "Chapter 1: Nightmare Begins", 1),
      {
        title: "Chapter 1: Nightmare Begins",
        volume: "Vol. 1",
        chapterNumber: 1,
      },
    );
  });

  it("deduplicates and reverses newest-first chapter lists chronologically", () => {
    const ordered = orderChaptersChronologically([
      { url: "https://example.com/ch-3", chapterNumber: 3 },
      { url: "https://example.com/ch-3", chapterNumber: 3 }, // duplicate
      { url: "https://example.com/ch-2", chapterNumber: 2 },
      { url: "https://example.com/ch-1", chapterNumber: 1 },
    ]);
    assert.deepEqual(
      ordered.map((c) => c.chapterNumber),
      [1, 2, 3],
    );
  });

  it("preserves prologues, interludes, and multi-volume numbering when reversing", () => {
    const ordered = orderChaptersChronologically([
      { url: "https://example.com/v2-c2", volume: "Vol. 2", chapterNumber: 2 },
      { url: "https://example.com/v2-c1", volume: "Vol. 2", chapterNumber: 1 },
      { url: "https://example.com/interlude", volume: "Vol. 1" },
      { url: "https://example.com/v1-c2", volume: "Vol. 1", chapterNumber: 2 },
      { url: "https://example.com/v1-c1", volume: "Vol. 1", chapterNumber: 1 },
      { url: "https://example.com/prologue", volume: "Vol. 1" },
    ]);
    assert.deepEqual(
      ordered.map((c) => c.url.split("/").pop()),
      ["prologue", "v1-c1", "v1-c2", "interlude", "v2-c1", "v2-c2"],
    );
  });
});
