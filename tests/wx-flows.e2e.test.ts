import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  SecretValue,
  StealthBrowserManager,
  StructuredLogger,
  createRunId,
} from "@rdartus/patchright-kit";
import { login } from "../src/auth.js";
import { goBook } from "../src/book.js";
import {
  compileBookBySlug,
  inspectZipEntries,
  readZipEntryBuffer,
  scrapeBookToMarkdown,
  validateEpubBuffer,
} from "../src/ebook/index.js";
import { htmlToMarkdown } from "../src/markdown/htmlToMarkdown.js";
import { checkin, checkout } from "../src/reward.js";

const TEST_USER = "wx_tester";
const TEST_PASS = "wx_secret_pass_123!";
const SESSION_COOKIE = "wx_session=authenticated_ok";

function startFixtureServer(state: {
  checkedIn: boolean;
  rewardsRemaining: number;
  openedChapters: string[];
  chapterRequests: Record<string, number>;
}): Promise<{ server: Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;
    const isAuthed = (req.headers.cookie ?? "").includes(SESSION_COOKIE);

    if (req.method === "POST" && pathname === "/api/login") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (params.get("username") === TEST_USER && params.get("password") === TEST_PASS) {
          res.writeHead(302, {
            Location: "/",
            "Set-Cookie": `${SESSION_COOKIE}; Path=/; HttpOnly`,
          });
          res.end();
        } else {
          res.writeHead(401);
          res.end("Invalid credentials");
        }
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/checkin") {
      state.checkedIn = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && pathname === "/api/claim-reward") {
      if (state.rewardsRemaining > 0) {
        state.rewardsRemaining -= 1;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ remaining: state.rewardsRemaining }));
      return;
    }

    if (pathname === "/images/covers/scrape-novel.png" || pathname === "/images/covers/demo-novel.png") {
      // Minimal valid 1x1 PNG
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(png);
      return;
    }

    const headerHtml = isAuthed
      ? `<header><button type="button">VIP</button><button type="button">Profile</button><span>Log out</span></header>`
      : `<header><button type="button" onclick="document.getElementById('login-box').style.display='block'">Log in</button></header>
         <form id="login-box" style="display:none" method="POST" action="/api/login">
           <input id="Username" name="username" type="text" />
           <input id="Password" name="password" type="password" />
           <button value="login" type="submit">Sign in</button>
         </form>`;

    const wrap = (title: string, body: string): string => `<!doctype html>
      <html lang="en">
      <head>
        <meta charset="utf-8"/>
        <meta property="og:title" content="${title} - WX"/>
        <meta property="og:description" content="A great adventure novel."/>
        <title>${title}</title>
      </head>
      <body>${headerHtml}${body}</body>
      </html>`;

    if (pathname === "/") {
      const checkinBtn = state.checkedIn
        ? ""
        : `<button type="button" onclick="fetch('/api/checkin',{method:'POST'}).then(()=>this.remove())">Got it</button>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(wrap("Home", `<main><h1>Home</h1>${checkinBtn}</main>`));
      return;
    }

    if (pathname === "/manage/subscriptions/daily-rewards") {
      const buttons = Array.from({ length: state.rewardsRemaining }, (_, i) =>
        `<button type="button" onclick="fetch('/api/claim-reward',{method:'POST'}).then(()=>this.disabled=true)">Claim #${i + 1}</button>`,
      ).join("");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        wrap(
          "Daily Rewards",
          `<div id="app"><div class="mx-auto"><div class="flex"><div>Header</div><div>${buttons}</div></div></div></div>`,
        ),
      );
      return;
    }

    if (pathname === "/novel/free-novel") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        wrap(
          "Free Novel",
          `<main><h1>Free Novel</h1><div><span role="status"></span><span><div class="text-sm">Free for all chapters</div></span></div></main>`,
        ),
      );
      return;
    }

    if (pathname === "/novel/demo-novel") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        wrap(
          "Demo Novel",
          `<main>
            <h1>Demo Novel</h1>
            <a href="/author/dao-writer">Dao Writer</a>
            <img src="/images/covers/demo-novel.png" alt="Cover"/>
            <div><span role="status"></span><span><div class="text-sm">2 free chapters</div><div class="text-sm">23:00:00</div></span></div>
            <div id="novel-tabs">
              <button role="tab" type="button" onclick="document.getElementById('chapters-panel').style.display='block'">Chapters</button>
              <div id="chapters-panel" role="tabpanel" style="display:none">
                <!-- Volume 1 ALREADY OPEN by default (must NOT be toggled closed!) -->
                <button type="button" aria-expanded="true" onclick="const r=this.nextElementSibling; const exp=this.getAttribute('aria-expanded')==='true'; this.setAttribute('aria-expanded',String(!exp)); r.style.display=exp?'none':'block';">
                  <h3>Volume 1</h3>
                </button>
                <div role="region" style="display:block">
                  <a href="/novel/demo-novel/chapter-1"><span>Chapter 1: Awakening</span><span>Owned</span></a>
                  <a href="/novel/demo-novel/chapter-2"><span>Chapter 2: The Blade</span><div title="wait">Wait</div></a>
                </div>
                <!-- Volume 2 COLLAPSED by default (MUST be opened!) -->
                <button type="button" aria-expanded="false" onclick="const r=this.nextElementSibling; const exp=this.getAttribute('aria-expanded')==='true'; this.setAttribute('aria-expanded',String(!exp)); r.style.display=exp?'none':'block';">
                  <h3>Volume 2</h3>
                </button>
                <div role="region" style="display:none">
                  <a href="/novel/demo-novel/chapter-3"><span>Chapter 3: Locked</span><div title="wait">Wait</div></a>
                </div>
              </div>
            </div>
          </main>`,
        ),
      );
      return;
    }

    if (pathname === "/novel/scrape-novel") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        wrap(
          "Scrape Novel",
          `<main>
            <h1>Scrape Novel</h1>
            <a href="/author/lin-fan">Lin Fan</a>
            <img src="/images/covers/scrape-novel.png" alt="Cover"/>
            <div><span role="status"></span><span><div class="text-sm">Free for all chapters</div></span></div>
            <div id="novel-tabs">
              <button role="tab" type="button" onclick="document.getElementById('chapters-panel').style.display='block'">Chapters</button>
              <div id="chapters-panel" role="tabpanel" style="display:none">
                <button type="button" aria-expanded="true" onclick="return false;"><h3>Book 1</h3></button>
                <div role="region" style="display:block">
                  <a href="/novel/scrape-novel/chapter-1"><span>Chapter 1: First Step</span><span>Owned</span></a>
                  <a href="/novel/scrape-novel/chapter-2"><span>Chapter 2: System Screen</span><span>Owned</span></a>
                  <a href="/novel/scrape-novel/chapter-3"><span>Chapter 3: Paywall</span><span>Owned</span></a>
                </div>
              </div>
            </div>
          </main>`,
        ),
      );
      return;
    }

    if (pathname.startsWith("/novel/") && pathname.includes("/chapter-")) {
      state.openedChapters.push(pathname);
      state.chapterRequests[pathname] = (state.chapterRequests[pathname] ?? 0) + 1;

      if (pathname === "/novel/scrape-novel/chapter-3") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          wrap(
            "Chapter 3: Paywall",
            `<main><h1>Chapter 3: Paywall</h1><div class="prose"><p>Short preview only.</p><div title="wait">Unlock Chapter</div></div></main>`,
          ),
        );
        return;
      }

      const num = pathname.endsWith("chapter-1") ? "1" : "2";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        wrap(
          `Chapter ${num}`,
          `<main>
            <h1>Chapter ${num}: Title</h1>
            <div class="prose">
              <script>window.__evil = true;</script>
              <div style="display:none">Hidden anti-scrape trap</div>
              <span class="sr-only">Screen reader decoy</span>
              <p>This is chapter ${num} with enough readable prose to pass validation and verify clean <span style="font-weight:bold">bold</span> and <em>italic</em> rendering across the entire &lt;System&gt; screen for $50.<sup id="footnote-ref-1"><a href="#footnote-1">1</a></sup></p>
              <p>A second paragraph follows with a hard break<br/>right here so EPUB formatting stays crisp and faithful for every reader.</p>
              <div id="footnote-1"><a href="#footnote-ref-1">↑</a> 1. Translator note for chapter ${num}.</div>
            </div>
          </main>`,
        ),
      );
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

