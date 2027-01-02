import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  NativeEpubEngine,
  PandocEpubEngine,
  buildPandocArgs,
  compileBookToEpub,
  createEpubZip,
  inspectZipEntries,
  markdownToXhtmlFragment,
  parsePandocVersion,
  parseSimpleMetadataYaml,
  prepareChapterMarkdownForPandoc,
  readZipEntryBuffer,
  renderPandocMetadataYaml,
  resolveBookBuildInputs,
  resolveEpubEngine,
  validateEpubBuffer,
  writeBookManifest,
  type BookManifest,
  type EpubChapterInput,
  type PandocExecRunner,
} from "../src/ebook/index.js";
import {
  cleanBookTitle,
  detectImageFormat,
  extractBookSlug,
  parseBookStatusTexts,
} from "../src/wx/bookPage.js";
import { parseRetryAfterMs } from "../src/ebook/scraper.js";

describe("bookPage pure helpers", () => {
  it("sanitizes book slugs safely against traversal", () => {
    assert.equal(
      extractBookSlug("https://wx.example.com/novel/sss-class-revival-hunter"),
      "sss-class-revival-hunter",
    );
    assert.equal(
      extractBookSlug("https://wx.example.com/novel/..%2Fetc%2Fpasswd"),
      "etc-passwd",
    );
    assert.throws(() => extractBookSlug("https://wx.example.com/"));
  });

  it("cleans book titles and parses WX status badges", () => {
    assert.equal(
      cleanBookTitle("Renegade Immortal - ExampleSite", "fallback"),
      "Renegade Immortal",
    );
    assert.equal(
      cleanBookTitle("Renegade Immortal - Part 2", "fallback"),
      "Renegade Immortal - Part 2",
    );
    assert.deepEqual(parseBookStatusTexts(["Free for all chapters"]), {
      isFreeForAll: true,
      freeCount: 0,
      isTimerBlocking: false,
    });
    assert.deepEqual(parseBookStatusTexts(["2 free chapters", "23:00:00"]), {
      isFreeForAll: false,
      freeCount: 2,
      timer: "23:00:00",
      isTimerBlocking: false,
    });
    assert.deepEqual(parseBookStatusTexts(["2 free chapters", "24:00:00"]), {
      isFreeForAll: false,
      freeCount: 2,
      timer: "24:00:00",
      isTimerBlocking: false,
    });
    assert.deepEqual(parseBookStatusTexts(["1 free chapter", "14:22:05"]), {
      isFreeForAll: false,
      freeCount: 1,
      timer: "14:22:05",
      isTimerBlocking: true,
    });
    assert.deepEqual(
      parseBookStatusTexts(["2 Free Chapters Every 23 Hrs", "23:00:00"]),
      {
        isFreeForAll: false,
        freeCount: 2,
        timer: "23:00:00",
        isTimerBlocking: false,
      },
    );
    assert.deepEqual(
      parseBookStatusTexts(["2 Free Chapters Every 23 Hrs", "1 Free Chapter"]),
      {
        isFreeForAll: false,
        freeCount: 1,
        isTimerBlocking: false,
      },
    );
    assert.deepEqual(
      parseBookStatusTexts(["2 Free Chapters Every 23 Hrs", "06:09:17"]),
      {
        isFreeForAll: false,
        freeCount: 0,
        timer: "06:09:17",
        isTimerBlocking: true,
      },
    );
    assert.deepEqual(
      parseBookStatusTexts(["2 Free Chapters Every 23 Hrs", "VIP Access"]),
      {
        isFreeForAll: false,
        freeCount: 0,
        isTimerBlocking: false,
        accessReason: "vip",
      },
    );
    assert.deepEqual(
      parseBookStatusTexts(["2 Free Chapters Every 23 Hrs", "Subscribing"]),
      {
        isFreeForAll: false,
        freeCount: 0,
        isTimerBlocking: false,
        accessReason: "champion",
      },
    );
    assert.deepEqual(parseBookStatusTexts(["2 Free Chapters Every 23 Hrs"]), {
      isFreeForAll: false,
      freeCount: 0,
      isTimerBlocking: false,
    });
    assert.equal(parseRetryAfterMs("5"), 5_000);
    assert.equal(parseRetryAfterMs("999", 10_000), 10_000);
    assert.equal(parseRetryAfterMs(undefined), undefined);
  });

  it("detects image format from magic bytes", () => {
    assert.equal(detectImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])).ext, "jpg");
    assert.equal(
      detectImageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])).ext,
      "png",
    );
    assert.equal(
      detectImageFormat(Buffer.from("RIFF\x00\x00\x00\x00WEBP", "ascii")).ext,
      "webp",
    );
  });
});

