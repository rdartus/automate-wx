const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00A0",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  laquo: "\u00AB",
  raquo: "\u00BB",
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
  times: "\u00D7",
  divide: "\u00F7",
  plusmn: "\u00B1",
  deg: "\u00B0",
  bull: "\u2022",
  middot: "\u00B7",
  sect: "\u00A7",
  para: "\u00B6",
  euro: "\u20AC",
  pound: "\u00A3",
  yen: "\u00A5",
  cent: "\u00A2",
  frac12: "\u00BD",
  frac14: "\u00BC",
  frac34: "\u00BE",
  larr: "\u2190",
  uarr: "\u2191",
  rarr: "\u2192",
  darr: "\u2193",
  harr: "\u2194",
};

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const SKIP_CONTENT_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "button",
  "audio",
  "video",
  "canvas",
]);

const BLOCK_CLOSING_P_TAGS = new Set([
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
  "hr",
  "section",
  "article",
  "header",
  "footer",
  "aside",
]);

import type { HtmlElementNode, HtmlNode } from "./types.js";

/**
 * Decodes common named HTML entities as well as decimal and hexadecimal numeric entities.
 */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) {
    return input;
  }
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    const lower = entity.toLowerCase();
    return NAMED_ENTITIES[entity] ?? NAMED_ENTITIES[lower] ?? full;
  });
}

function parseStyleAttribute(styleAttr: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!styleAttr) {
    return result;
  }
  for (const part of styleAttr.split(";")) {
    const colon = part.indexOf(":");
    if (colon === -1) {
      continue;
    }
    const key = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim().toLowerCase();
    if (key && value) {
      result[key] = value;
    }
  }
  return result;
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(rawAttrs)) !== null) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = decodeHtmlEntities(value);
  }
  return attrs;
}

function createElement(tag: string, attrs: Record<string, string>): HtmlElementNode {
  const style = parseStyleAttribute(attrs.style);
  const classes = attrs.class
    ? attrs.class
        .split(/\s+/)
        .map((c) => c.trim())
        .filter(Boolean)
    : [];
  return {
    type: "element",
    tag,
    attrs,
    style,
    classes,
    children: [],
  };
}

function findClosingTagIndex(html: string, tag: string, fromIndex: number): number {
  const closeRe = new RegExp(`</\\s*${tag}\\s*>`, "gi");
  closeRe.lastIndex = fromIndex;
  const match = closeRe.exec(html);
  return match ? match.index + match[0].length : html.length;
}

/**
 * Pure Node tolerant HTML parser producing a lightweight AST without external dependencies.
 */
export function parseHtml(html: string): HtmlElementNode {
  const root = createElement("root", {});
  const stack: HtmlElementNode[] = [root];

  const top = (): HtmlElementNode => stack[stack.length - 1];

  const pushText = (rawText: string): void => {
    if (!rawText) {
      return;
    }
    const decoded = decodeHtmlEntities(rawText);
    if (!decoded) {
      return;
    }
    const node: HtmlNode = { type: "text", text: decoded };
    top().children.push(node);
  };

  let pos = 0;
  const len = html.length;

  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) {
      pushText(html.slice(pos));
      break;
    }

    if (lt > pos) {
      pushText(html.slice(pos, lt));
    }

    // HTML comment
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      pos = end === -1 ? len : end + 3;
      continue;
    }

    // Doctype / declarations / processing instructions
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2);
      pos = end === -1 ? len : end + 1;
      continue;
    }

    // Locate tag closing `>`, respecting quoted attribute values
    let gt = lt + 1;
    let quote: string | null = null;
    while (gt < len) {
      const ch = html[gt];
      if (quote) {
        if (ch === quote) {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      gt += 1;
    }

    if (gt >= len) {
      pushText(html.slice(lt));
      break;
    }

    const rawTag = html.slice(lt + 1, gt).trim();
    pos = gt + 1;

    if (!rawTag) {
      pushText("<>");
      continue;
    }

    // Closing tag
    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim().toLowerCase();
      if (!closeName) {
        continue;
      }
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === closeName) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    // Stray `<` followed by whitespace/symbol (e.g. "a < b")
    const openMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*)$/.exec(rawTag);
    if (!openMatch) {
      pushText(html.slice(lt, gt + 1));
      continue;
    }

    const tagName = openMatch[1].toLowerCase();
    let attrPart = openMatch[2];
    const selfClosing = /\/\s*$/.test(attrPart);
    if (selfClosing) {
      attrPart = attrPart.replace(/\/\s*$/, "");
    }

    // Skip raw content elements completely
    if (SKIP_CONTENT_TAGS.has(tagName)) {
      if (!selfClosing) {
        pos = findClosingTagIndex(html, tagName, pos);
      }
      continue;
    }

    // Implicit close of open <p> when a block element begins
    if (BLOCK_CLOSING_P_TAGS.has(tagName)) {
      const idx = stack.map((n) => n.tag).lastIndexOf("p");
      if (idx > 0) {
        stack.length = idx;
      }
    }

    // Implicit close of open <li> when a sibling <li> begins
    if (tagName === "li") {
      if (top().tag === "li") {
        stack.pop();
      }
    }

    const attrs = parseAttributes(attrPart);
    const el = createElement(tagName, attrs);
    top().children.push(el);

    if (!selfClosing && !VOID_TAGS.has(tagName)) {
      stack.push(el);
    }
  }

  return root;
}
