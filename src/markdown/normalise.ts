const ILLEGAL_XML_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/**
 * Removes control characters disallowed by XML 1.0 / EPUB3 XHTML.
 */
export function stripIllegalXmlChars(text: string): string {
  return text.replace(ILLEGAL_XML_CHARS_RE, "");
}

/**
 * Normalizes rendered Markdown while preserving leading indentation
 * (nested lists, 4-space footnote continuations), fenced code blocks,
 * and Pandoc hard line breaks (`\\\n`).
 */
export function normalizeMarkdown(markdown: string): string {
  const rawLines = stripIllegalXmlChars(markdown).replace(/\r\n?/g, "\n").split("\n");
  const lines: string[] = [];
  let inFence = false;
  let previousBlank = false;

  for (const rawLine of rawLines) {
    const trimmedStart = rawLine.trimStart();

    if (/^(`{3,}|~{3,})/.test(trimmedStart)) {
      inFence = !inFence;
      lines.push(rawLine.replace(/[ \t]+$/g, ""));
      previousBlank = false;
      continue;
    }

    if (inFence) {
      lines.push(rawLine);
      previousBlank = false;
      continue;
    }

    // Preserve Pandoc hard line breaks (single trailing backslash) and remove trailing spaces/tabs
    const line = rawLine.replace(/[ \t]+$/g, "");

    if (line.trim() === "") {
      if (!previousBlank) {
        lines.push("");
      }
      previousBlank = true;
      continue;
    }

    previousBlank = false;
    lines.push(line);
  }

  // Collapse duplicate scene breaks (`---`), excess blank lines, and drop leading/trailing ones
  const deduped: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === "") {
      if (deduped.length > 0 && deduped[deduped.length - 1] !== "") {
        deduped.push("");
      }
      continue;
    }
    if (line.trim() === "---") {
      // Find last non-blank emitted line
      let prevIdx = deduped.length - 1;
      while (prevIdx >= 0 && deduped[prevIdx] === "") {
        prevIdx -= 1;
      }
      if (prevIdx < 0 || deduped[prevIdx].trim() === "---") {
        continue;
      }
      if (deduped.length > 0 && deduped[deduped.length - 1] !== "") {
        deduped.push("");
      }
      deduped.push("---");
      continue;
    }
    deduped.push(line);
  }

  // Trim leading/trailing blanks and trailing `---`
  while (deduped.length > 0 && (deduped[0] === "" || deduped[0].trim() === "---")) {
    deduped.shift();
  }
  while (
    deduped.length > 0 &&
    (deduped[deduped.length - 1] === "" ||
      deduped[deduped.length - 1].trim() === "---")
  ) {
    deduped.pop();
  }

  // Ensure blank lines before footnote definitions and after scene breaks
  const output: string[] = [];
  for (let i = 0; i < deduped.length; i += 1) {
    const line = deduped[i];
    const prev = output[output.length - 1];

    if (
      /^\[\^[^\]]+\]:/.test(line) &&
      prev !== undefined &&
      prev !== ""
    ) {
      output.push("");
    }

    if (prev !== undefined && prev.trim() === "---" && line !== "") {
      output.push("");
    }

    output.push(line);
  }

  return `${output.join("\n").trim()}\n`;
}