describe("EPUB metadata YAML & XHTML conversion", () => {
  it("escapes YAML scalars safely and round-trips through parseSimpleMetadataYaml", () => {
    const yaml = renderPandocMetadataYaml({
      slug: "my-novel",
      title: 'The "Sword": Path\\Zero',
      author: "Li Mu",
      translator: "Translator X",
      description: "Line 1\nLine 2: #not-a-comment",
      tags: ["Xianxia", "Action"],
      lang: "en",
      sourceUrl: "https://example.com/novel/my-novel",
    });

    const parsed = parseSimpleMetadataYaml(yaml, "fallback");
    assert.equal(parsed.title, 'The "Sword": Path\\Zero');
    assert.equal(parsed.author, "Li Mu");
    assert.equal(parsed.description, "Line 1\nLine 2: #not-a-comment");
    assert.deepEqual(parsed.tags, ["Xianxia", "Action"]);
    assert.equal(parsed.lang, "en");
  });

  it("converts Markdown with footnotes, tables, code, lists, and escapes to valid XHTML5", () => {
    const md = `# Chapter 1: A & B

Hello **world** and *friend* with ~~old~~ \`x < y\` and note[^ch1-1].

Line A\\
Line B

| K | V |
| --- | --- |
| HP | 100 |

- One
  - Two

---

[^ch1-1]: Footnote body with [link](https://example.org).
`;
    const result = markdownToXhtmlFragment(md, "Fallback");
    assert.equal(result.title, "Chapter 1: A & B");
    assert.ok(result.bodyHtml.includes("<h1>Chapter 1: A &amp; B</h1>"));
    assert.ok(result.bodyHtml.includes("<strong>world</strong>"));
    assert.ok(result.bodyHtml.includes("<em>friend</em>"));
    assert.ok(result.bodyHtml.includes("<del>old</del>"));
    assert.ok(result.bodyHtml.includes("<code>x &lt; y</code>"));
    assert.ok(result.bodyHtml.includes("Line A<br/>Line B"));
    assert.ok(result.bodyHtml.includes("<table><thead>"));
    assert.ok(result.bodyHtml.includes('epub:type="noteref"'));
    assert.ok(result.bodyHtml.includes('epub:type="footnotes"'));
    assert.ok(result.bodyHtml.includes('id="fn-ch1-1"'));
    assert.ok(!result.bodyHtml.includes("<hr/>\n<section"));
  });

  it("handles nested emphasis, underscores (preserving snake_case), recursive blockquotes, mixed lists, and strips XML control chars", () => {
    const md = `# Ch\u0007 1

*italic **bold** italic* and _under_ with snake_case_name and __strong__.

> Quote intro
> - Quoted item A
> - Quoted item B

- Bullet
1. Numbered
`;
    const result = markdownToXhtmlFragment(md, "Fallback");
    assert.equal(result.title, "Ch 1");
    assert.ok(result.bodyHtml.includes("<em>italic <strong>bold</strong> italic</em>"));
    assert.ok(result.bodyHtml.includes("<em>under</em>"));
    assert.ok(result.bodyHtml.includes("snake_case_name"));
    assert.ok(result.bodyHtml.includes("<strong>strong</strong>"));
    assert.ok(result.bodyHtml.includes("<blockquote>\n<p>Quote intro</p>\n<ul>"));
    assert.ok(result.bodyHtml.includes("<ul>\n<li>Bullet</li>\n</ul>\n<ol>\n<li>Numbered</li>\n</ol>"));
    assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(result.bodyHtml));
  });

  it("builds hierarchical volume TOC in nav.xhtml/toc.ncx and validateEpubBuffer rejects illegal XML chars", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-epub-vol-"));
    try {
      const bookDir = path.join(tmpDir, "books", "vol-novel");
      const chaptersDir = path.join(bookDir, "chapters");
      const epubsDir = path.join(tmpDir, "epubs");
      await mkdir(chaptersDir, { recursive: true });
      await writeFile(path.join(chaptersDir, "0001.md"), "# Ch 1\n\nVol 1 ch 1.\n", "utf8");
      await writeFile(path.join(chaptersDir, "0002.md"), "# Ch 2\n\nVol 1 ch 2.\n", "utf8");
      await writeFile(path.join(chaptersDir, "0003.md"), "# Ch 3\n\nVol 2 ch 1.\n", "utf8");

      const manifest: BookManifest = {
        version: 1,
        slug: "vol-novel",
        sourceUrl: "https://example.com/novel/vol-novel",
        metadata: { slug: "vol-novel", title: "Vol Novel", author: "A", lang: "en" },
        updatedAt: new Date().toISOString(),
        chapters: [
          { index: 1, slug: "c1", url: "https://example.com/1", title: "Ch 1", volume: "Volume 1", filename: "0001.md", status: "ok" },
          { index: 2, slug: "c2", url: "https://example.com/2", title: "Ch 2", volume: "Volume 1", filename: "0002.md", status: "ok" },
          { index: 3, slug: "c3", url: "https://example.com/3", title: "Ch 3", volume: "Volume 2", filename: "0003.md", status: "ok" },
        ],
      };
      await writeBookManifest(bookDir, manifest);
      const built = await compileBookToEpub(bookDir, { epubsDir, engine: "native" });
      const buf = await readFile(built.epubPath);
      const entries = inspectZipEntries(buf);
      const nav = readZipEntryBuffer(buf, entries.find((e) => e.name === "OEBPS/nav.xhtml")!).toString("utf8");
      const ncx = readZipEntryBuffer(buf, entries.find((e) => e.name === "OEBPS/toc.ncx")!).toString("utf8");
      assert.ok(nav.includes("Volume 1"));
      assert.ok(nav.includes("Volume 2"));
      assert.ok(nav.includes("<ol>\n            <li><a href=\"chapters/ch0001.xhtml\">Ch 1</a></li>"));
      assert.ok(ncx.includes('name="dtb:depth" content="2"'));

      const badZip = createEpubZip([
        { name: "mimetype", data: Buffer.from("application/epub+zip", "ascii"), store: true },
        { name: "META-INF/container.xml", data: Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>', "utf8") },
        { name: "OEBPS/content.opf", data: Buffer.from("<package/>", "utf8") },
        { name: "OEBPS/ch1.xhtml", data: Buffer.from("<html><body>bad\u0007char</body></html>", "utf8") },
      ]);
      const badValidation = validateEpubBuffer(badZip);
      assert.equal(badValidation.valid, false);
      assert.ok(badValidation.errors.some((e) => e.includes("illegal XML")));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("NativeEpubEngine & incremental manifest builder", () => {
  it("builds a valid EPUB3 archive (manifest + legacy layouts) and skips unchanged rebuilds", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-epub-native-"));
    try {
      const bookDir = path.join(tmpDir, "books", "demo-novel");
      const chaptersDir = path.join(bookDir, "chapters");
      const epubsDir = path.join(tmpDir, "epubs");
      await mkdir(chaptersDir, { recursive: true });

      const ch1 = `# Chapter 1: Beginning\n\nOnce upon a time[^ch0001-1].\n\n---\n\n[^ch0001-1]: First note.\n`;
      const ch2 = `# Chapter 2: Journey\n\nThey travelled far across the <System> valley for $50.\n`;
      await writeFile(path.join(chaptersDir, "0001-ch-1.md"), ch1, "utf8");
      await writeFile(path.join(chaptersDir, "0002-ch-2.md"), ch2, "utf8");

      // Tiny valid 1x1 JPEG bytes header stub for cover
      const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
      await writeFile(path.join(bookDir, "cover.jpg"), fakeJpeg);

      const manifest: BookManifest = {
        version: 1,
        slug: "demo-novel",
        sourceUrl: "https://example.com/novel/demo-novel",
        metadata: {
          slug: "demo-novel",
          title: "Demo Novel",
          author: "Author A",
          lang: "en",
          tags: ["Fantasy"],
        },
        coverFile: "cover.jpg",
        updatedAt: new Date().toISOString(),
        chapters: [
          { index: 1, slug: "ch-1", url: "https://example.com/1", title: "Chapter 1", filename: "0001-ch-1.md", status: "ok" },
          { index: 2, slug: "ch-2", url: "https://example.com/2", title: "Chapter 2", filename: "0002-ch-2.md", status: "ok" },
        ],
      };
      await writeBookManifest(bookDir, manifest);

      const first = await compileBookToEpub(bookDir, { epubsDir, engine: "native" });
      assert.equal(first.skipped, false);
      assert.equal(first.engine, "native");
      assert.equal(first.chapterCount, 2);

      // Inspect raw ZIP structure
      const buf = await readFile(first.epubPath);
      const validation = validateEpubBuffer(buf);
      assert.equal(validation.valid, true);
      assert.equal(validation.hasMimetypeFirst, true);
      assert.equal(validation.mimetypeStoredUncompressed, true);

      const entries = inspectZipEntries(buf);
      const names = entries.map((e) => e.name);
      assert.equal(entries[0].name, "mimetype");
      assert.equal(entries[0].compressionMethod, 0);
      assert.ok(names.includes("META-INF/container.xml"));
      assert.ok(names.includes("OEBPS/content.opf"));
      assert.ok(names.includes("OEBPS/nav.xhtml"));
      assert.ok(names.includes("OEBPS/toc.ncx"));
      assert.ok(names.includes("OEBPS/cover.xhtml"));
      assert.ok(names.includes("OEBPS/images/cover.jpg"));

      const opfText = readZipEntryBuffer(buf, entries.find((e) => e.name === "OEBPS/content.opf")!).toString("utf8");
      assert.ok(opfText.includes("<dc:title>Demo Novel</dc:title>"));
      assert.ok(opfText.includes('<meta name="cover" content="cover-image"/>'));

      // Second run without changes should skip
      const second = await compileBookToEpub(bookDir, { epubsDir, engine: "native" });
      assert.equal(second.skipped, true);

      // Force rebuild works
      const forced = await compileBookToEpub(bookDir, { epubsDir, engine: "native", force: true });
      assert.equal(forced.skipped, false);

      // Legacy flat layout compatibility
      const legacyDir = path.join(tmpDir, "legacy", "old-novel");
      await mkdir(legacyDir, { recursive: true });
      await writeFile(path.join(legacyDir, "0001.md"), "# Old Ch 1\n\nLegacy content.\n", "utf8");
      await writeFile(path.join(legacyDir, "metadata.yaml"), '---\ntitle: "Old Novel"\nauthor: "Old Auth"\nlang: en\n---\n', "utf8");
      const legacyInput = await resolveBookBuildInputs(legacyDir);
      assert.equal(legacyInput.layout, "legacy");
      assert.equal(legacyInput.metadata.title, "Old Novel");
      assert.equal(legacyInput.chapters.length, 1);

      const legacyRes = await compileBookToEpub(legacyDir, { epubsDir, engine: "native" });
      assert.equal(legacyRes.chapterCount, 1);
      assert.ok(legacyRes.validation?.valid);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("PandocEpubEngine (mocked runner)", () => {
  function makeMockValidEpub(chapterCount: number, opts: { withAnchors?: boolean } = {}): Buffer {
    const manifestItems = [
      `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
      `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
    ];
    const spineItems: string[] = [];
    const navItems: string[] = [];
    const ncxPoints: string[] = [];
    const entries: Array<{ name: string; data: Buffer; store?: boolean }> = [
      { name: "mimetype", data: Buffer.from("application/epub+zip", "ascii"), store: true },
      {
        name: "META-INF/container.xml",
        data: Buffer.from(
          '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
          "utf8",
        ),
      },
    ];

    for (let i = 1; i <= chapterCount; i += 1) {
      const chFile = `text/ch${String(i).padStart(3, "0")}.xhtml`;
      const anchor = opts.withAnchors ? `#chapter-${i}` : "";
      manifestItems.push(`<item id="ch${i}" href="${chFile}" media-type="application/xhtml+xml"/>`);
      spineItems.push(`<itemref idref="ch${i}"/>`);
      navItems.push(`<li><a href="${chFile}${anchor}">Chapter ${i}</a></li>`);
      ncxPoints.push(
        `<navPoint id="np-${i}" playOrder="${i}"><navLabel><text>Chapter ${i}</text></navLabel><content src="${chFile}${anchor}"/></navPoint>`,
      );
      entries.push({
        name: `EPUB/${chFile}`,
        data: Buffer.from(
          `<html><body><section id="chapter-${i}"><h1>Chapter ${i}</h1><p>Body ${i}</p></section></body></html>`,
          "utf8",
        ),
      });
    }

    entries.push({
      name: "EPUB/nav.xhtml",
      data: Buffer.from(
        `<html><body><nav epub:type="toc" id="toc"><ol>${navItems.join("")}</ol></nav><nav epub:type="landmarks"><a href="#toc">TOC</a></nav></body></html>`,
        "utf8",
      ),
    });
    entries.push({
      name: "EPUB/toc.ncx",
      data: Buffer.from(
        `<ncx><navMap>${ncxPoints.join("")}</navMap></ncx>`,
        "utf8",
      ),
    });
    entries.push({
      name: "EPUB/content.opf",
      data: Buffer.from(
        `<package><manifest>${manifestItems.join("")}</manifest><spine toc="ncx">${spineItems.join("")}</spine></package>`,
        "utf8",
      ),
    });

    return createEpubZip(entries);
  }

  it("parses Pandoc versions and emits version-aware flags without --file-scope", () => {
    const v3 = parsePandocVersion("pandoc 3.1.11\nFeatures: +server");
    const v2 = parsePandocVersion("pandoc 2.19.2");
    assert.deepEqual(v3, { raw: "3.1", major: 3, minor: 1 });
    assert.deepEqual(v2, { raw: "2.19", major: 2, minor: 19 });

    const argsV3 = buildPandocArgs({
      chapterFiles: ["/a/0001.md"],
      metadataFile: "/tmp/meta.yaml",
      cssFile: "/tmp/styles.css",
      coverFile: "/a/cover.jpg",
      outputFile: "/out/book.epub",
      pandocVersion: v3!,
    });
    assert.ok(argsV3.includes("--split-level=1"));
    assert.ok(!argsV3.includes("--file-scope"));
    assert.ok(argsV3.some((a) => a.includes("-tex_math_dollars")));
    assert.ok(argsV3.includes("--epub-cover-image=/a/cover.jpg"));

    const argsV2 = buildPandocArgs({
      chapterFiles: ["/a/0001.md"],
      metadataFile: "/tmp/meta.yaml",
      cssFile: "/tmp/styles.css",
      outputFile: "/out/book.epub",
      pandocVersion: v2!,
    });
    assert.ok(argsV2.includes("--epub-chapter-level=1"));
    assert.ok(!argsV2.includes("--file-scope"));
  });

  it("prepares chapter markdown for Pandoc (prepends missing H1 and namespaces colliding footnotes)", () => {
    const chapters: EpubChapterInput[] = [
      {
        index: 1,
        title: "Chapter 1: Intro",
        filename: "0001.md",
        absolutePath: "/tmp/0001.md",
        markdown: "# Chapter 1: Intro\n\nBody with ref[^1] and unique[^u1].\n\n```md\n[^1]: ignored inside fence\n```\n\n[^1]: Note one A.\n[^u1]: Unique note.\n",
      },
      {
        index: 2,
        title: "Chapter 2: <Next>",
        filename: "0002.md",
        absolutePath: "/tmp/0002.md",
        markdown: "Paragraph without heading[^1].\n\n[^1]: Note one B.\n",
      },
      {
        index: 3,
        title: "Chapter 3: Clean",
        filename: "0003.md",
        absolutePath: "/tmp/0003.md",
        markdown: "# Chapter 3: Clean\n\nNo colliding footnotes here.\n",
      },
    ];

    const prepared = prepareChapterMarkdownForPandoc(chapters);
    assert.equal(prepared[0].modified, true);
    assert.ok(prepared[0].markdown.includes("ref[^ch0001-1]"));
    assert.ok(prepared[0].markdown.includes("[^ch0001-1]: Note one A."));
    assert.ok(prepared[0].markdown.includes("unique[^u1]"));
    assert.ok(prepared[0].markdown.includes("[^u1]: Unique note."));
    assert.ok(prepared[0].markdown.includes("[^1]: ignored inside fence"));

    assert.equal(prepared[1].modified, true);
    assert.ok(prepared[1].markdown.startsWith("# Chapter 2: \\<Next\\>\n\n"));
    assert.ok(prepared[1].markdown.includes("heading[^ch0002-1]."));
    assert.ok(prepared[1].markdown.includes("[^ch0002-1]: Note one B."));

    assert.equal(prepared[2].modified, false);
    assert.equal(prepared[2].markdown, chapters[2].markdown);
  });

  it("validates spine chapter counts, TOC links/anchors, and intra-chapter anchors", () => {
    const validFive = makeMockValidEpub(5, { withAnchors: true });
    const okRes = validateEpubBuffer(validFive, { expectedChapterCount: 5 });
    assert.equal(okRes.valid, true);
    assert.equal(okRes.chapterSpineCount, 5);
    assert.equal(okRes.tocLinkCount, 6);
    assert.deepEqual(okRes.brokenLinks, []);

    // Reproduce shadow-slave.epub failure: 1 spine chapter + broken text/#... links
    const singleChapterBroken = createEpubZip([
      { name: "mimetype", data: Buffer.from("application/epub+zip", "ascii"), store: true },
      {
        name: "META-INF/container.xml",
        data: Buffer.from(
          '<container><rootfiles><rootfile full-path="EPUB/content.opf"/></rootfiles></container>',
          "utf8",
        ),
      },
      {
        name: "EPUB/content.opf",
        data: Buffer.from(
          '<package><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="ch001" href="text/ch001.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="nav"/><itemref idref="ch001"/></spine></package>',
          "utf8",
        ),
      },
      {
        name: "EPUB/text/ch001.xhtml",
        data: Buffer.from(
          '<html><body><section id="ch1"><h1>Ch 1</h1><a href="#fn-missing">1</a></section></body></html>',
          "utf8",
        ),
      },
      {
        name: "EPUB/nav.xhtml",
        data: Buffer.from(
          '<html><body><nav epub:type="toc" id="toc"><ol><li><a href="text/#ch1">Ch 1</a></li><li><a href="text/ch001.xhtml#does-not-exist">Ch 2</a></li></ol></nav></body></html>',
          "utf8",
        ),
      },
      {
        name: "EPUB/toc.ncx",
        data: Buffer.from(
          '<ncx><navMap><navPoint id="n1"><content src="text/#ch1"/></navPoint><navPoint id="n2"><content src="text/ch001.xhtml#bad-ncx"/></navPoint></navMap></ncx>',
          "utf8",
        ),
      },
    ]);
    const badRes = validateEpubBuffer(singleChapterBroken, { expectedChapterCount: 5 });
    assert.equal(badRes.valid, false);
    assert.equal(badRes.chapterSpineCount, 1);
    assert.ok(badRes.errors.some((e) => e.includes("Expected at least 5 chapter XHTML")));
    assert.ok(badRes.errors.some((e) => e.includes("nav.xhtml TOC links to only 0")));
    assert.ok(badRes.brokenLinks?.some((l) => l.includes("EPUB/nav.xhtml -> text/#ch1")));
    assert.ok(badRes.brokenLinks?.some((l) => l.includes("text/ch001.xhtml#does-not-exist")));
    assert.ok(badRes.brokenLinks?.some((l) => l.includes("EPUB/toc.ncx -> text/#ch1")));
    assert.ok(badRes.brokenLinks?.some((l) => l.includes("text/ch001.xhtml#bad-ncx")));
    assert.ok(badRes.brokenLinks?.some((l) => l.includes("#fn-missing")));
  });

  it("rebuilds automatically instead of skipping when a cached EPUB fails validation", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-epub-cache-invalid-"));
    try {
      const bookDir = path.join(tmpDir, "books", "stale-novel");
      const chaptersDir = path.join(bookDir, "chapters");
      const epubsDir = path.join(tmpDir, "epubs");
      await mkdir(chaptersDir, { recursive: true });
      await writeFile(path.join(chaptersDir, "0001.md"), "# Ch 1\n\nOne.\n", "utf8");
      await writeFile(path.join(chaptersDir, "0002.md"), "# Ch 2\n\nTwo.\n", "utf8");

      const manifest: BookManifest = {
        version: 1,
        slug: "stale-novel",
        sourceUrl: "https://example.com/novel/stale-novel",
        metadata: { slug: "stale-novel", title: "Stale", author: "A", lang: "en" },
        updatedAt: new Date().toISOString(),
        chapters: [
          { index: 1, slug: "c1", url: "https://example.com/1", title: "Ch 1", filename: "0001.md", status: "ok" },
          { index: 2, slug: "c2", url: "https://example.com/2", title: "Ch 2", filename: "0002.md", status: "ok" },
        ],
      };
      await writeBookManifest(bookDir, manifest);

      const first = await compileBookToEpub(bookDir, { epubsDir, engine: "native" });
      assert.equal(first.skipped, false);

      // Corrupt the cached EPUB on disk with only 1 chapter while leaving manifest hash untouched
      await writeFile(first.epubPath, makeMockValidEpub(1));

      const second = await compileBookToEpub(bookDir, { epubsDir, engine: "native" });
      assert.equal(second.skipped, false);
      assert.equal(second.validation?.valid, true);
      assert.equal(second.validation?.chapterSpineCount, 2);

      // Subsequent run with valid cached EPUB skips
      const third = await compileBookToEpub(bookDir, { epubsDir, engine: "native" });
      assert.equal(third.skipped, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto mode falls back to native when pandoc is unavailable and pandoc mode throws", async () => {
    const missingRunner: PandocExecRunner = async () => {
      const err = new Error("spawn pandoc ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };

    const autoEngine = await resolveEpubEngine("auto", { pandocRunner: missingRunner });
    assert.equal(autoEngine.name, "native");

    await assert.rejects(
      () => resolveEpubEngine("pandoc", { pandocRunner: missingRunner }),
      /not installed/i,
    );
  });

  it("executes mocked Pandoc 3.x and validates generated EPUB archive", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-pandoc-mock-"));
    try {
      const bookDir = path.join(tmpDir, "book");
      await mkdir(bookDir, { recursive: true });
      await writeFile(path.join(bookDir, "0001.md"), "# Ch 1\n\nContent here.\n", "utf8");
      const input = await resolveBookBuildInputs(bookDir);
      const capturedArgs: string[] = [];

      const validZip = makeMockValidEpub(1, { withAnchors: true });

      const mockRunner: PandocExecRunner = async (args) => {
        if (args[0] === "--version") {
          return { stdout: "pandoc 3.2.0\n", stderr: "", exitCode: 0 };
        }
        capturedArgs.push(...args);
        const outIdx = args.indexOf("-o");
        await writeFile(args[outIdx + 1], validZip);
        return { stdout: "", stderr: "", exitCode: 0 };
      };

      const engine = new PandocEpubEngine(mockRunner);
      const outPath = path.join(tmpDir, "out.epub");
      const validation = await engine.build(input, outPath);
      assert.equal(validation.valid, true);
      assert.equal(validation.chapterSpineCount, 1);
      assert.deepEqual(validation.brokenLinks, []);
      assert.ok(capturedArgs.includes("--split-level=1"));
      assert.ok(!capturedArgs.includes("--file-scope"));
      assert.ok(capturedArgs.includes("-t"));
      assert.ok(capturedArgs.includes("epub3"));
      const written = await readFile(outPath);
      assert.ok(written.length > 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("uses --defaults YAML file when chapter count exceeds inlineArgsThreshold", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-pandoc-defaults-"));
    try {
      const bookDir = path.join(tmpDir, "book");
      await mkdir(bookDir, { recursive: true });
      await writeFile(path.join(bookDir, "0001.md"), "# Ch 1\n\nOne.\n", "utf8");
      await writeFile(path.join(bookDir, "0002.md"), "# Ch 2\n\nTwo.\n", "utf8");
      const input = await resolveBookBuildInputs(bookDir);
      let sawDefaults = "";
      let capturedArgs: string[] = [];

      const validZip = makeMockValidEpub(2, { withAnchors: true });

      const mockRunner: PandocExecRunner = async (args) => {
        if (args[0] === "--version") {
          return { stdout: "pandoc 3.2.0\n", stderr: "", exitCode: 0 };
        }
        capturedArgs = [...args];
        const defArg = args.find((a) => a.startsWith("--defaults="));
        if (defArg) {
          sawDefaults = await readFile(defArg.slice("--defaults=".length), "utf8");
        }
        await writeFile(args[args.indexOf("-o") + 1], validZip);
        return { stdout: "", stderr: "", exitCode: 0 };
      };

      const engine = new PandocEpubEngine(mockRunner, { inlineArgsThreshold: 1 });
      await engine.build(input, path.join(tmpDir, "out.epub"));
      assert.ok(capturedArgs.some((a) => a.startsWith("--defaults=")));
      assert.ok(sawDefaults.includes("input-files:"));
      assert.ok(sawDefaults.includes("0001.md"));
      assert.ok(sawDefaults.includes("0002.md"));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("NativeEpubEngine smoke check", () => {
  it("exposes isAvailable() === true", async () => {
    const engine = new NativeEpubEngine();
    assert.equal(await engine.isAvailable(), true);
  });
});

describe("PandocEpubEngine (real binary when available)", () => {
  it("compiles a valid EPUB3 with real pandoc, cover, footnotes, and escaped YAML", async (t) => {
    const engine = new PandocEpubEngine();
    if (!(await engine.isAvailable())) {
      t.skip("pandoc not installed locally");
      return;
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wx-pandoc-real-"));
    try {
      const bookDir = path.join(tmpDir, "books", "pandoc-smoke");
      const chaptersDir = path.join(bookDir, "chapters");
      const epubsDir = path.join(tmpDir, "epubs");
      await mkdir(chaptersDir, { recursive: true });

      const ch1 = `# Chapter 1: Dawn\n\nGain \\<System> buff for \\$50[^ch0001-1].\n\n---\n\n[^ch0001-1]: First note.\n`;
      const ch2 = `# Chapter 2: Dusk\n\nSecond chapter with another note[^ch0002-1].\n\n---\n\n[^ch0002-1]: Second note.\n`;
      await writeFile(path.join(chaptersDir, "0001-dawn.md"), ch1, "utf8");
      await writeFile(path.join(chaptersDir, "0002-dusk.md"), ch2, "utf8");

      const png1x1 = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      await writeFile(path.join(bookDir, "cover.png"), png1x1);

      const manifest: BookManifest = {
        version: 1,
        slug: "pandoc-smoke",
        sourceUrl: "https://example.com/novel/pandoc-smoke",
        metadata: {
          slug: "pandoc-smoke",
          title: 'Pandoc "Smoke": Path\\One',
          author: "Test Author",
          lang: "en",
          tags: ["Test"],
        },
        coverFile: "cover.png",
        updatedAt: new Date().toISOString(),
        chapters: [
          { index: 1, slug: "dawn", url: "https://example.com/1", title: "Chapter 1: Dawn", filename: "0001-dawn.md", status: "ok" },
          { index: 2, slug: "dusk", url: "https://example.com/2", title: "Chapter 2: Dusk", filename: "0002-dusk.md", status: "ok" },
        ],
      };
      await writeBookManifest(bookDir, manifest);

      const res = await compileBookToEpub(bookDir, { epubsDir, engine: "pandoc" });
      assert.equal(res.engine, "pandoc");
      assert.equal(res.skipped, false);
      assert.equal(res.validation?.valid, true);
      assert.equal(res.validation?.hasMimetypeFirst, true);
      assert.equal(res.validation?.mimetypeStoredUncompressed, true);
      assert.equal(res.validation?.hasContainerXml, true);
      assert.equal(res.validation?.hasOpf, true);
      assert.equal(res.validation?.chapterSpineCount, 2);
      assert.deepEqual(res.validation?.brokenLinks, []);
      assert.ok((res.validation?.xhtmlCount ?? 0) >= 2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
