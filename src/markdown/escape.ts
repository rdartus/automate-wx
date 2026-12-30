export interface EscapeMarkdownOptions {
  /** Also escape `>` (true for raw inline text inside tables/labels; false by default for block-level handling) */
  escapeAngleBrackets?: boolean;
}

/**
 * Escapes Markdown/Pandoc metacharacters in text nodes so literal content like
 * `<System>`, `$50 ... $100`, `*note*`, or `[stat]` renders faithfully in EPUBs.
 */
export function escapeMarkdown(
  text: string,
  options: EscapeMarkdownOptions = {},
): string {
  let out = text
    .replace(/\\/g, "\\\\")
    .replace(/\*/g, "\\*")
    .replace(/_/g, "\\_")
    .replace(/`/g, "\\`")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/#/g, "\\#")
    .replace(/\|/g, "\\|")
    .replace(/~/g, "\\~")
    .replace(/\^/g, "\\^")
    .replace(/\$/g, "\\$")
    .replace(/</g, "\\<");

  if (options.escapeAngleBrackets) {
    out = out.replace(/>/g, "\\>");
  }

  return out;
}

/**
 * Escapes leading `>` characters at the start of paragraph lines so literal
 * status/dialogue markers are not silently turned into blockquotes.
 */
export function escapeLeadingBlockquotes(text: string): string {
  return text.replace(/^([ \t]*)>/gm, "$1\\>");
}

/**
 * Collapses HTML whitespace runs while preserving single boundary spaces
 * between adjacent inline nodes.
 */
export function cleanInlineText(text: string): string {
  return text
    .replace(/\u00A0/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\n]+/g, " ");
}

/**
 * Wraps inline content in Markdown emphasis markers (`*`, `**`, `~~`),
 * moving leading/trailing whitespace outside the delimiters and omitting
 * delimiters completely when the content is blank.
 */
export function wrapInlineEmphasis(content: string, marker: string): string {
  if (!content) {
    return "";
  }
  const leading = content.match(/^\s*/)?.[0] ?? "";
  const trailing = content.match(/\s*$/)?.[0] ?? "";
  const core = content.slice(leading.length, content.length - trailing.length);
  if (!core) {
    return content;
  }
  return `${leading}${marker}${core}${marker}${trailing}`;
}

/**
 * Safely wraps inline code in enough backticks to avoid collisions.
 */
export function escapeInlineCode(content: string): string {
  const normalized = content.replace(/\r\n?/g, " ").replace(/\n/g, " ");
  const matches = normalized.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = "`".repeat(maxRun + 1);
  const needsPad =
    normalized.startsWith("`") ||
    normalized.endsWith("`") ||
    (normalized.startsWith(" ") && normalized.endsWith(" ") && normalized.trim().length > 0);
  return needsPad ? `${fence} ${normalized} ${fence}` : `${fence}${normalized}${fence}`;
}
