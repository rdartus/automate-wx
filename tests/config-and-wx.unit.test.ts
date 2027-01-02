import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveSiteUrl } from "@rdartus/patchright-kit";
import {
  loadConfig,
  loadWxRuntimeConfig,
  parseEpubEngineType,
  resolveConfigCandidatePaths,
  resolveWxSiteUrl,
} from "../src/config.js";

describe("automate-wx config validation & runtime", () => {
  it("defaults wxDryRun to false, ebookEnabled to true, and parses eBook settings", () => {
    const defaults = loadWxRuntimeConfig({});
    assert.equal(defaults.wxDryRun, false);
    assert.equal(defaults.ebookEnabled, true);
    assert.equal(defaults.ebookEngine, "auto");
    assert.equal(defaults.ebookAdapter, "auto");
    assert.equal(defaults.ebookDir, "./ebooks");
    assert.equal(defaults.recycleEveryBooks, 10);
    assert.equal(defaults.browserMemoryRecycleRatio, 0.7);
    assert.equal(defaults.browserMemoryRecycleMb, undefined);
    assert.equal(defaults.ebookManifestFlushEvery, 10);
    assert.equal(defaults.runSummaryWebhookUrl, undefined);

    const custom = loadWxRuntimeConfig({
      DRY_RUN: "true",
      BROWSER_MEMORY_RECYCLE_RATIO: "0.8",
      BROWSER_MEMORY_RECYCLE_MB: "2048",
      EBOOK_ENABLED: "false",
      EBOOK_ENGINE: "native",
      EBOOK_ADAPTER: "themesia",
      EBOOK_DIR: "/data/ebooks",
      EBOOK_MAX_CHAPTERS_PER_RUN: "25",
      EBOOK_CHAPTER_DELAY_MIN: "500ms",
      EBOOK_CHAPTER_DELAY_MAX: "2s",
      EBOOK_MANIFEST_FLUSH_EVERY: "5",
      EBOOK_LANG: "fr",
      RUN_SUMMARY_WEBHOOK_URL: "https://hooks.example.com/notify",
    });
    assert.equal(custom.wxDryRun, true);
    assert.equal(custom.browserMemoryRecycleRatio, 0.8);
    assert.equal(custom.browserMemoryRecycleMb, 2048);
    assert.equal(custom.ebookEnabled, false);
    assert.equal(custom.ebookEngine, "native");
    assert.equal(custom.ebookAdapter, "themesia");
    assert.equal(custom.ebookDir, "/data/ebooks");
    assert.equal(custom.ebookMaxChaptersPerRun, 25);
    assert.equal(custom.ebookChapterDelayMinMs, 500);
    assert.equal(custom.ebookChapterDelayMaxMs, 2000);
    assert.equal(custom.ebookManifestFlushEvery, 5);
    assert.equal(custom.ebookLang, "fr");
    assert.equal(custom.runSummaryWebhookUrl, "https://hooks.example.com/notify");
    assert.equal(
      loadWxRuntimeConfig({ BROWSER_MEMORY_RECYCLE_RATIO: "0" }).browserMemoryRecycleRatio,
      0,
    );
    assert.throws(() =>
      loadWxRuntimeConfig({ BROWSER_MEMORY_RECYCLE_RATIO: "0.1" }),
    );
    assert.throws(() =>
      loadWxRuntimeConfig({ BROWSER_MEMORY_RECYCLE_RATIO: "1.2" }),
    );
    assert.throws(() =>
      loadWxRuntimeConfig({ BROWSER_MEMORY_RECYCLE_MB: "100" }),
    );
    assert.throws(() =>
      loadWxRuntimeConfig({ RUN_SUMMARY_WEBHOOK_URL: "ftp://invalid.example" }),
    );
  });

  it("supports minimal unlock/novels object schema and rejects raw string entries", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-cfg-novels-"));
    try {
      const cfgPath = path.join(tmpDir, "list.json");
      await writeFile(
        cfgPath,
        JSON.stringify({
          $schema: "./list.schema.json",
          unlock: ["https://wx.example.com/novel/daily-book"],
          novels: [
            {
              url: "https://wx.example.com/novel/completed-book",
              adapter: "wx",
              enabled: true,
              lang: "en",
            },
            {
              url: "https://lightnovelworld.net/novel/shadow-slave/",
              adapter: "themesia",
              startChapter: 1,
              endChapter: 5,
            },
          ],
        }),
        "utf8",
      );

      const loaded = await loadConfig([cfgPath]);
      assert.equal(loaded.unlock.length, 1);
      assert.equal(loaded.novels.length, 2);
      assert.equal(
        loaded.novels[0].url,
        "https://wx.example.com/novel/completed-book",
      );
      assert.equal(loaded.novels[0].adapter, "wx");
      assert.equal(loaded.novels[1].adapter, "themesia");
      assert.equal(loaded.novels[1].endChapter, 5);

      const stringEntryPath = path.join(tmpDir, "string-entry.json");
      await writeFile(
        stringEntryPath,
        JSON.stringify({
          novels: ["https://wx.example.com/novel/completed-book"],
        }),
        "utf8",
      );
      await assert.rejects(
        () => loadConfig([stringEntryPath]),
        /doit être un objet/,
      );

      const badRangePath = path.join(tmpDir, "bad-range.json");
      await writeFile(
        badRangePath,
        JSON.stringify({
          novels: [
            {
              url: "https://lightnovelworld.net/novel/shadow-slave/",
              startChapter: 10,
              endChapter: 5,
            },
          ],
        }),
        "utf8",
      );
      await assert.rejects(() => loadConfig([badRangePath]), /endChapter/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects deprecated keys (site, books, done, ebooks) with a clear migration error", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-cfg-legacy-"));
    try {
      for (const oldPayload of [
        { site: "https://wx.example.com/", books: [] },
        { books: ["https://wx.example.com/novel/a"] },
        { done: ["https://wx.example.com/novel/a"] },
        { ebooks: { enabled: true } },
      ]) {
        const legacyPath = path.join(tmpDir, "legacy.json");
        await writeFile(legacyPath, JSON.stringify(oldPayload), "utf8");
        await assert.rejects(
          () => loadConfig([legacyPath]),
          /clé\(s\) obsolète\(s\)/,
        );
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("infers WX root URL from env, unlock, or novels and returns undefined for external-only configs", () => {
    assert.equal(
      resolveWxSiteUrl(
        { unlock: [], novels: [{ url: "https://lightnovelworld.net/novel/shadow-slave/" }] },
        {},
      ),
      undefined,
    );
    assert.equal(
      resolveWxSiteUrl(
        { unlock: ["https://wx.example.com/novel/a"], novels: [] },
        {},
      ),
      "https://wx.example.com/",
    );
    assert.equal(
      resolveWxSiteUrl(
        { unlock: [], novels: [{ url: "https://wx.example.com/novel/b", adapter: "wx" }] },
        {},
      ),
      "https://wx.example.com/",
    );
    assert.equal(
      resolveWxSiteUrl(
        { unlock: [], novels: [{ url: "https://lightnovelworld.net/novel/shadow-slave/" }] },
        { WX_SITE_URL: "https://mirror.wx.example" },
      ),
      "https://mirror.wx.example/",
    );
  });

  it("validates EBOOK_ENGINE and prioritizes WX_CONFIG_FILE", async () => {
    assert.equal(parseEpubEngineType(undefined), "auto");
    assert.equal(parseEpubEngineType("PANDOC"), "pandoc");
    assert.equal(parseEpubEngineType("native"), "native");
    assert.throws(() => parseEpubEngineType("calibre"));

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-cfg-env-"));
    try {
      const validPath = path.join(tmpDir, "list.json");
      await writeFile(
        validPath,
        JSON.stringify({
          unlock: ["https://example.com/novel/a"],
        }),
        "utf8",
      );
      const candidates = resolveConfigCandidatePaths(undefined, { WX_CONFIG_FILE: validPath });
      assert.equal(candidates[0], validPath);

      const loaded = await loadConfig(undefined, { WX_CONFIG_FILE: validPath });
      assert.equal(loaded.unlock.length, 1);
      assert.equal(loaded.novels.length, 0);

      const badPath = path.join(tmpDir, "bad.json");
      await writeFile(
        badPath,
        JSON.stringify({ unlock: ["not-a-url"] }),
        "utf8",
      );
      await assert.rejects(() => loadConfig([badPath]), /n'est pas une URL valide/);

      // Rejects unknown root keys, unknown novel keys, bad booleans, and inverted delays
      const unknownRoot = path.join(tmpDir, "unknown-root.json");
      await writeFile(unknownRoot, JSON.stringify({ typoKey: [] }), "utf8");
      await assert.rejects(() => loadConfig([unknownRoot]), /inconnue/);

      const unknownNovelKey = path.join(tmpDir, "unknown-novel.json");
      await writeFile(
        unknownNovelKey,
        JSON.stringify({
          novels: [{ url: "https://example.com/n/1", endChaper: 5 }],
        }),
        "utf8",
      );
      await assert.rejects(() => loadConfig([unknownNovelKey]), /inconnue/);

      const badBool = path.join(tmpDir, "bad-bool.json");
      await writeFile(
        badBool,
        JSON.stringify({
          novels: [{ url: "https://example.com/n/1", enabled: "yes" }],
        }),
        "utf8",
      );
      await assert.rejects(() => loadConfig([badBool]), /booléen/);

      const badDelays = path.join(tmpDir, "bad-delays.json");
      await writeFile(
        badDelays,
        JSON.stringify({
          novels: [
            {
              url: "https://example.com/n/1",
              chapterDelayMinMs: 5000,
              chapterDelayMaxMs: 1000,
            },
          ],
        }),
        "utf8",
      );
      await assert.rejects(() => loadConfig([badDelays]), /chapterDelayMaxMs/);

      const badSelectorKey = path.join(tmpDir, "bad-selector.json");
      await writeFile(
        badSelectorKey,
        JSON.stringify({
          novels: [
            {
              url: "https://example.com/n/1",
              selectors: { contentt: ["div"] },
            },
          ],
        }),
        "utf8",
      );
      await assert.rejects(() => loadConfig([badSelectorKey]), /inconnue/);

      assert.equal(
        resolveSiteUrl("https://wx.example.com", "manage/subscriptions/daily-rewards"),
        "https://wx.example.com/manage/subscriptions/daily-rewards",
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
