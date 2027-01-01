import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveTargetScrapeOptions, runEbookCli } from "../src/ebook-cli.js";
import { formatRunSummaryText, sendRunSummaryWebhook } from "../src/notify.js";
import { fetchValidatedImageBytes } from "../src/sites/assets.js";

describe("ebook-cli precedence and offline build", () => {
  it("applies strict precedence: CLI flags > list.json > env runtime", () => {
    const resolved = resolveTargetScrapeOptions(
      {
        url: "https://lightnovelworld.net/novel/demo/",
        adapter: "themesia",
        startChapter: 5,
        endChapter: 10,
        maxChapters: 20,
        chapterDelayMinMs: 2500,
        chapterDelayMaxMs: 5500,
        includeImages: false,
      },
      {
        adapter: "generic",
        startChapter: 1,
        endChapter: 3,
        maxChapters: 2,
        delayMinMs: 100,
        delayMaxMs: 300,
        includeImages: true,
      },
      {
        ebookAdapter: "auto",
        ebookMaxChaptersPerRun: 50,
        ebookChapterDelayMinMs: 900,
        ebookChapterDelayMaxMs: 1200,
        ebookIncludeImages: false,
      },
    );

    assert.equal(resolved.adapter, "generic");
    assert.equal(resolved.startChapter, 1);
    assert.equal(resolved.endChapter, 3);
    assert.equal(resolved.maxChapters, 2);
    assert.equal(resolved.chapterDelayMinMs, 100);
    assert.equal(resolved.chapterDelayMaxMs, 300);
    assert.equal(resolved.includeImages, true);

    const fallback = resolveTargetScrapeOptions(
      { url: "https://lightnovelworld.net/novel/demo/" },
      {},
      {
        ebookAdapter: "themesia",
        ebookMaxChaptersPerRun: 15,
        ebookChapterDelayMinMs: 900,
        ebookChapterDelayMaxMs: 1200,
        ebookIncludeImages: true,
      },
    );
    assert.equal(fallback.adapter, "themesia");
    assert.equal(fallback.maxChapters, 15);
    assert.equal(fallback.chapterDelayMinMs, 900);
    assert.equal(fallback.chapterDelayMaxMs, 1200);
    assert.equal(fallback.includeImages, true);
  });

  it("runs offline `build` command without launching Chrome", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-cli-build-"));
    try {
      const chDir = path.join(tmpDir, "books", "cli-demo", "chapters");
      await mkdir(chDir, { recursive: true });
      await writeFile(path.join(chDir, "0001.md"), "# Ch 1\n\nCLI build body.\n", "utf8");
      await writeFile(
        path.join(tmpDir, "books", "cli-demo", "manifest.json"),
        JSON.stringify({
          version: 1,
          slug: "cli-demo",
          sourceUrl: "https://example.com/cli-demo",
          metadata: { slug: "cli-demo", title: "CLI Demo", author: "A", lang: "en" },
          updatedAt: new Date().toISOString(),
          chapters: [{ index: 1, slug: "c1", url: "https://example.com/1", title: "Ch 1", filename: "0001.md", status: "ok" }],
        }),
        "utf8",
      );

      await runEbookCli([
        "build",
        "--slug",
        "cli-demo",
        "--engine",
        "native",
        "--output",
        tmpDir,
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("run summary webhook", () => {
  it("formats and delivers JSON summary webhook and swallows HTTP errors", async () => {
    let receivedBody = "";
    let statusCode = 200;
    const server: Server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        receivedBody = body;
        res.writeHead(statusCode);
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;

    try {
      const payload = {
        version: "1.3.0",
        dryRun: false,
        durationMs: 12_345,
        unlockedTotal: 4,
        chaptersScrapedTotal: 10,
        epubsBuilt: 1,
        bookErrors: [],
        ebookErrors: [],
      };
      assert.ok(formatRunSummaryText(payload).includes("unlocked: 4, scraped: 10, epubs: 1, errors: 0"));
      const ok = await sendRunSummaryWebhook(url, payload);
      assert.equal(ok, true);
      const parsed = JSON.parse(receivedBody) as { content: string; summary: typeof payload };
      assert.equal(parsed.summary.unlockedTotal, 4);
      assert.ok(parsed.content.includes("automate-wx v1.3.0"));

      statusCode = 500;
      const fail = await sendRunSummaryWebhook(url, payload);
      assert.equal(fail, false);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });

  it("sends native ntfy headers and Markdown body for ntfy webhook URLs", async () => {
    let lastHeaders: http.IncomingHttpHeaders = {};
    let lastBody = "";
    const server: Server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        lastHeaders = req.headers;
        lastBody = body;
        res.writeHead(200);
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/automate-wx?auth=test`;

    try {
      const okPayload = {
        version: "1.3.3",
        dryRun: false,
        durationMs: 724_093,
        unlockedTotal: 0,
        chaptersScrapedTotal: 5,
        epubsBuilt: 1,
        bookErrors: [],
        ebookErrors: [],
      };
      assert.equal(await sendRunSummaryWebhook(url, okPayload), true);
      assert.ok(String(lastHeaders["content-type"]).startsWith("text/plain"));
      assert.equal(lastHeaders.title, "automate-wx v1.3.3 - OK");
      assert.equal(lastHeaders.priority, "default");
      assert.equal(lastHeaders.tags, "white_check_mark,books");
      assert.equal(lastHeaders.markdown, "yes");
      assert.ok(lastBody.includes("**Durée** : 12m 4s"));
      assert.ok(lastBody.includes("EPUBs : **1**"));
      assert.ok(!lastBody.startsWith("{"));

      const warnPayload = {
        ...okPayload,
        ebookErrors: [
          {
            url: "https://lightnovelworld.net/novel/shadow-slave/?__cf_chl_rt_tk=" + "a".repeat(120),
            message: "HTTP 403",
          },
        ],
      };
      assert.equal(await sendRunSummaryWebhook(url, warnPayload), true);
      assert.equal(lastHeaders.title, "automate-wx v1.3.3 - WARN (1 erreur)");
      assert.equal(lastHeaders.priority, "high");
      assert.equal(lastHeaders.tags, "warning,books");
      assert.ok(lastBody.includes("**Erreurs :**"));
      assert.ok(lastBody.includes("HTTP 403"));
      assert.ok(!lastBody.includes("__cf_chl_rt_tk"));
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });
});

describe("fetchValidatedImageBytes guards", () => {
  it("rejects non-HTTP protocols and oversized images", async () => {
    const fakePage = {
      url: () => "https://example.com/novel",
      context: () => ({
        request: {
          get: async () => ({
            ok: () => true,
            headers: () => ({ "content-length": "9999", "content-type": "image/jpeg" }),
            body: async () => Buffer.alloc(100),
          }),
        },
      }),
    } as unknown as Parameters<typeof fetchValidatedImageBytes>[0];

    await assert.rejects(
      () => fetchValidatedImageBytes(fakePage, "file:///etc/passwd"),
      /Unsupported image URL protocol/,
    );
    await assert.rejects(
      () => fetchValidatedImageBytes(fakePage, "https://example.com/big.jpg", { maxBytes: 1024 }),
      /Image too large/,
    );
  });
});

