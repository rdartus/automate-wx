import type { BookMetadata } from "./types.js";

/**
 * Clean, reader-friendly CSS shared by both Pandoc and Native EPUB engines.
 * Intentionally avoids hardcoding foreground/background colors so e-readers
 * can apply light, sepia, or dark themes cleanly.
 */
export const DEFAULT_EPUB_CSS = `@namespace epub "http://www.idpf.org/2007/ops";

body {
  font-family: Georgia, "Liberation Serif", serif;
  line-height: 1.55;
  margin: 0 1em;
  text-align: left;
  widows: 2;
  orphans: 2;
}

h1, h2, h3, h4, h5, h6 {
  font-family: "Liberation Sans", -apple-system, BlinkMacSystemFont, sans-serif;
  line-height: 1.25;
  margin-top: 1.4em;
  margin-bottom: 0.7em;
  page-break-after: avoid;
  break-after: avoid;
}

h1 {
  font-size: 1.6em;
  text-align: center;
  margin-top: 1em;
  margin-bottom: 1.2em;
}

h2 {
  font-size: 1.3em;
}

h3 {
  font-size: 1.12em;
}

p {
  margin: 0 0 0.75em 0;
  text-indent: 0;
}

blockquote {
  margin: 1em 1.5em;
  padding: 0.25em 0 0.25em 0.9em;
  border-left: 3px solid currentColor;
  font-style: italic;
  opacity: 0.9;
}

hr {
  border: 0;
  height: 1px;
  background: currentColor;
  opacity: 0.28;
  margin: 1.8em auto;
  width: 40%;
}

pre, code {
  font-family: "Liberation Mono", ui-monospace, monospace;
  font-size: 0.88em;
}

pre {
  white-space: pre-wrap;
  word-wrap: break-word;
  padding: 0.75em;
  border: 1px solid currentColor;
  border-radius: 4px;
  margin: 1em 0;
  opacity: 0.95;
}

table {
  width: 100%;
  border-collapse: collapse;
  margin: 1.2em 0;
  font-size: 0.92em;
}

th, td {
  border: 1px solid currentColor;
  padding: 0.45em 0.6em;
  text-align: left;
  vertical-align: top;
}

th {
  font-weight: bold;
}

ul, ol {
  margin: 0.5em 0 1em 1.4em;
  padding: 0;
}

li {
  margin-bottom: 0.35em;
}

img {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 1em auto;
}

.cover-page {
  margin: 0;
  padding: 0;
  text-align: center;
}

.cover-image {
  max-width: 100%;
  max-height: 100%;
  margin: 0 auto;
}

a.noteref, a[epub|type="noteref"] {
  font-size: 0.78em;
  vertical-align: super;
  text-decoration: none;
  padding: 0 0.1em;
}

section.footnotes, section[epub|type="footnotes"] {
  margin-top: 2em;
  padding-top: 0.8em;
  border-top: 1px solid currentColor;
  font-size: 0.88em;
}

aside.footnote, aside[epub|type="footnote"] {
  margin: 0.4em 0;
}
`;

function yamlScalar(value: string): string {
  // JSON string literals are valid double-quoted YAML scalars and safely escape
  // backslashes, quotes, control chars, and newlines.
  return JSON.stringify(value.replace(/\r\n?/g, "\n").trim());
}

/**
 * Generates deterministic, injection-safe Pandoc YAML metadata frontmatter.
 */
export function renderPandocMetadataYaml(metadata: BookMetadata): string {
  const lines: string[] = ["---"];
  lines.push(`title: ${yamlScalar(metadata.title || metadata.slug)}`);

  const author = metadata.author?.trim() || "Unknown";
  lines.push(`author: ${yamlScalar(author)}`);

  if (metadata.translator && metadata.translator.trim()) {
    lines.push("creator:");
    lines.push("  - role: author");
    lines.push(`    text: ${yamlScalar(author)}`);
    lines.push("  - role: translator");
    lines.push(`    text: ${yamlScalar(metadata.translator.trim())}`);
  }

  lines.push(`lang: ${yamlScalar(metadata.lang?.trim() || "en")}`);

  const identifier =
    metadata.identifier?.trim() ||
    metadata.sourceUrl?.trim() ||
    `urn:automate-wx:${metadata.slug}`;
  lines.push(`identifier: ${yamlScalar(identifier)}`);

  if (metadata.publisher && metadata.publisher.trim()) {
    lines.push(`publisher: ${yamlScalar(metadata.publisher.trim())}`);
  }

  if (metadata.date && metadata.date.trim()) {
    lines.push(`date: ${yamlScalar(metadata.date.trim())}`);
  }

  if (metadata.description && metadata.description.trim()) {
    lines.push(`description: ${yamlScalar(metadata.description.trim())}`);
  }

  if (metadata.tags && metadata.tags.length > 0) {
    const cleanTags = metadata.tags
      .map((t) => t.trim())
      .filter(Boolean);
    if (cleanTags.length > 0) {
      lines.push("subject:");
      for (const tag of cleanTags) {
        lines.push(`  - ${yamlScalar(tag)}`);
      }
    }
  }

  lines.push("---");
  lines.push("");
  return lines.join("\n");
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/**
 * Lightweight parser for legacy/generated `metadata.yaml` files without external deps.
 */
export function parseSimpleMetadataYaml(
  raw: string,
  fallbackSlug: string,
  defaultLang = "en",
): BookMetadata {
  const result: BookMetadata = {
    slug: fallbackSlug,
    title: fallbackSlug,
    author: "Unknown",
    lang: defaultLang,
  };

  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let currentListKey: string | null = null;
  const tags: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "---" || trimmed === "..." || trimmed.startsWith("#")) {
      continue;
    }

    if (currentListKey === "subject" && /^-\s+/.test(trimmed)) {
      tags.push(unquoteYamlValue(trimmed.replace(/^-\s+/, "")));
      continue;
    }

    if (/^\s+/.test(line)) {
      continue;
    }

    currentListKey = null;
    const match = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(trimmed);
    if (!match) {
      continue;
    }
    const key = match[1].toLowerCase();
    const value = match[2];

    if (key === "subject" && !value) {
      currentListKey = "subject";
      continue;
    }

    const decoded = unquoteYamlValue(value);
    if (!decoded) {
      continue;
    }

    switch (key) {
      case "title":
        result.title = decoded;
        break;
      case "author":
        result.author = decoded;
        break;
      case "translator":
        result.translator = decoded;
        break;
      case "lang":
      case "language":
        result.lang = decoded;
        break;
      case "description":
        result.description = decoded;
        break;
      case "publisher":
        result.publisher = decoded;
        break;
      case "date":
        result.date = decoded;
        break;
      case "identifier":
        result.identifier = decoded;
        break;
      default:
        break;
    }
  }

  if (tags.length > 0) {
    result.tags = tags;
  }
  return result;
}