describe("automate-wx E2E flows (real Chrome Patchright)", () => {
  const state = {
    checkedIn: false,
    rewardsRemaining: 3,
    openedChapters: [] as string[],
    chapterRequests: {} as Record<string, number>,
  };
  let server: Server;
  let baseUrl: string;
  let tmpDir: string;
  let browserManager: StealthBrowserManager;

  before(async () => {
    ({ server, baseUrl } = await startFixtureServer(state));
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-e2e-"));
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

  it("logs in, checks in, claims 3 rewards without timeout, opens books smartly, scrapes with resume & paywall guard, and builds EPUB3", async () => {
    const logger = new StructuredLogger({
      runId: createRunId(),
      artifactsDir: path.join(tmpDir, "artifacts"),
      logLevel: "info",
      writeToFile: false,
      stdout: () => undefined,
    });

    const { context, page } = await browserManager.launch();

    // 1. Login
    await login(page, context, `${baseUrl}/`, {
      logger,
      username: new SecretValue(TEST_USER),
      password: new SecretValue(TEST_PASS),
    });

    // 2. Check-in (first clicks, second skips)
    const ci1 = await checkin(page, `${baseUrl}/`, { logger });
    assert.equal(ci1.checkedIn, true);
    const ci2 = await checkin(page, `${baseUrl}/`, { logger });
    assert.equal(ci2.alreadyDone, true);

    // 3. Checkout 3 dynamic reward buttons that disable themselves
    const co = await checkout(page, baseUrl, { logger });
    assert.equal(co.claimedCount, 3);
    assert.equal(state.rewardsRemaining, 0);

    // 4. Free book skipped
    const freeRes = await goBook(context, page, `${baseUrl}/novel/free-novel`, { logger });
    assert.equal(freeRes.status, "free");

    // 5. Demo book: Volume 1 already expanded (NOT closed), Volume 2 collapsed (opened)
    const bookRes = await goBook(context, page, `${baseUrl}/novel/demo-novel`, { logger });
    assert.equal(bookRes.status, "unlocked");
    assert.equal(bookRes.ownedCount, 1);
    assert.equal(bookRes.totalChapters, 3);
    assert.equal(bookRes.unlockedCount, 2);
    assert.ok(state.openedChapters.includes("/novel/demo-novel/chapter-2"));
    assert.ok(state.openedChapters.includes("/novel/demo-novel/chapter-3"));

    // 6. Direct htmlToMarkdown(locator) verifies zero ReferenceError & hidden element filtering
    await page.goto(`${baseUrl}/novel/scrape-novel/chapter-1`, { waitUntil: "domcontentloaded" });
    const mdDirect = await htmlToMarkdown(page.locator("div.prose"), {
      chapterId: "ch0001",
      chapterTitle: "Chapter 1: Title",
    });
    assert.ok(!mdDirect.includes("anti-scrape"));
    assert.ok(!mdDirect.includes("Screen reader decoy"));
    assert.ok(!mdDirect.includes("__evil"));
    assert.ok(mdDirect.includes("**bold**"));
    assert.ok(mdDirect.includes("*italic*"));
    assert.ok(mdDirect.includes("\\<System>"));
    assert.ok(mdDirect.includes("\\$50"));
    assert.ok(mdDirect.includes("[^ch0001-1]"));

    // 7. Full incremental scrape + paywall guard + resume
    const ebooksDir = path.join(tmpDir, "ebooks");
    state.chapterRequests = {};

    const scrape1 = await scrapeBookToMarkdown(page, context, {
      bookUrl: `${baseUrl}/novel/scrape-novel`,
      wxSiteUrl: baseUrl,
      ebooksDir,
      chapterDelayMinMs: 0,
      chapterDelayMaxMs: 0,
      logger,
    });
    assert.equal(scrape1.scrapedCount, 2);
    assert.equal(scrape1.lockedCount, 1);
    assert.equal(scrape1.errorCount, 0);
    assert.ok(scrape1.coverFile);

    // 2nd scrape skips already-downloaded chapters
    const scrape2 = await scrapeBookToMarkdown(page, context, {
      bookUrl: `${baseUrl}/novel/scrape-novel`,
      wxSiteUrl: baseUrl,
      ebooksDir,
      chapterDelayMinMs: 0,
      chapterDelayMaxMs: 0,
      logger,
    });
    assert.equal(scrape2.scrapedCount, 0);
    assert.equal(scrape2.skippedCount, 2);
    assert.equal(state.chapterRequests["/novel/scrape-novel/chapter-1"], 1);
    assert.equal(state.chapterRequests["/novel/scrape-novel/chapter-2"], 1);

    // 8. Compile EPUB3 via native engine & verify contents
    const built = await compileBookBySlug(ebooksDir, "scrape-novel", {
      engine: "native",
      logger,
    });
    assert.equal(built.skipped, false);
    assert.equal(built.chapterCount, 2);

    const epubBuf = await readFile(built.epubPath);
    const validation = validateEpubBuffer(epubBuf);
    assert.equal(validation.valid, true);
    const entries = inspectZipEntries(epubBuf);
    const ch1Entry = entries.find((e) => e.name === "OEBPS/chapters/ch0001.xhtml");
    assert.ok(ch1Entry);
    const ch1Xhtml = readZipEntryBuffer(epubBuf, ch1Entry!).toString("utf8");
    assert.ok(ch1Xhtml.includes("<strong>bold</strong>"));
    assert.ok(ch1Xhtml.includes("fn-ch0001-1"));
  });
});
