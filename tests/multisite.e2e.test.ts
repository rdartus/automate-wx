import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DiagnosticsCollector,
  HumanInterventionRequiredError,
  StealthBrowserManager,
  StructuredLogger,
  createRunId,
} from "@rdartus/patchright-kit";
import {
  compileBookBySlug,
  inspectZipEntries,
  readZipEntryBuffer,
  scrapeBookToMarkdown,
  validateEpubBuffer,
} from "../src/ebook/index.js";

function startMultiSiteFixtureServer(): Promise<{ server: Server; baseUrl: string }> {
  const jpegBytes = Buffer.from(
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
    "base64",
  );

  let flaky522Hits = 0;
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    if (pathname === "/cover/shadow-slave.jpg") {
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.end(jpegBytes);
      return;
    }

    // 1. Themesia / LightNovelWorld novel fixture (newest-first .eplister)
    if (pathname === "/novel/shadow-slave/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en-US">
        <head>
          <meta charset="utf-8"/>
          <title>Read Shadow Slave English Online Free - Light Novel world</title>
          <meta property="og:site_name" content="Light Novel World"/>
          <meta property="og:title" content="Read Shadow Slave English Online Free - Light Novel world"/>
          <meta property="og:image" content="/cover/shadow-slave.jpg"/>
        </head>
        <body>
          <div class="sertoinfo">
            <h1 class="entry-title" itemprop="name">Shadow Slave</h1>
            <div class="sertoauth">
              <div class="serl"><span class="sername">Native Language</span><span class="serval">English</span></div>
              <div class="serl"><span class="sername">Released</span><span class="serval">2022</span></div>
              <div class="serl"><span class="sername">Author</span><span class="serval"><a href="/writer/guiltythree/" rel="tag">Guiltythree</a></span></div>
              <div class="serl"><span class="sername">Type</span><span class="serval"><a href="/type/web-novel/" rel="tag">Web Novel</a></span></div>
            </div>
            <div class="sertogenre">
              <a href="/genre/action/" rel="tag">Action</a>
              <a href="/genre/adventure/" rel="tag">Adventure</a>
              <a href="/genre/fantasy/" rel="tag">Fantasy</a>
            </div>
            <div class="sersys entry-content" itemprop="description">
              <h2 class="ai-optimize-6"><b>Synopsis</b></h2>
              <p class="ai-optimize-6">Growing up in poverty, Sunny never expected anything good from life.</p>
              <p class="ai-optimize-6">Chosen by the Nightmare Spell, he enters a perilous dream realm.</p>
            </div>
          </div>
          <div class="eplister eplisterfull">
            <ul>
              <li data-id="210"><a href="/shadow-slave-chapter-4/"><div class="epl-num">Vol. 1 Ch. 4</div><div class="epl-title">First Trial[ ... words ]</div></a></li>
              <li data-id="208"><a href="/shadow-slave-chapter-3/"><div class="epl-num">Vol. 1 Ch. 3</div><div class="epl-title">A Cold Night[ ... words ]</div></a></li>
              <li data-id="206"><a href="/shadow-slave-chapter-2/"><div class="epl-num">Vol. 1 Ch. 2</div><div class="epl-title">Slave Caravan</div></a></li>
              <li data-id="204"><a href="/shadow-slave-chapter-1/"><div class="epl-num">Vol. 1 Ch. 1</div><div class="epl-title">Nightmare Begins</div></a></li>
            </ul>
          </div>
        </body>
        </html>`);
      return;
    }

    const chMatch = /^\/shadow-slave-chapter-(\d+)\/$/.exec(pathname);
    if (chMatch) {
      const n = chMatch[1];
      const titles: Record<string, string> = {
        "1": "Nightmare Begins",
        "2": "Slave Caravan",
        "3": "A Cold Night",
        "4": "First Trial",
      };
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en">
        <head><title>Shadow Slave - Chapter ${n}</title></head>
        <body>
          <div class="epheader"><h1 class="entry-title">Chapter ${n}: ${titles[n]}</h1></div>
          <div class="epcontent entry-content">
            <div class="code-block">BUY NOW AD BANNER</div>
            <ins class="adsbygoogle">Google Ad Noise</ins>
            <p class="ai-optimize-6">Opening paragraph of Shadow Slave chapter ${n} with plenty of authentic webnovel narrative text to verify chronological ordering and clean EPUB output.</p>
            <p class="ai-optimize-6">Sunny checked his runes: <em>True Name</em> and &lt;Aspect: Shadow Slave&gt; shimmering in the dark for $0.</p>
            <div class="naveps"><a href="/prev">Prev</a><a href="/next">Next</a></div>
          </div>
        </body>
        </html>`);
      return;
    }

    // 2. Generic custom site fixture
    if (pathname === "/generic/star-tale") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html><head><title>Star Tale</title></head>
        <body>
          <h1>Star Tale</h1>
          <div class="book-author">Jane Writer</div>
          <ul class="toc-links">
            <li><a href="/generic/star-tale/ch-2">Episode 2</a></li>
            <li><a href="/generic/star-tale/ch-1">Episode 1</a></li>
          </ul>
        </body></html>`);
      return;
    }

    if (pathname === "/generic/star-tale/ch-1" || pathname === "/generic/star-tale/ch-2") {
      const ep = pathname.endsWith("ch-1") ? "1" : "2";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html><head><title>Episode ${ep}</title></head>
        <body>
          <h2 class="chapter-heading">Episode ${ep}: Stars</h2>
          <section class="reader-body">
            <p>Episode ${ep} content from a generic custom webnovel site with enough characters to validate the generic adapter cleanly.</p>
            <div class="junk-banner">Subscribe popup to strip</div>
          </section>
        </body></html>`);
      return;
    }

    // 3. Simulated Cloudflare interstitial route (persistent challenge, never resolves)
    if (pathname === "/cf-blocked/novel/test/") {
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
        <head><title>Just a moment...</title></head>
        <body>
          <div id="challenge-stage">
            <div class="cf-turnstile"></div>
            <p>Checking your browser before accessing the site.</p>
          </div>
        </body>
        </html>`);
      return;
    }

    // 4. Transient HTTP 522 on bookUrl that recovers on retry
    if (pathname === "/flaky-522/novel/shadow-slave/") {
      flaky522Hits += 1;
      if (flaky522Hits === 1) {
        res.writeHead(522, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><head><title>Connection timed out</title></head><body>522</body></html>");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en-US">
        <head><title>Shadow Slave</title></head>
        <body>
          <h1 class="entry-title">Shadow Slave</h1>
          <div class="eplister">
            <ul>
              <li><a href="/shadow-slave-chapter-1/"><div class="epl-num">Vol. 1 Ch. 1</div><div class="epl-title">Nightmare Begins</div></a></li>
            </ul>
          </div>
        </body>
        </html>`);
      return;
    }

    // 5. Chapter returning 403 interstitial that transitions to 200 content after simulated human clearance
    if (pathname === "/cf-resolved/novel/demo/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en-US">
        <head><title>CF Demo</title></head>
        <body>
          <h1 class="entry-title">CF Demo</h1>
          <div class="eplister">
            <ul>
              <li><a href="/cf-resolved/chapter-1/"><div class="epl-num">Vol. 1 Ch. 1</div><div class="epl-title">Nightmare Begins</div></a></li>
            </ul>
          </div>
        </body>
        </html>`);
      return;
    }

    if (pathname === "/cf-resolved/chapter-1/") {
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
        <head>
          <title>Just a moment...</title>
          <script>
            setTimeout(() => { window.location.href = "/shadow-slave-chapter-1/"; }, 400);
          </script>
        </head>
        <body>
          <div id="challenge-stage">
            <p>Checking your browser before accessing the site.</p>
          </div>
        </body>
        </html>`);
      return;
    }

    // 6. Turnstile checkbox challenge: clicking the checkbox inside the (local)
    // challenges.cloudflare.com iframe sets cf_clearance, then the interstitial
    // navigates to the real chapter. The iframe src attribute intentionally
    // contains "challenges.cloudflare.com" so the scraper's frameLocator
    // selector matches, while staying same-origin so document.cookie works.
    if (pathname === "/cf-click/novel/demo/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en-US">
        <head><title>CF Click Demo</title></head>
        <body>
          <h1 class="entry-title">CF Click Demo</h1>
          <div class="eplister">
            <ul>
              <li><a href="/cf-click/chapter-1/"><div class="epl-num">Vol. 1 Ch. 1</div><div class="epl-title">Nightmare Begins</div></a></li>
            </ul>
          </div>
        </body>
        </html>`);
      return;
    }

    if (pathname === "/cf-click/chapter-1/") {
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
        <head>
          <title>Just a moment...</title>
          <script>
            const timer = setInterval(() => {
              if (document.cookie.includes("cf_clearance=")) {
                clearInterval(timer);
                window.location.href = "/shadow-slave-chapter-1/";
              }
            }, 100);
          </script>
        </head>
        <body>
          <div id="challenge-stage">
            <p>Checking your browser before accessing the site.</p>
            <iframe src="/cf/challenges.cloudflare.com/turnstile" width="300" height="65"></iframe>
          </div>
        </body>
        </html>`);
      return;
    }

    if (pathname === "/cf/challenges.cloudflare.com/turnstile") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
        <body style="margin:0">
          <label><input type="checkbox" id="cf-checkbox" style="width:24px;height:24px"/> Verify you are human</label>
          <script>
            document.getElementById("cf-checkbox").addEventListener("click", () => {
              document.cookie = "cf_clearance=e2e-clearance; path=/";
            });
          </script>
        </body>
        </html>`);
      return;
    }

    // 7. Invisible challenge resolved IN PLACE (no navigation): the 403 document
    // already contains the chapter markup; after 600ms the challenge markers
    // disappear and the title becomes the real chapter title.
    if (pathname === "/cf-invisible/novel/demo/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en-US">
        <head><title>CF Invisible Demo</title></head>
        <body>
          <h1 class="entry-title">CF Invisible Demo</h1>
          <div class="eplister">
            <ul>
              <li><a href="/cf-invisible/chapter-1/"><div class="epl-num">Vol. 1 Ch. 1</div><div class="epl-title">Nightmare Begins</div></a></li>
            </ul>
          </div>
        </body>
        </html>`);
      return;
    }

    if (pathname === "/cf-invisible/chapter-1/") {
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en">
        <head>
          <title>Just a moment...</title>
          <script>
            setTimeout(() => {
              document.getElementById("challenge-stage")?.remove();
              document.title = "Shadow Slave - Chapter 1";
            }, 600);
          </script>
        </head>
        <body>
          <div id="challenge-stage">
            <p>Checking your browser before accessing the site.</p>
          </div>
          <div class="epheader"><h1 class="entry-title">Chapter 1: Nightmare Begins</h1></div>
          <div class="epcontent entry-content">
            <p class="ai-optimize-6">Opening paragraph of Shadow Slave chapter 1 with plenty of authentic webnovel narrative text to verify chronological ordering and clean EPUB output.</p>
            <p class="ai-optimize-6">Sunny checked his runes: <em>True Name</em> and &lt;Aspect: Shadow Slave&gt; shimmering in the dark for $0.</p>
          </div>
        </body>
        </html>`);
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("multi-site eBook E2E (Themesia, Generic, Cloudflare guard & Turnstile)", () => {
  let server: Server;
  let baseUrl: string;
  let tmpDir: string;
  let browserManager: StealthBrowserManager;

  before(async () => {
    ({ server, baseUrl } = await startMultiSiteFixtureServer());
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-multisite-e2e-"));
    browserManager = new StealthBrowserManager({
      profileDir: path.join(tmpDir, "profile"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
    });
  });

  after(async () => {
    await browserManager?.close();
    server?.close();
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("scrapes Themesia/LightNovelWorld fixture in chronological order, strips ads, and builds a valid EPUB3", async () => {
    const logger = new StructuredLogger({
      runId: createRunId(),
      artifactsDir: path.join(tmpDir, "artifacts"),
      logLevel: "info",
      writeToFile: false,
      stdout: () => undefined,
    });
    const { context, page } = await browserManager.launch();
    const ebooksDir = path.join(tmpDir, "ebooks");

    const scraped = await scrapeBookToMarkdown(page, context, {
      bookUrl: `${baseUrl}/novel/shadow-slave/`,
      ebooksDir,
      adapter: "themesia",
      startChapter: 1,
      endChapter: 3,
      chapterDelayMinMs: 0,
      chapterDelayMaxMs: 0,
      logger,
    });

    assert.equal(scraped.adapter, "themesia");
    assert.equal(scraped.slug, "shadow-slave");
    assert.equal(scraped.totalListed, 4);
    assert.equal(scraped.scrapedCount, 3);
    assert.equal(scraped.errorCount, 0);
    assert.ok(scraped.coverFile);

    const manifest = JSON.parse(await readFile(scraped.manifestPath, "utf8")) as {
      adapter: string;
      metadata: { title: string; author: string; tags: string[]; description: string; lang: string };
      chapters: Array<{ index: number; title: string; filename: string }>;
    };
    assert.equal(manifest.adapter, "themesia");
    assert.equal(manifest.metadata.title, "Shadow Slave");
    assert.equal(manifest.metadata.author, "Guiltythree");
    assert.equal(manifest.metadata.lang, "en");
    assert.deepEqual(manifest.metadata.tags, ["Action", "Adventure", "Fantasy"]);
    assert.ok(!manifest.metadata.description.includes("Synopsis"));
    assert.deepEqual(
      manifest.chapters.map((c) => c.index),
      [1, 2, 3],
    );

    const ch1Md = await readFile(path.join(scraped.bookDir, "chapters", manifest.chapters[0].filename), "utf8");
    assert.ok(ch1Md.includes("Opening paragraph of Shadow Slave chapter 1"));
    assert.ok(ch1Md.includes("\\<Aspect: Shadow Slave>"));
    assert.ok(!ch1Md.includes("BUY NOW AD BANNER"));
    assert.ok(!ch1Md.includes("Google Ad Noise"));
    assert.ok(!ch1Md.includes("Prev"));

    const built = await compileBookBySlug(ebooksDir, "shadow-slave", {
      engine: "native",
      logger,
    });
    assert.equal(built.chapterCount, 3);
    const epubBuf = await readFile(built.epubPath);
    assert.equal(validateEpubBuffer(epubBuf).valid, true);
    const entries = inspectZipEntries(epubBuf);
    const opf = readZipEntryBuffer(epubBuf, entries.find((e) => e.name === "OEBPS/content.opf")!).toString("utf8");
    const nav = readZipEntryBuffer(epubBuf, entries.find((e) => e.name === "OEBPS/nav.xhtml")!).toString("utf8");
    assert.ok(opf.includes("<dc:title>Shadow Slave</dc:title>"));
    assert.ok(opf.includes("<dc:creator>Guiltythree</dc:creator>"));
    assert.ok(opf.includes('<meta name="cover" content="cover-image"/>'));
    assert.ok(nav.indexOf("Chapter 1") < nav.indexOf("Chapter 2"));
    assert.ok(nav.indexOf("Chapter 2") < nav.indexOf("Chapter 3"));
  });

  it("scrapes a generic custom site with customSelectors and fails fast on Cloudflare interstitial", async () => {
    const runId = createRunId();
    const artifactsDir = path.join(tmpDir, "artifacts");
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      writeToFile: false,
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const { context, page } = await browserManager.launch();
    const ebooksDir = path.join(tmpDir, "ebooks");

    const generic = await scrapeBookToMarkdown(page, context, {
      bookUrl: `${baseUrl}/generic/star-tale`,
      ebooksDir,
      adapter: "generic",
      chapterDelayMinMs: 0,
      chapterDelayMaxMs: 0,
      customSelectors: {
        author: [".book-author"],
        chapterLinks: [".toc-links a"],
        reverseChapters: true,
        title: [".chapter-heading"],
        content: [".reader-body"],
        exclude: [".junk-banner"],
      },
      logger,
    });
    assert.equal(generic.adapter, "generic");
    assert.equal(generic.scrapedCount, 2);
    const built = await compileBookBySlug(ebooksDir, "star-tale", { engine: "native", logger });
    assert.equal(built.validation?.valid, true);

    // Cloudflare interstitial must fail fast with HumanInterventionRequiredError (no retry loop).
    // Bound the Turnstile auto-resolution window so "fail fast" stays fast: the persistent
    // challenge is declared unresolved after ~1.5s, then the guard escalates immediately.
    await assert.rejects(
      () =>
        scrapeBookToMarkdown(page, context, {
          bookUrl: `${baseUrl}/cf-blocked/novel/test/`,
          ebooksDir,
          adapter: "themesia",
          logger,
          diagnostics,
          humanIntervention: { enabled: false, timeoutMs: 0 },
          cloudflareTurnstile: { detectTimeoutMs: 500, resolveTimeoutMs: 1_500 },
        }),
      (err: unknown) => err instanceof HumanInterventionRequiredError,
    );
  });

  it("retries transient HTTP 522 on bookUrl and survives resolved 403 challenge interstitials", async () => {
    const runId = createRunId();
    const artifactsDir = path.join(tmpDir, "artifacts");
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      writeToFile: false,
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const { context, page } = await browserManager.launch();
    const ebooksDir = path.join(tmpDir, "ebooks");

    const retried522 = await scrapeBookToMarkdown(page, context, {
      bookUrl: `${baseUrl}/flaky-522/novel/shadow-slave/`,
      slugOverride: "shadow-slave-522",
      ebooksDir,
      adapter: "themesia",
      chapterDelayMinMs: 0,
      chapterDelayMaxMs: 0,
      logger,
      diagnostics,
      humanIntervention: { enabled: false, timeoutMs: 0 },
    });
    assert.equal(retried522.scrapedCount, 1);
    assert.equal(retried522.errorCount, 0);

    // The 403 interstitial self-resolves via redirect at t=400ms. The scraper must
    // neither reject the stale 403 response nor lose the chapter to an error entry.
    const resolved403 = await scrapeBookToMarkdown(page, context, {
      bookUrl: `${baseUrl}/cf-resolved/novel/demo/`,
      slugOverride: "cf-resolved-demo",
      ebooksDir,
      adapter: "themesia",
      chapterDelayMinMs: 0,
      chapterDelayMaxMs: 0,
      logger,
      diagnostics,
      humanIntervention: { enabled: true, timeoutMs: 15_000 },
      cloudflareTurnstile: { resolveTimeoutMs: 10_000 },
    });
    assert.equal(resolved403.scrapedCount, 1);
    assert.equal(resolved403.errorCount, 0);

    const manifest = JSON.parse(await readFile(resolved403.manifestPath, "utf8")) as {
      chapters: Array<{ index: number; status: string; filename: string; error?: string }>;
    };
    assert.equal(manifest.chapters.length, 1);
    assert.equal(manifest.chapters[0].status, "ok");
    const md = await readFile(
      path.join(resolved403.bookDir, "chapters", manifest.chapters[0].filename),
      "utf8",
    );
    assert.ok(md.includes("Opening paragraph of Shadow Slave chapter 1"));
  });

  it("automatically clicks the Turnstile checkbox and follows cf_clearance to the real chapter", async () => {
    const runId = createRunId();
    const artifactsDir = path.join(tmpDir, "artifacts");
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      writeToFile: false,
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const { context, page } = await browserManager.launch();
    const ebooksDir = path.join(tmpDir, "ebooks");

    // humanIntervention disabled on purpose: success must come from the automatic
    // Turnstile bypass (checkbox click -> cf_clearance), not a human fallback.
    const cleared = await scrapeBookToMarkdown(page, context, {
      bookUrl: `${baseUrl}/cf-click/novel/demo/`,
      slugOverride: "cf-click-demo",
      ebooksDir,
      adapter: "themesia",
      chapterDelayMinMs: 0,
      chapterDelayMaxMs: 0,
      logger,
      diagnostics,
      humanIntervention: { enabled: false, timeoutMs: 0 },
      cloudflareTurnstile: { resolveTimeoutMs: 15_000 },
    });
    assert.equal(cleared.scrapedCount, 1);
    assert.equal(cleared.errorCount, 0);

    const manifest = JSON.parse(await readFile(cleared.manifestPath, "utf8")) as {
      chapters: Array<{ status: string; filename: string }>;
    };
    assert.equal(manifest.chapters[0].status, "ok");
    const md = await readFile(
      path.join(cleared.bookDir, "chapters", manifest.chapters[0].filename),
      "utf8",
    );
    assert.ok(md.includes("Opening paragraph of Shadow Slave chapter 1"));
  });

  it("survives an invisible challenge resolved in place without navigation", async () => {
    const runId = createRunId();
    const artifactsDir = path.join(tmpDir, "artifacts");
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      writeToFile: false,
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const { context, page } = await browserManager.launch();
    const ebooksDir = path.join(tmpDir, "ebooks");

    const invisible = await scrapeBookToMarkdown(page, context, {
      bookUrl: `${baseUrl}/cf-invisible/novel/demo/`,
      slugOverride: "cf-invisible-demo",
      ebooksDir,
      adapter: "themesia",
      chapterDelayMinMs: 0,
      chapterDelayMaxMs: 0,
      logger,
      diagnostics,
      humanIntervention: { enabled: false, timeoutMs: 0 },
      cloudflareTurnstile: { resolveTimeoutMs: 10_000 },
    });
    assert.equal(invisible.scrapedCount, 1);
    assert.equal(invisible.errorCount, 0);
  });
});
