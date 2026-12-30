import type { Footnote, HtmlElementNode, HtmlNode, RenderContext } from "./types.js";

function isFootnoteDefinition(node: HtmlElementNode): boolean {
  const id = node.attrs.id ?? "";
  return id.startsWith("footnote-") && !id.startsWith("footnote-ref-");
}

function collectFootnoteNodes(node: HtmlElementNode, out: HtmlElementNode[]): void {
  for (const child of node.children) {
    if (child.type !== "element") {
      continue;
    }
    if (isFootnoteDefinition(child)) {
      out.push(child);
      continue;
    }
    collectFootnoteNodes(child, out);
  }
}

function cloneWithoutInternalBacklinks(node: HtmlElementNode): HtmlElementNode {
  const filteredChildren: HtmlNode[] = [];
  for (const child of node.children) {
    if (child.type === "element") {
      const href = child.attrs.href ?? "";
      if (child.tag === "a" && href.startsWith("#")) {
        continue;
      }
      filteredChildren.push(cloneWithoutInternalBacklinks(child));
    } else {
      filteredChildren.push(child);
    }
  }
  return { ...node, children: filteredChildren };
}

function extractRawText(node: HtmlNode): string {
  if (node.type === "text") {
    return node.text;
  }
  return node.children.map(extractRawText).join("");
}

/**
 * Formats a possibly multi-line footnote body with 4-space continuation indentation
 * as required by Pandoc and PHP Markdown Extra footnotes.
 */
export function formatFootnoteDefinition(label: string, body: string): string {
  const trimmed = body.trim().replace(/\r\n?/g, "\n");
  if (!trimmed) {
    return `[^${label}]:`;
  }
  const lines = trimmed.split("\n");
  const head = `[^${label}]: ${lines[0].trimStart()}`;
  if (lines.length === 1) {
    return head;
  }
  const rest = lines
    .slice(1)
    .map((line) => (line.trim() === "" ? "" : `    ${line.trimStart()}`));
  return [head, ...rest].join("\n");
}

/**
 * Extracts footnote definitions from the AST without mutating it, preserving
 * external links and inline formatting while removing internal backlinks.
 */
export function extractFootnotes(
  root: HtmlElementNode,
  renderBody: (node: HtmlElementNode, context: RenderContext) => string,
  chapterId?: string,
  baseContext?: Partial<RenderContext>,
): RenderContext {
  const footnotes = new Map<string, Footnote>();
  const context: RenderContext = {
    footnotes,
    footnoteOrder: [],
    options: baseContext?.options ?? {},
    inPre: false,
    listStack: [],
  };

  const found: HtmlElementNode[] = [];
  collectFootnoteNodes(root, found);

  for (const div of found) {
    const id = div.attrs.id;
    if (!id) {
      continue;
    }

    const cleaned = cloneWithoutInternalBacklinks(div);
    const rawText = extractRawText(cleaned);
    const number =
      rawText.match(/^\s*(\d+)/)?.[1] ?? id.replace(/^footnote-/, "");
    const safePrefix = chapterId
      ? chapterId.replace(/[^a-zA-Z0-9_-]/g, "")
      : "";
    const label = safePrefix ? `${safePrefix}-${number}` : number;

    let rendered = renderBody(cleaned, context)
      .replace(/^\s*\d+[.)]?\s*/, "")
      .trim();

    // Collapse excess blank lines inside footnote while preserving paragraph breaks
    rendered = rendered.replace(/\n{3,}/g, "\n\n");

    const note: Footnote = {
      id,
      label,
      number,
      markdown: rendered,
    };

    footnotes.set(id, note);
  }

  return context;
}
