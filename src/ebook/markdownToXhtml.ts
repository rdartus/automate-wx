import { stripIllegalXmlChars } from "../markdown/normalise.js";

export function escapeXml(text: string): string {
  return stripIllegalXmlChars(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface MarkdownXhtmlResult {
  title: string;
  bodyHtml: string;
}

interface FootnoteDef {
  label: string;
  body: string;
}

function unescapeMarkdownBackslash(text: string): string {
  return text.replace(/\\([\\*_`\[\]#|~^$<>()!.-])/g, "$1");
}

function sanitizeHref(href: string): string {
  const trimmed = href.trim();
  if (/^javascript:/i.test(trimmed)) {
    return "#";
  }
  return escapeXml(trimmed);
}

/**
 * Converts Markdown produced by `src/markdown` into strictly well-formed XHTML5
 * inline fragments, supporting code spans, images, links, footnotes, bold, italic,
 * strikethrough, and escaped characters.
 */
function renderInline(
  input: string,
  footnotes: ReadonlyMap<string, FootnoteDef>,
  usedFootnotes: string[],
  rewriteAssetPath?: (src: string) => string,
): string {
  let out = "";
  let i = 0;
  const len = input.length;

  while (i < len) {
    // Hard line break: trailing backslash + newline
    if (input[i] === "\\" && input[i + 1] === "\n") {
      out += "<br/>";
      i += 2;
      continue;
    }

    // Backslash escape
    if (input[i] === "\\" && i + 1 < len) {
      out += escapeXml(input[i + 1]);
      i += 2;
      continue;
    }

    // Inline code span
    if (input[i] === "`") {
      let tickLen = 1;
      while (input[i + tickLen] === "`") {
        tickLen += 1;
      }
      const fence = "`".repeat(tickLen);
      const end = input.indexOf(fence, i + tickLen);
      if (end !== -1) {
        let code = input.slice(i + tickLen, end);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ")) {
          code = code.slice(1, -1);
        }
        out += `<code>${escapeXml(code)}</code>`;
        i = end + tickLen;
        continue;
      }
    }

    // Image ![alt](src)
    if (input[i] === "!" && input[i + 1] === "[") {
      const closeBracket = findClosingBracket(input, i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(input, closeBracket + 1);
        if (closeParen !== -1) {
          const altRaw = input.slice(i + 2, closeBracket);
          const srcRaw = input.slice(closeBracket + 2, closeParen).trim();
          const finalSrc = rewriteAssetPath ? rewriteAssetPath(srcRaw) : srcRaw;
          out += `<img src="${escapeXml(finalSrc)}" alt="${escapeXml(unescapeMarkdownBackslash(altRaw))}"/>`;
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Footnote reference [^label]
    if (input[i] === "[" && input[i + 1] === "^") {
      const closeBracket = input.indexOf("]", i + 2);
      if (closeBracket !== -1 && input[closeBracket + 1] !== ":") {
        const label = input.slice(i + 2, closeBracket);
        if (footnotes.has(label)) {
          if (!usedFootnotes.includes(label)) {
            usedFootnotes.push(label);
          }
          const safeId = label.replace(/[^a-zA-Z0-9_-]/g, "_");
          const num = usedFootnotes.indexOf(label) + 1;
          out += `<a class="noteref" epub:type="noteref" href="#fn-${safeId}" id="fnref-${safeId}">${num}</a>`;
          i = closeBracket + 1;
          continue;
        }
      }
    }

    // Link [text](href)
    if (input[i] === "[") {
      const closeBracket = findClosingBracket(input, i);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(input, closeBracket + 1);
        if (closeParen !== -1) {
          const label = input.slice(i + 1, closeBracket);
          const href = input.slice(closeBracket + 2, closeParen).trim();
          const renderedLabel = renderInline(
            label,
            footnotes,
            usedFootnotes,
            rewriteAssetPath,
          );
          out += `<a href="${sanitizeHref(href)}">${renderedLabel}</a>`;
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bold + Italic ***...***
    if (input.startsWith("***", i)) {
      const end = findClosingDelimiter(input, i + 3, "***");
      if (end !== -1 && end > i + 3) {
        out += `<strong><em>${renderInline(input.slice(i + 3, end), footnotes, usedFootnotes, rewriteAssetPath)}</em></strong>`;
        i = end + 3;
        continue;
      }
    }

    // Bold **...**
    if (input.startsWith("**", i)) {
      const end = findClosingDelimiter(input, i + 2, "**");
      if (end !== -1 && end > i + 2) {
        out += `<strong>${renderInline(input.slice(i + 2, end), footnotes, usedFootnotes, rewriteAssetPath)}</strong>`;
        i = end + 2;
        continue;
      }
    }

    // Bold __...__
    if (input.startsWith("__", i) && isWordBoundaryBefore(input, i)) {
      const end = findClosingDelimiter(input, i + 2, "__");
      if (end !== -1 && end > i + 2 && isWordBoundaryAfter(input, end + 2)) {
        out += `<strong>${renderInline(input.slice(i + 2, end), footnotes, usedFootnotes, rewriteAssetPath)}</strong>`;
        i = end + 2;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (input.startsWith("~~", i)) {
      const end = findClosingDelimiter(input, i + 2, "~~");
      if (end !== -1 && end > i + 2) {
        out += `<del>${renderInline(input.slice(i + 2, end), footnotes, usedFootnotes, rewriteAssetPath)}</del>`;
        i = end + 2;
        continue;
      }
    }

    // Italic *...* (skips nested **...** runs so `*a **b** c*` renders properly)
    if (input[i] === "*" && input[i + 1] !== " " && input[i + 1] !== undefined) {
      const end = findClosingSingleEmphasis(input, i + 1, "*");
      if (end !== -1 && end > i + 1 && input[end - 1] !== " ") {
        out += `<em>${renderInline(input.slice(i + 1, end), footnotes, usedFootnotes, rewriteAssetPath)}</em>`;
        i = end + 1;
        continue;
      }
    }

    // Italic _..._ (requires non-alphanumeric boundaries so snake_case stays literal)
    if (
      input[i] === "_" &&
      input[i + 1] !== " " &&
      input[i + 1] !== "_" &&
      input[i + 1] !== undefined &&
      isWordBoundaryBefore(input, i)
    ) {
      const end = findClosingSingleEmphasis(input, i + 1, "_");
      if (
        end !== -1 &&
        end > i + 1 &&
        input[end - 1] !== " " &&
        isWordBoundaryAfter(input, end + 1)
      ) {
        out += `<em>${renderInline(input.slice(i + 1, end), footnotes, usedFootnotes, rewriteAssetPath)}</em>`;
        i = end + 1;
        continue;
      }
    }

    // Plain newline inside paragraph
    if (input[i] === "\n") {
      out += " ";
      i += 1;
      continue;
    }

    out += escapeXml(input[i]);
    i += 1;
  }

  return out;
}

function findClosingBracket(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === "[") {
      depth += 1;
    } else if (text[i] === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findClosingParen(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === "(") {
      depth += 1;
    } else if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[a-zA-Z0-9]/.test(ch));
}

function isWordBoundaryBefore(text: string, index: number): boolean {
  return !isWordChar(text[index - 1]);
}

function isWordBoundaryAfter(text: string, index: number): boolean {
  return !isWordChar(text[index]);
}

function findClosingDelimiter(text: string, from: number, delim: string): number {
  for (let i = from; i <= text.length - delim.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text.startsWith(delim, i)) {
      return i;
    }
  }
  return -1;
}

/**
 * Finds the closing single emphasis marker (`*` or `_`), skipping paired
 * double/triple markers (`**` / `***` / `__`) so nested bold-inside-italic works.
 */
function findClosingSingleEmphasis(
  text: string,
  from: number,
  marker: "*" | "_",
): number {
  const double = marker + marker;
  let nestedDoubleOpen = false;
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text.startsWith(marker + marker + marker, i)) {
      if (nestedDoubleOpen) {
        // Closing `**` followed immediately by closing `*`
        return i + 2;
      }
      i += 2;
      continue;
    }
    if (text.startsWith(double, i)) {
      nestedDoubleOpen = !nestedDoubleOpen;
      i += 1;
      continue;
    }
    if (text[i] === marker && !nestedDoubleOpen) {
      return i;
    }
  }
  return -1;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += trimmed[i];
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function extractFootnoteDefs(lines: string[]): {
  bodyLines: string[];
  footnotes: Map<string, FootnoteDef>;
} {
  const bodyLines: string[] = [];
  const footnotes = new Map<string, FootnoteDef>();

  for (let i = 0; i < lines.length; i += 1) {
    const match = /^\[\^([^\]]+)\]:\s?(.*)$/.exec(lines[i]);
    if (!match) {
      bodyLines.push(lines[i]);
      continue;
    }
    const label = match[1];
    const parts: string[] = [match[2]];
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (/^( {2,}|\t)/.test(next)) {
        parts.push(next.replace(/^( {2,4}|\t)/, ""));
        i += 1;
      } else if (
        next.trim() === "" &&
        i + 2 < lines.length &&
        /^( {2,}|\t)/.test(lines[i + 2])
      ) {
        parts.push("");
        i += 1;
      } else {
        break;
      }
    }
    footnotes.set(label, { label, body: parts.join("\n").trim() });
  }

  return { bodyLines, footnotes };
}

function renderListLines(
  lines: string[],
  footnotes: ReadonlyMap<string, FootnoteDef>,
  usedFootnotes: string[],
  rewriteAssetPath?: (src: string) => string,
): string {
  interface Item {
    indent: number;
    ordered: boolean;
    text: string;
  }
  const items: Item[] = [];
  for (const line of lines) {
    const m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (!m) {
      if (items.length > 0) {
        items[items.length - 1].text += `\n${line.trim()}`;
      }
      continue;
    }
    items.push({
      indent: m[1].replace(/\t/g, "  ").length,
      ordered: /\d+\./.test(m[2]),
      text: m[3],
    });
  }

  const build = (startIdx: number, minIndent: number): [string, number] => {
    if (startIdx >= items.length) {
      return ["", startIdx];
    }
    let out = "";
    let idx = startIdx;
    while (idx < items.length && items[idx].indent >= minIndent) {
      const currentOrdered = items[idx].ordered;
      const tag = currentOrdered ? "ol" : "ul";
      out += `<${tag}>\n`;
      while (
        idx < items.length &&
        items[idx].indent >= minIndent &&
        (items[idx].indent > minIndent || items[idx].ordered === currentOrdered)
      ) {
        const item = items[idx];
        if (item.indent > minIndent) {
          const [nested, nextIdx] = build(idx, item.indent);
          out += nested;
          idx = nextIdx;
          continue;
        }
        const content = renderInline(
          item.text,
          footnotes,
          usedFootnotes,
          rewriteAssetPath,
        );
        idx += 1;
        if (idx < items.length && items[idx].indent > minIndent) {
          const [nested, nextIdx] = build(idx, items[idx].indent);
          out += `<li>${content}\n${nested}</li>\n`;
          idx = nextIdx;
        } else {
          out += `<li>${content}</li>\n`;
        }
      }
      out += `</${tag}>\n`;
    }
    return [out, idx];
  };

  if (items.length === 0) {
    return "";
  }
  return build(0, items[0].indent)[0];
}

function renderBlocks(
  bodyLines: string[],
  footnotes: ReadonlyMap<string, FootnoteDef>,
  usedFootnotes: string[],
  rewriteAssetPath?: (src: string) => string,
  onTitle?: (title: string) => void,
): string[] {
  const blocks: string[] = [];

  let i = 0;
  while (i < bodyLines.length) {
    const line = bodyLines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^(`{3,}|~{3,})([^\s]*)/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2];
      const codeLines: string[] = [];
      i += 1;
      while (i < bodyLines.length) {
        const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        if (closeRe.test(bodyLines[i])) {
          i += 1;
          break;
        }
        codeLines.push(bodyLines[i]);
        i += 1;
      }
      const cls = lang ? ` class="language-${escapeXml(lang)}"` : "";
      blocks.push(`<pre><code${cls}>${escapeXml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawText = headingMatch[2].trim();
      if (level === 1 && onTitle) {
        onTitle(unescapeMarkdownBackslash(rawText));
      }
      blocks.push(
        `<h${level}>${renderInline(rawText, footnotes, usedFootnotes, rewriteAssetPath)}</h${level}>`,
      );
      i += 1;
      continue;
    }

    // Scene break
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push("<hr/>");
      i += 1;
      continue;
    }

    // Blockquote (recursively parses inner lists, headings, code blocks, nested quotes)
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < bodyLines.length && bodyLines[i].trim().startsWith(">")) {
        quoteLines.push(bodyLines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const innerBlocks = renderBlocks(
        quoteLines,
        footnotes,
        usedFootnotes,
        rewriteAssetPath,
      );
      blocks.push(`<blockquote>\n${innerBlocks.join("\n")}\n</blockquote>`);
      continue;
    }

    // Pipe table
    if (
      trimmed.includes("|") &&
      i + 1 < bodyLines.length &&
      isTableSeparatorLine(bodyLines[i + 1])
    ) {
      const headerCells = splitTableRow(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (
        i < bodyLines.length &&
        bodyLines[i].trim().includes("|") &&
        bodyLines[i].trim() !== ""
      ) {
        bodyRows.push(splitTableRow(bodyLines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headerCells
        .map(
          (c) =>
            `<th>${renderInline(c, footnotes, usedFootnotes, rewriteAssetPath)}</th>`,
        )
        .join("")}</tr></thead>`;
      const tbody =
        bodyRows.length > 0
          ? `<tbody>${bodyRows
              .map(
                (r) =>
                  `<tr>${r
                    .map(
                      (c) =>
                        `<td>${renderInline(c, footnotes, usedFootnotes, rewriteAssetPath)}</td>`,
                    )
                    .join("")}</tr>`,
              )
              .join("")}</tbody>`
          : "";
      blocks.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    // List
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const listLines: string[] = [];
      while (i < bodyLines.length && /^\s*([-*]|\d+\.)\s+/.test(bodyLines[i])) {
        listLines.push(bodyLines[i]);
        i += 1;
      }
      blocks.push(
        renderListLines(
          listLines,
          footnotes,
          usedFootnotes,
          rewriteAssetPath,
        ),
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < bodyLines.length) {
      const current = bodyLines[i];
      const curTrim = current.trim();
      if (!curTrim) {
        break;
      }
      if (
        /^#{1,6}\s+/.test(curTrim) ||
        /^(`{3,}|~{3,})/.test(curTrim) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(curTrim) ||
        curTrim.startsWith(">") ||
        /^\s*([-*]|\d+\.)\s+/.test(current)
      ) {
        break;
      }
      paraLines.push(current);
      i += 1;
    }
    const paraRaw = paraLines.join("\n").trim();
    if (paraRaw) {
      blocks.push(
        `<p>${renderInline(paraRaw, footnotes, usedFootnotes, rewriteAssetPath)}</p>`,
      );
    }
  }

  return blocks;
}

/**
 * Converts a chapter Markdown document into an XHTML5 body fragment + extracted title.
 */
export function markdownToXhtmlFragment(
  markdown: string,
  fallbackTitle: string,
  options: { rewriteAssetPath?: (src: string) => string } = {},
): MarkdownXhtmlResult {
  const rawLines = stripIllegalXmlChars(markdown).replace(/\r\n?/g, "\n").split("\n");
  const { bodyLines, footnotes } = extractFootnoteDefs(rawLines);
  const usedFootnotes: string[] = [];
  let extractedTitle: string | undefined;

  const blocks = renderBlocks(
    bodyLines,
    footnotes,
    usedFootnotes,
    options.rewriteAssetPath,
    (title) => {
      if (!extractedTitle) {
        extractedTitle = title;
      }
    },
  );

  // Strip trailing <hr/> right before footnotes section to avoid double divider
  if (usedFootnotes.length > 0 && blocks.length > 0 && blocks[blocks.length - 1] === "<hr/>") {
    blocks.pop();
  }

  // Append EPUB3 footnotes section
  if (usedFootnotes.length > 0) {
    const notesHtml: string[] = [];
    for (let idx = 0; idx < usedFootnotes.length; idx += 1) {
      const label = usedFootnotes[idx];
      const def = footnotes.get(label);
      if (!def) {
        continue;
      }
      const safeId = label.replace(/[^a-zA-Z0-9_-]/g, "_");
      const paras = def.body
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => renderInline(p, new Map(), [], options.rewriteAssetPath));
      const bodyJoined = paras.length > 0 ? paras.join("<br/>") : "";
      notesHtml.push(
        `<aside class="footnote" epub:type="footnote" id="fn-${safeId}"><p><a href="#fnref-${safeId}">${idx + 1}.</a> ${bodyJoined}</p></aside>`,
      );
    }
    blocks.push(
      `<section class="footnotes" epub:type="footnotes">\n${notesHtml.join("\n")}\n</section>`,
    );
  }

  return {
    title: extractedTitle || fallbackTitle,
    bodyHtml: blocks.join("\n"),
  };
}

/**
 * Wraps an XHTML5 body fragment in a full valid EPUB3 XHTML document.
 */
export function wrapXhtmlDocument(options: {
  title: string;
  lang: string;
  cssHref: string;
  bodyHtml: string;
  bodyClass?: string;
}): string {
  const cls = options.bodyClass ? ` class="${escapeXml(options.bodyClass)}"` : "";
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(options.lang)}" lang="${escapeXml(options.lang)}">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(options.title)}</title>
  <link rel="stylesheet" type="text/css" href="${escapeXml(options.cssHref)}"/>
</head>
<body${cls}>
${options.bodyHtml}
</body>
</html>
`;
}
