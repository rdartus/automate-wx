import {
  cleanInlineText,
  escapeInlineCode,
  escapeLeadingBlockquotes,
  escapeMarkdown,
  wrapInlineEmphasis,
} from "./escape.js";
import type { HtmlElementNode, HtmlNode, RenderContext } from "./types.js";

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "hr",
  "section",
  "article",
  "aside",
  "main",
  "header",
  "footer",
  "figure",
  "figcaption",
]);

function isHiddenElement(node: HtmlElementNode): boolean {
  if ("hidden" in node.attrs) {
    return true;
  }
  if ((node.attrs["aria-hidden"] ?? "").toLowerCase() === "true") {
    return true;
  }
  if (
    node.classes.some(
      (c) =>
        c === "sr-only" ||
        c === "visually-hidden" ||
        c === "hidden" ||
        c === "d-none",
    )
  ) {
    return true;
  }
  if (node.style.display === "none" || node.style.visibility === "hidden") {
    return true;
  }
  if (node.style.opacity === "0") {
    return true;
  }
  return false;
}

function isFootnoteDefinition(node: HtmlElementNode): boolean {
  const id = node.attrs.id ?? "";
  return id.startsWith("footnote-") && !id.startsWith("footnote-ref-");
}

function resolveUrl(rawUrl: string | undefined, baseUrl: string | undefined): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^data:|^mailto:/i.test(trimmed) || /^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (baseUrl) {
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function isBoldElement(node: HtmlElementNode): boolean {
  if (node.tag === "strong" || node.tag === "b") {
    return true;
  }
  const weight = node.style["font-weight"];
  if (weight) {
    if (weight === "bold" || weight === "bolder") {
      return true;
    }
    const parsed = Number.parseInt(weight, 10);
    if (Number.isFinite(parsed) && parsed >= 600) {
      return true;
    }
  }
  return node.classes.some(
    (c) =>
      c === "font-bold" ||
      c === "font-semibold" ||
      c === "font-extrabold" ||
      c === "font-black" ||
      c === "bold",
  );
}

function isItalicElement(node: HtmlElementNode): boolean {
  if (node.tag === "i" || node.tag === "em") {
    return true;
  }
  const fontStyle = node.style["font-style"];
  if (fontStyle === "italic" || fontStyle === "oblique") {
    return true;
  }
  return node.classes.some((c) => c === "italic");
}

function isStrikethroughElement(node: HtmlElementNode): boolean {
  if (node.tag === "del" || node.tag === "s" || node.tag === "strike") {
    return true;
  }
  const deco = node.style["text-decoration"] ?? node.style["text-decoration-line"];
  if (deco && deco.includes("line-through")) {
    return true;
  }
  return node.classes.some((c) => c === "line-through");
}

function extractRawText(node: HtmlNode): string {
  if (node.type === "text") {
    return node.text;
  }
  return node.children.map(extractRawText).join("");
}

function registerFootnoteRef(id: string, context: RenderContext): string | null {
  const note = context.footnotes.get(id);
  if (!note) {
    return null;
  }
  if (!context.footnoteOrder.includes(id)) {
    context.footnoteOrder.push(id);
  }
  return `[^${note.label}]`;
}

function findFirstAnchorHref(node: HtmlElementNode): string | undefined {
  if (node.tag === "a" && node.attrs.href) {
    return node.attrs.href;
  }
  for (const child of node.children) {
    if (child.type === "element") {
      const found = findFirstAnchorHref(child);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

function applyInlineStyles(node: HtmlElementNode, content: string): string {
  const strike = isStrikethroughElement(node);
  const italic = isItalicElement(node);
  const bold = isBoldElement(node);

  // Drop empty/whitespace-only formatting tags (e.g. `<strong>   </strong>`) so
  // they never emit empty `****` markers or stray spaces before punctuation.
  if ((strike || italic || bold) && content.trim() === "") {
    return "";
  }

  let out = content;
  if (strike) {
    out = wrapInlineEmphasis(out, "~~");
  }
  if (italic) {
    out = wrapInlineEmphasis(out, "*");
  }
  if (bold) {
    out = wrapInlineEmphasis(out, "**");
  }
  return out;
}

function renderList(node: HtmlElementNode, ordered: boolean, context: RenderContext): string {
  const depth = context.listStack.length;
  const indent = "  ".repeat(depth);
  const startAttr = ordered ? Number.parseInt(node.attrs.start ?? "1", 10) : 1;
  const frame = {
    ordered,
    index: Number.isFinite(startAttr) && startAttr >= 1 ? startAttr : 1,
  };
  context.listStack.push(frame);

  const items: string[] = [];
  for (const child of node.children) {
    if (child.type !== "element" || child.tag !== "li") {
      continue;
    }
    const marker = ordered ? `${frame.index}. ` : "- ";
    frame.index += 1;

    const childParts: string[] = [];
    const nestedLists: string[] = [];
    for (const liChild of child.children) {
      if (
        liChild.type === "element" &&
        (liChild.tag === "ul" || liChild.tag === "ol")
      ) {
        nestedLists.push(renderList(liChild, liChild.tag === "ol", context));
      } else {
        childParts.push(renderNode(liChild, context, { skipFootnotes: true }));
      }
    }

    const bodyText = childParts
      .join("")
      .replace(/[ \t]+\n/g, "\n")
      .trim()
      .replace(/\n{2,}/g, `\n\n${indent}  `);

    const line = `${indent}${marker}${bodyText}`;
    if (nestedLists.length > 0) {
      items.push(`${line}\n${nestedLists.join("\n")}`);
    } else {
      items.push(line);
    }
  }

  context.listStack.pop();
  if (items.length === 0) {
    return "";
  }
  return depth === 0 ? `\n\n${items.join("\n")}\n\n` : items.join("\n");
}

function collectTableRows(node: HtmlElementNode, out: HtmlElementNode[]): void {
  for (const child of node.children) {
    if (child.type !== "element") {
      continue;
    }
    if (child.tag === "tr") {
      out.push(child);
    } else if (
      child.tag === "thead" ||
      child.tag === "tbody" ||
      child.tag === "tfoot"
    ) {
      collectTableRows(child, out);
    }
  }
}

function renderTable(node: HtmlElementNode, context: RenderContext): string {
  const rowNodes: HtmlElementNode[] = [];
  collectTableRows(node, rowNodes);
  if (rowNodes.length === 0) {
    return "";
  }

  const rows: string[][] = [];
  for (const tr of rowNodes) {
    const cells: string[] = [];
    for (const cell of tr.children) {
      if (cell.type !== "element" || (cell.tag !== "th" && cell.tag !== "td")) {
        continue;
      }
      const rendered = renderChildren(cell, context, { skipFootnotes: true })
        .replace(/\n+/g, " ")
        .trim()
        .replace(/(?<!\\)\|/g, "\\|");
      cells.push(rendered);
    }
    if (cells.length > 0) {
      rows.push(cells);
    }
  }

  if (rows.length === 0) {
    return "";
  }

  const colCount = Math.max(...rows.map((r) => r.length));
  const padRow = (r: string[]): string => {
    const padded = [...r];
    while (padded.length < colCount) {
      padded.push("");
    }
    return `| ${padded.join(" | ")} |`;
  };

  const header = padRow(rows[0]);
  const separator = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map(padRow);
  return `\n\n${[header, separator, ...body].join("\n")}\n\n`;
}

function hasDirectBlockChild(node: HtmlElementNode): boolean {
  return node.children.some(
    (child) => child.type === "element" && BLOCK_TAGS.has(child.tag),
  );
}

function renderParagraphLike(
  inner: string,
  context: RenderContext,
): string {
  const trimmed = inner
    .replace(/^[ \t]+/gm, (ws, offset: number, full: string) => {
      // Preserve indentation only after a hard break or newline inside list/code
      return offset > 0 && full[offset - 1] === "\n" ? "" : ws;
    })
    .trim();
  if (!trimmed) {
    return "";
  }
  const safe = context.options.preserveLiteralBlockquotes
    ? trimmed
    : escapeLeadingBlockquotes(trimmed);
  return `\n\n${safe}\n\n`;
}

export interface RenderOptions {
  skipFootnotes?: boolean;
}

export function renderChildren(
  parent: HtmlElementNode,
  context: RenderContext,
  options: RenderOptions = {},
): string {
  let markdown = "";
  for (const child of parent.children) {
    markdown += renderNode(child, context, options);
  }
  return markdown;
}

function renderNode(
  node: HtmlNode,
  context: RenderContext,
  options: RenderOptions = {},
): string {
  if (node.type === "text") {
    if (context.inPre) {
      return node.text.replace(/\r\n?/g, "\n");
    }
    return escapeMarkdown(cleanInlineText(node.text));
  }

  if (isHiddenElement(node)) {
    return "";
  }

  if (options.skipFootnotes && isFootnoteDefinition(node)) {
    return "";
  }

  const id = node.attrs.id ?? "";

  // Footnote reference wrapper (e.g. <sup id="footnote-ref-1"><a href="#footnote-1">...</a></sup>)
  if (id.startsWith("footnote-ref-")) {
    const href = findFirstAnchorHref(node);
    if (href && href.startsWith("#")) {
      const ref = registerFootnoteRef(href.slice(1), context);
      if (ref) {
        return ref;
      }
    }
    return "";
  }

  // Hard break
  if (node.tag === "br") {
    return context.inPre ? "\n" : "\\\n";
  }

  // Scene break
  if (node.tag === "hr") {
    return "\n\n---\n\n";
  }

  // Fenced code block
  if (node.tag === "pre") {
    const codeChild = node.children.find(
      (c): c is HtmlElementNode => c.type === "element" && c.tag === "code",
    );
    const langMatch = (codeChild?.attrs.class ?? node.attrs.class ?? "").match(
      /(?:language|lang)-([a-zA-Z0-9_+-]+)/,
    );
    const lang = langMatch?.[1] ?? "";
    const raw = extractRawText(codeChild ?? node).replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    const fence = raw.includes("```") ? "````" : "```";
    return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`;
  }

  // Inline code
  if (node.tag === "code" && !context.inPre) {
    return escapeInlineCode(extractRawText(node));
  }

  // Lists
  if (node.tag === "ul") {
    return renderList(node, false, context);
  }
  if (node.tag === "ol") {
    return renderList(node, true, context);
  }

  // Tables
  if (node.tag === "table") {
    return renderTable(node, context);
  }

  // Images
  if (node.tag === "img") {
    const rawSrc = node.attrs.src ?? node.attrs["data-src"];
    const resolved = resolveUrl(rawSrc, context.options.baseUrl);
    if (!resolved) {
      return "";
    }
    const mapped =
      context.options.imageUrlMap?.get(resolved) ??
      (rawSrc ? context.options.imageUrlMap?.get(rawSrc) : undefined) ??
      resolved;
    const alt = escapeMarkdown((node.attrs.alt ?? "").trim(), {
      escapeAngleBrackets: true,
    });
    return `![${alt}](${mapped})`;
  }

  // Anchors / footnote links
  if (node.tag === "a") {
    const href = node.attrs.href ?? "";
    if (href.startsWith("#footnote-")) {
      const ref = registerFootnoteRef(href.slice(1), context);
      if (ref) {
        return ref;
      }
      return "";
    }

    const inner = renderChildren(node, context, options);
    const resolved = resolveUrl(href, context.options.baseUrl);
    if (!resolved || href.startsWith("#") || /^javascript:/i.test(href)) {
      return inner;
    }
    if (!inner.trim()) {
      return "";
    }
    return `[${inner}](${resolved})`;
  }

  // Headings
  if (/^h[1-6]$/.test(node.tag)) {
    const baseLevel = Number.parseInt(node.tag[1], 10);
    const level = Math.min(
      6,
      baseLevel + (context.options.demoteHeadings ? 1 : 0),
    );
    const inner = renderChildren(node, context, options)
      .replace(/\n+/g, " ")
      .trim();
    if (!inner) {
      return "";
    }
    return `\n\n${"#".repeat(level)} ${inner}\n\n`;
  }

  // Blockquote
  if (node.tag === "blockquote") {
    const inner = renderChildren(node, context, options).trim();
    if (!inner) {
      return "";
    }
    const quoted = inner
      .split("\n")
      .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
      .join("\n");
    return `\n\n${quoted}\n\n`;
  }

  const inner = renderChildren(node, context, options);

  // Paragraphs
  if (node.tag === "p") {
    return renderParagraphLike(inner, context);
  }

  // Generic block containers
  if (
    node.tag === "div" ||
    node.tag === "section" ||
    node.tag === "article" ||
    node.tag === "aside" ||
    node.tag === "main" ||
    node.tag === "header" ||
    node.tag === "footer" ||
    node.tag === "figure" ||
    node.tag === "figcaption"
  ) {
    if (hasDirectBlockChild(node)) {
      return `\n\n${inner.trim()}\n\n`;
    }
    return renderParagraphLike(inner, context);
  }

  // Inline formatting tags / styles / Tailwind classes
  return applyInlineStyles(node, inner);
}
