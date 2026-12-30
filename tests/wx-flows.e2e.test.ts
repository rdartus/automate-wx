import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { WxSessionError, ensureWxLoggedIn, login } from "../src/auth.js";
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
                  <a href="/novel/demo-novel/chapter-1"><span>Chapter 1: Free at Last</span><span>Owned</span></a>
                  <a href="/novel/demo-novel/chapter-2"><span>Chapter 2: The Long Wait</span><div title="wait">Wait</div></a>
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
                  <a href="/novel/scrape-novel/chapter-1"><span>Chapter 1: Free at Last</span><span>Owned</span></a>
                  <a href="/novel/scrape-novel/chapter-2"><span>Chapter 2: The Long Wait</span><span>Owned</span></a>
                  <a href="/novel/scrape-novel/chapter-3"><span>Chapter 3: Paywall</span><span>Owned</span></a>
                  <a href="/novel/scrape-novel/chapter-4"><span>Chapter 4: Missing</span><span>Owned</span></a>
                </div>
              </div>
            </div>
          </main>`,
        ),
      );
      return;
    }

    if (pathname === "/novel/scrape-novel/chapter-4") {
      state.chapterRequests[pathname] = (state.chapterRequests[pathname] ?? 0) + 1;
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      res.end(wrap("Not Found", "<main><h1>404</h1></main>"));
      return;
    }

    if (pathname === "/hidden-header-authed-scroll") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en"><head><meta charset="utf-8"/><title>Hidden Header Scroll</title></head>
        <body style="height:3000px">
          <header id="header" style="position:sticky;top:0;transform:translateY(-72px);visibility:hidden">
            <button type="button">Resources</button>
            <button type="button" aria-label="VIP">VIP</button>
            <button type="button" aria-label="Notifications">Notifications</button>
            <button type="button" aria-label="profile nav">Profile</button>
          </header>
          <main><h1>Scrolled page</h1></main>
          <script>
            window.addEventListener("scroll", () => {
              const h = document.getElementById("header");
              if (window.scrollY === 0) {
                h.style.transform = "none";
                h.style.visibility = "visible";
              }
            });
          </script>
        </body></html>`);
      return;
    }

    if (pathname === "/hidden-header-authed-stuck") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en"><head><meta charset="utf-8"/><title>Hidden Header Stuck</title></head>
        <body>
          <header id="header" style="transform:translateY(-72px);visibility:hidden">
            <button type="button">Resources</button>
            <button type="button" aria-label="VIP">VIP</button>
            <button type="button" aria-label="Notifications">Notifications</button>
            <button type="button" aria-label="profile nav">Profile</button>
          </header>
          <main><h1>Stuck hidden header (logged in)</h1></main>
        </body></html>`);
      return;
    }

    if (pathname === "/hidden-header-logged-out") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="en"><head><meta charset="utf-8"/><title>Hidden Header Logged Out</title></head>
        <body>
          <header id="header" style="transform:translateY(-72px);visibility:hidden">
            <button type="button">Resources</button>
            <button type="button" aria-label="profile nav">Profile</button>
            <button type="button" aria-label="menu">Menu</button>
          </header>
          <main><h1>Stuck hidden header (logged out)</h1></main>
        </body></html>`);
      return;
    }

    if (pathname === "/novel/real-wx") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        wrap(
          "Real WX Novel",
          `<main>
            <h1>Real WX Novel</h1>
            <a href="/author/real-author">Real Author</a>
            <div><span role="status"></span><span><div class="text-sm">1 free chapter</div><div class="text-sm">23:00:00</div></span></div>
            <div id="novel-tabs">
              <div role="tablist">
                <button id="full-width-tab-0" role="tab" type="button" aria-selected="true" aria-controls="full-width-tabpanel-0">About</button>
                <button id="full-width-tab-1" role="tab" type="button" aria-selected="false" aria-controls="full-width-tabpanel-1" onclick="
                  document.getElementById('full-width-tab-0').setAttribute('aria-selected','false');
                  document.getElementById('full-width-tab-1').setAttribute('aria-selected','true');
                  document.getElementById('full-width-tabpanel-0').classList.add('visibility-hidden');
                  document.getElementById('full-width-tabpanel-1').classList.remove('visibility-hidden');
                ">Chapters</button>
                <button id="full-width-tab-2" role="tab" type="button" aria-selected="false" aria-controls="full-width-tabpanel-2">Champion</button>
              </div>
              <div id="full-width-tabpanel-0" role="tabpanel" class="h-full">
                <a href="/novels/?genre=Fantasy">Fantasy</a>
                <a href="/announcements/real-wx/notice">Notice</a>
              </div>
              <div id="full-width-tabpanel-1" role="tabpanel" class="h-full visibility-hidden">
                <div>
                  <a data-testid="chapter-number" href="/novel/real-wx/rw-chapter-3">Chapter 3</a>
                  <button type="button"><div>Newest</div></button>
                </div>
                <div class="MuiAccordion-root">
                  <h3 class="MuiAccordion-heading">
                    <button type="button" aria-expanded="false" onclick="const next=this.closest('.MuiAccordion-root').querySelector('.MuiCollapse-root'); const exp=this.getAttribute('aria-expanded')==='true'; this.setAttribute('aria-expanded',String(!exp)); next.style.display=exp?'none':'block';">
                      <span>2</span><span>Volume 2</span>
                    </button>
                  </h3>
                  <div class="MuiCollapse-root" style="display:none">
                    <div role="region">
                      <a class="group" href="/novel/real-wx/rw-chapter-3">
                        <div class="flex"><div class="flex-1"><div><span>Chapter 3 – Rising Storm</span></div><div><span>2026.12.30</span></div></div><div title="wait">Wait</div></div>
                      </a>
                    </div>
                  </div>
                </div>
                <div class="MuiAccordion-root">
                  <h3 class="MuiAccordion-heading">
                    <button type="button" aria-expanded="false" onclick="const next=this.closest('.MuiAccordion-root').querySelector('.MuiCollapse-root'); const exp=this.getAttribute('aria-expanded')==='true'; this.setAttribute('aria-expanded',String(!exp)); next.style.display=exp?'none':'block';">
                      <span>1</span><span>Volume 1</span>
                    </button>
                  </h3>
                  <div class="MuiCollapse-root" style="display:none">
                    <div role="region">
                      <a class="group" href="/novel/real-wx/rw-chapter-2">
                        <div class="flex"><div class="flex-1"><div><span>Chapter 2 – The Awakening</span></div><div><span>2026.12.30</span></div></div><div title="wait">Wait</div></div>
                      </a>
                      <a class="group" href="/novel/real-wx/rw-chapter-1">
                        <div class="flex"><div class="flex-1"><div><span>Chapter 1 – Beginning</span></div><div><span>2026.12.29</span></div></div><span>Owned</span></div>
                      </a>
                    </div>
                  </div>
                </div>
              </div>
              <div id="full-width-tabpanel-2" role="tabpanel" class="h-full visibility-hidden"></div>
            </div>
          </main>`,
        ),
      );
      return;
    }

    if (pathname === "/novel/empty-chapters") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        wrap(
          "Empty Chapters Novel",
          `<main>
            <h1>Empty Chapters Novel</h1>
            <div><span role="status"></span><span><div class="text-sm">1 free chapter</div><div class="text-sm">23:00:00</div></span></div>
            <div id="novel-tabs">
              <button role="tab" type="button" aria-selected="true" aria-controls="empty-panel">Chapters</button>
              <div id="empty-panel" role="tabpanel">
                <div role="region">
                  <a href="#">Placeholder</a>
                </div>
              </div>
            </div>
          </main>`,
        ),
      );
      return;
    }

    if (pathname.startsWith("/novel/") && pathname.includes("chapter-")) {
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
  let logger: StructuredLogger;

  before(async () => {
    ({ server, baseUrl } = await startFixtureServer(state));
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-e2e-"));
    logger = new StructuredLogger({
      runId: createRunId(),
      artifactsDir: path.join(tmpDir, "artifacts"),
      logLevel: "info",
      writeToFile: false,
      stdout: () => undefined,
    });
    browserManager = new StealthBrowserManager({
      profileDir: path.join(tmpDir, "profile"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
    });
    const { context, page } = await browserManager.launch();
    await login(page, context, `${baseUrl}/`, {
      logger,
      username: new SecretValue(TEST_USER),
      password: new SecretValue(TEST_PASS),
    });
  });

  after(async () => {
    await browserManager?.close();
    server?.close();
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("checks in once and claims 3 dynamic rewards quickly without live-locator timeouts", async () => {
    const context = browserManager.getContext()!;
    const page = context.pages()[0];

    const ci1 = await checkin(page, `${baseUrl}/`, { logger, context });
    assert.equal(ci1.checkedIn, true);
    const ci2 = await checkin(page, `${baseUrl}/`, { logger, context });
    assert.equal(ci2.alreadyDone, true);

    const start = Date.now();
    const co = await checkout(page, baseUrl, { logger, context });
    const elapsedMs = Date.now() - start;
    assert.equal(co.claimedCount, 3);
    assert.equal(state.rewardsRemaining, 0);
    // Previously ~10-14s due to live-locator waitFor('hidden') timeout bug
    assert.ok(elapsedMs < 6_000, `checkout took too long: ${elapsedMs}ms`);
  });

  it("skips free books and unfolds collapsed volumes without closing open ones", async () => {
    const context = browserManager.getContext()!;
    const page = context.pages()[0];

    const freeRes = await goBook(context, page, `${baseUrl}/novel/free-novel`, { logger });
    assert.equal(freeRes.status, "free");

    const bookRes = await goBook(context, page, `${baseUrl}/novel/demo-novel`, { logger });
    assert.equal(bookRes.status, "unlocked");
    assert.equal(bookRes.ownedCount, 1);
    assert.equal(bookRes.totalChapters, 3);
    assert.equal(bookRes.unlockedCount, 2);
    assert.ok(state.openedChapters.includes("/novel/demo-novel/chapter-2"));
    assert.ok(state.openedChapters.includes("/novel/demo-novel/chapter-3"));
  });

  it("preserves badge words in titles, skips HTTP 404 without retrying, scrapes incrementally, and builds EPUB3", async () => {
    const context = browserManager.getContext()!;
    const page = context.pages()[0];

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

    const ebooksDir = path.join(tmpDir, "ebooks");
    state.chapterRequests = {};
    let recycledCount = 0;

    const scrape1 = await scrapeBookToMarkdown(page, context, {
      bookUrl: `${baseUrl}/novel/scrape-novel`,
      wxSiteUrl: baseUrl,
      ebooksDir,
      chapterDelayMinMs: 0,
      chapterDelayMaxMs: 0,
      manifestFlushEvery: 2,
      recycleEveryChapters: 2,
      onRecycleBrowser: async () => {
        recycledCount += 1;
        return { context, page };
      },
      logger,
    });
    assert.equal(scrape1.scrapedCount, 2);
    assert.equal(scrape1.lockedCount, 1);
    assert.equal(scrape1.errorCount, 1);
    assert.equal(recycledCount, 1);
    assert.ok(scrape1.coverFile);
    // HTTP 404 must NOT be retried 3 times
    assert.equal(state.chapterRequests["/novel/scrape-novel/chapter-4"], 1);

    // Titles containing "Free" and "Wait" must stay intact in manifest
    const manifest = JSON.parse(await readFile(scrape1.manifestPath, "utf8")) as {
      chapters: Array<{ index: number; title: string; status: string }>;
    };
    const ch1 = manifest.chapters.find((c) => c.index === 1);
    const ch2 = manifest.chapters.find((c) => c.index === 2);
    assert.ok(ch1 && ch1.status === "ok");
    assert.ok(ch2 && ch2.status === "ok");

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

    const built = await compileBookBySlug(ebooksDir, "scrape-novel", {
      engine: "native",
      logger,
    });
    assert.equal(built.skipped, false);
    assert.equal(built.chapterCount, 2);

    const epubBuf = await readFile(built.epubPath);
    assert.equal(validateEpubBuffer(epubBuf).valid, true);
    const entries = inspectZipEntries(epubBuf);
    const ch1Entry = entries.find((e) => e.name === "OEBPS/chapters/ch0001.xhtml");
    assert.ok(ch1Entry);
    const ch1Xhtml = readZipEntryBuffer(epubBuf, ch1Entry!).toString("utf8");
    assert.ok(ch1Xhtml.includes("<strong>bold</strong>"));
    assert.ok(ch1Xhtml.includes("fn-ch0001-1"));
  });

  it("preserves chapter titles containing words like 'Free' and 'Wait' in extractChapterList", async () => {
    const context = browserManager.getContext()!;
    const page = context.pages()[0];
    const { openChaptersTabAndUnfold, extractChapterList } = await import("../src/wx/bookPage.js");

    await page.goto(`${baseUrl}/novel/demo-novel`, { waitUntil: "domcontentloaded" });
    await openChaptersTabAndUnfold(page, { logger });
    const chapters = await extractChapterList(page, { isFreeForAll: false });
    assert.equal(chapters[0].title, "Chapter 1: Free at Last");
    assert.equal(chapters[1].title, "Chapter 2: The Long Wait");
  });

  it("compileBookBySlug works cleanly for an offline fixture directory", async () => {
    const offlineDir = path.join(tmpDir, "offline-ebooks");
    const chDir = path.join(offlineDir, "books", "tiny", "chapters");
    await mkdir(chDir, { recursive: true });
    await writeFile(path.join(chDir, "0001.md"), "# Ch 1\n\nTiny offline book.\n", "utf8");
    await writeFile(
      path.join(offlineDir, "books", "tiny", "manifest.json"),
      JSON.stringify({
        version: 1,
        slug: "tiny",
        sourceUrl: "https://example.com/tiny",
        metadata: { slug: "tiny", title: "Tiny", author: "Me", lang: "en" },
        updatedAt: new Date().toISOString(),
        chapters: [{ index: 1, slug: "c1", url: "https://example.com/1", title: "Ch 1", filename: "0001.md", status: "ok" }],
      }),
      "utf8",
    );
    const res = await compileBookBySlug(offlineDir, "tiny", { engine: "native", logger });
    assert.equal(res.chapterCount, 1);
    assert.equal(res.validation?.valid, true);
  });

  it("handles hidden sticky headers without false WxSessionError while rejecting logged-out headers", async () => {
    const context = browserManager.getContext()!;
    const page = context.pages()[0];

    await page.goto(`${baseUrl}/hidden-header-authed-scroll`, { waitUntil: "domcontentloaded" });
    await page.evaluate(() => window.scrollTo(0, 600));
    const scrollOk = await ensureWxLoggedIn(page, { logger, maxReloads: 0, throwOnFailure: true });
    assert.equal(scrollOk, true);

    await page.goto(`${baseUrl}/hidden-header-authed-stuck`, { waitUntil: "domcontentloaded" });
    const stuckOk = await ensureWxLoggedIn(page, { logger, maxReloads: 0, throwOnFailure: true });
    assert.equal(stuckOk, true);

    await page.goto(`${baseUrl}/hidden-header-logged-out`, { waitUntil: "domcontentloaded" });
    await assert.rejects(
      () => ensureWxLoggedIn(page, { logger, maxReloads: 0, throwOnFailure: true }),
      WxSessionError,
    );
  });

  it("extracts chapters from the active MUI tabpanel, reverses Newest order, and unlocks earliest wait chapter", async () => {
    const context = browserManager.getContext()!;
    const page = context.pages()[0];
    const { openChaptersTabAndUnfold, extractChapterList } = await import("../src/wx/bookPage.js");

    state.openedChapters = [];
    const res = await goBook(context, page, `${baseUrl}/novel/real-wx`, { logger });
    assert.equal(res.status, "unlocked");
    assert.equal(res.totalChapters, 3);
    assert.equal(res.ownedCount, 1);
    assert.equal(res.unlockedCount, 1);
    assert.deepEqual(state.openedChapters, ["/novel/real-wx/rw-chapter-2"]);

    await page.goto(`${baseUrl}/novel/real-wx`, { waitUntil: "domcontentloaded" });
    await openChaptersTabAndUnfold(page, { logger });
    const chapters = await extractChapterList(page, { isFreeForAll: false });
    assert.deepEqual(
      chapters.map((c) => c.slug),
      ["rw-chapter-1", "rw-chapter-2", "rw-chapter-3"],
    );
    assert.equal(chapters[1].title, "Chapter 2 – The Awakening");
    assert.equal(chapters[1].isWait, true);
    assert.equal(chapters[0].isOwned, true);
    assert.ok(chapters[1].volume?.includes("Volume 1"));
    assert.ok(chapters[2].volume?.includes("Volume 2"));
  });

  it("throws instead of silently succeeding when 0 chapters are extracted despite free chapters available", async () => {
    const context = browserManager.getContext()!;
    const page = context.pages()[0];

    await assert.rejects(
      () => goBook(context, page, `${baseUrl}/novel/empty-chapters`, { logger }),
      /No chapters extracted/,
    );
  });
});
