import type { Locator } from "patchright";
import { escapeMarkdown } from "./escape.js";
import { extractFootnotes, formatFootnoteDefinition } from "./footnotes.js";
import { parseHtml } from "./htmlParser.js";
import { normalizeMarkdown } from "./normalise.js";
import { renderChildren } from "./renderer.js";
import type { HtmlToMarkdownOptions } from "./types.js";

function normalizeForTitleComparison(value: string): string {
  return value
    .toLowerCase()
    .replace(/\\(.)/g, "$1")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Pure Node HTML -> Markdown converter designed for WX chapters and EPUB generation.
 */
export function convertHtmlToMarkdown(
  html: string,
  options: HtmlToMarkdownOptions = {},
): string {
  if (!html || !html.trim()) {
    return "";
  }

  const root = parseHtml(html);

  const context = extractFootnotes(
    root,
    (node, ctx) => renderChildren(node, ctx, { skipFootnotes: false }),
    options.chapterId,
    { options },
  );
  context.options = options;

  let markdown = renderChildren(root, context, { skipFootnotes: true }).trim();

  if (options.chapterTitle && options.chapterTitle.trim()) {
    const cleanTitle = options.chapterTitle.trim();
    const firstHeadingMatch = markdown.match(/^(#{1,2})\s+(.+?)(?:\n|$)/);
    const alreadyHasSameHeading = firstHeadingMatch
      ? normalizeForTitleComparison(firstHeadingMatch[2]) ===
        normalizeForTitleComparison(cleanTitle)
      : false;

    if (alreadyHasSameHeading && firstHeadingMatch) {
      if (firstHeadingMatch[1] === "##") {
        markdown = markdown.replace(/^##(\s+)/, "#$1");
      }
    } else {
      const heading = `# ${escapeMarkdown(cleanTitle, { escapeAngleBrackets: true })}`;
      markdown = markdown ? `${heading}\n\n${markdown}` : heading;
    }
  }

  if (context.footnoteOrder.length > 0) {
    const footnoteBlocks: string[] = [];
    for (const id of context.footnoteOrder) {
      const note = context.footnotes.get(id);
      if (!note) {
        continue;
      }
      footnoteBlocks.push(formatFootnoteDefinition(note.label, note.markdown));
    }
    if (footnoteBlocks.length > 0) {
      markdown = `${markdown}\n\n---\n\n${footnoteBlocks.join("\n\n")}`;
    }
  }

  if (!markdown.trim()) {
    return "";
  }

  return normalizeMarkdown(markdown);
}

/**
 * Extracts visible chapter HTML from a Patchright Locator using a 100% self-contained
 * browser function (no external imports or closures), then converts it to Markdown in Node.
 */
export async function htmlToMarkdown(
  locator: Locator,
  options: HtmlToMarkdownOptions = {},
): Promise<string> {
  const excludeSelectors = options.excludeSelectors ?? [];
  const cleanHtml = await locator.evaluate((root, excludes: string[]) => {
    const SKIP_TAGS = new Set([
      "SCRIPT",
      "STYLE",
      "NOSCRIPT",
      "TEMPLATE",
      "SVG",
      "IFRAME",
      "BUTTON",
      "AUDIO",
      "VIDEO",
      "CANVAS",
      "NAV",
      "FOOTER",
    ]);

    const VOID_TAGS = new Set(["BR", "HR", "IMG"]);

    const KEEP_ATTRS = new Set([
      "id",
      "href",
      "src",
      "data-src",
      "alt",
      "class",
      "style",
      "start",
      "title",
      "aria-hidden",
      "hidden",
    ]);

    // Iterative stack traversal avoids inner named functions (which esbuild/tsx
    // wraps with `__name(...)`, causing ReferenceError inside browser evaluate()).
    const parts: string[] = [];
    const stack: Array<{ node: Node; closeTag?: string }> = [];

    for (let i = root.childNodes.length - 1; i >= 0; i -= 1) {
      stack.push({ node: root.childNodes[i] });
    }

    while (stack.length > 0) {
      const item = stack.pop()!;
      if (item.closeTag !== undefined) {
        parts.push(item.closeTag);
        continue;
      }

      const node = item.node;
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(
          (node.textContent || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;"),
        );
        continue;
      }

      if (!(node instanceof Element)) {
        continue;
      }

      if (SKIP_TAGS.has(node.tagName)) {
        continue;
      }

      if (excludes.length > 0) {
        let excluded = false;
        for (let s = 0; s < excludes.length; s += 1) {
          try {
            if (node.matches(excludes[s])) {
              excluded = true;
              break;
            }
          } catch {
            // Ignore unsupported selector syntax
          }
        }
        if (excluded) {
          continue;
        }
      }

      if (node.hasAttribute("hidden")) {
        continue;
      }
      if ((node.getAttribute("aria-hidden") || "").toLowerCase() === "true") {
        continue;
      }
      if (
        node.classList &&
        (node.classList.contains("sr-only") ||
          node.classList.contains("visually-hidden"))
      ) {
        continue;
      }
      if (node instanceof HTMLElement) {
        const computed = window.getComputedStyle(node);
        if (
          computed.display === "none" ||
          computed.visibility === "hidden" ||
          computed.opacity === "0"
        ) {
          continue;
        }
      }

      const tag = node.tagName.toLowerCase();
      let attrs = "";
      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        if (KEEP_ATTRS.has(name)) {
          const escaped = attr.value
            .replace(/&/g, "&amp;")
            .replace(/"/g, "&quot;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
          attrs += ` ${name}="${escaped}"`;
        }
      }

      if (VOID_TAGS.has(node.tagName)) {
        parts.push(`<${tag}${attrs} />`);
        continue;
      }

      parts.push(`<${tag}${attrs}>`);
      stack.push({ node, closeTag: `</${tag}>` });
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node.childNodes[i] });
      }
    }

    return parts.join("");
  }, excludeSelectors);

  return convertHtmlToMarkdown(cleanHtml, options);
}
