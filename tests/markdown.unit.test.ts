import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { convertHtmlToMarkdown } from "../src/markdown/htmlToMarkdown.js";
import { decodeHtmlEntities, parseHtml } from "../src/markdown/htmlParser.js";
import { normalizeMarkdown } from "../src/markdown/normalise.js";
import { escapeMarkdown, wrapInlineEmphasis } from "../src/markdown/escape.js";

describe("markdown escaping and inline helpers", () => {
  it("escapes Pandoc/Markdown metacharacters including <System> and $math$", () => {
    const escaped = escapeMarkdown("Gain $50 and lose $100 for <System> *buff* _v2_ #1 | a~b^c");
    assert.ok(escaped.includes("\\$50"));
    assert.ok(escaped.includes("\\$100"));
    assert.ok(escaped.includes("\\<System>"));
    assert.ok(escaped.includes("\\*buff\\*"));
    assert.ok(escaped.includes("\\_v2\\_"));
    assert.ok(escaped.includes("\\#1"));
    assert.ok(escaped.includes("\\|"));
    assert.ok(escaped.includes("\\~"));
    assert.ok(escaped.includes("\\^"));
  });

  it("moves whitespace outside emphasis markers and strips empty markers", () => {
    assert.equal(wrapInlineEmphasis("  hello world  ", "*"), "  *hello world*  ");
    assert.equal(wrapInlineEmphasis("   ", "**"), "   ");
    assert.equal(wrapInlineEmphasis("", "**"), "");
    assert.equal(wrapInlineEmphasis("strike", "~~"), "~~strike~~");
  });

  it("decodes named, decimal, and hex HTML entities including accented Latin characters", () => {
    assert.equal(
      decodeHtmlEntities("A &amp; B &mdash; &ldquo;hi&rdquo; &#39;ok&#39; &#x2192; &Eacute;l&egrave;ve &ccedil;a &oelig;uvre"),
      "A & B — “hi” 'ok' → Élève ça œuvre",
    );
  });
});

describe("HTML parser", () => {
  it("strips scripts, styles, comments and implicitly closes paragraphs", () => {
    const ast = parseHtml(
      `<!-- comment --><script>alert(1)</script><style>.a{}</style><p>First<p>Second</p>`,
    );
    const pTags = ast.children.filter((n) => n.type === "element" && n.tag === "p");
    assert.equal(pTags.length, 2);
  });
});

describe("convertHtmlToMarkdown", () => {
  it("handles inline styles, Tailwind classes, empty tags, and boundary spaces", () => {
    const html = `
      <p>Hello <span style="font-weight: bold">world</span> and <span class="italic">friend</span><strong>   </strong>.</p>
      <p><span style="font-weight: 700; font-style: italic"> Important </span>note with <del>old</del> text.</p>
    `;
    const md = convertHtmlToMarkdown(html);
    assert.ok(md.includes("Hello **world** and *friend*."));
    assert.ok(!md.includes("****"));
    assert.ok(md.includes("***Important*** note with ~~old~~ text."));
  });

  it("preserves scene breaks, hard line breaks, blockquotes, and escapes literal >", () => {
    const html = `
      <p>Line one<br/>Line two</p>
      <hr/>
      <p>&gt; Not a blockquote</p>
      <blockquote><p>Real quote</p></blockquote>
    `;
    const md = convertHtmlToMarkdown(html);
    assert.ok(md.includes("Line one\\\nLine two"));
    assert.ok(md.includes("\n\n---\n\n"));
    assert.ok(md.includes("\\> Not a blockquote"));
    assert.ok(md.includes("> Real quote"));
  });

  it("demotes embedded headings when chapterTitle is provided without duplicating matching H1", () => {
    const html = `<h1>Chapter 1: Dawn</h1><h2>Section A</h2><p>Body text.</p>`;
    const md = convertHtmlToMarkdown(html, {
      chapterId: "ch0001",
      chapterTitle: "Chapter 1: Dawn",
      demoteHeadings: true,
    });
    assert.equal((md.match(/^# /gm) ?? []).length, 1);
    assert.ok(md.startsWith("# Chapter 1: Dawn\n\n"));
    assert.ok(md.includes("### Section A"));

    const htmlNoTitle = `<p>Opening paragraph.</p><h2>Subtitle</h2>`;
    const md2 = convertHtmlToMarkdown(htmlNoTitle, {
      chapterId: "ch0002",
      chapterTitle: "Chapter 2: Dusk",
      demoteHeadings: true,
    });
    assert.ok(md2.startsWith("# Chapter 2: Dusk\n\n"));
    assert.ok(md2.includes("### Subtitle"));
  });

  it("renders nested lists, LitRPG pipe tables, and fenced code blocks", () => {
    const html = `
      <ul>
        <li>Parent
          <ol>
            <li>Child one</li>
            <li>Child two</li>
          </ol>
        </li>
      </ul>
      <table>
        <thead><tr><th>Stat</th><th>Value</th></tr></thead>
        <tbody><tr><td>STR</td><td>12 | +2</td></tr></tbody>
      </table>
      <pre><code class="language-txt">HP: 100/100\n  MP: 50/50</code></pre>
    `;
    const md = convertHtmlToMarkdown(html);
    assert.ok(md.includes("- Parent\n  1. Child one\n  2. Child two"));
    assert.ok(md.includes("| Stat | Value |"));
    assert.ok(md.includes("| --- | --- |"));
    assert.ok(md.includes("| STR | 12 \\| +2 |"));
    assert.ok(md.includes("```txt\nHP: 100/100\n  MP: 50/50\n```"));
  });

  it("namespaces footnotes per chapter, keeps external links, drops backlinks, and indents continuations", () => {
    const html = `
      <p>The dao<sup id="footnote-ref-1"><a href="#footnote-1">1</a></sup> is profound.</p>
      <div id="footnote-1"><a href="#footnote-ref-1">↑</a> 1. Literally <em>the way</em>; see <a href="https://example.org/dao">notes</a>.<br/>Second line.</div>
    `;
    const md = convertHtmlToMarkdown(html, { chapterId: "ch0007" });
    assert.ok(md.includes("The dao[^ch0007-1] is profound."));
    assert.ok(md.includes("[^ch0007-1]: Literally *the way*; see [notes](https://example.org/dao).\\"));
    assert.ok(md.includes("\n    Second line."));
    assert.ok(!md.includes("↑"));
    // Reference must not be shadowed by footnote definition stripping
    assert.ok(md.includes("---\n\n[^ch0007-1]:"));
  });

  it("normalizes blank lines and strips leading/trailing --- while preserving indentation", () => {
    const normalized = normalizeMarkdown(
      "---\n\n\nPara 1   \n\n\n---\n\n---\n\n- A\n  - B\n\n[^ch1-1]: Note\n    cont\n\n---\n",
    );
    assert.equal(
      normalized,
      "Para 1\n\n---\n\n- A\n  - B\n\n[^ch1-1]: Note\n    cont\n",
    );
  });
});
