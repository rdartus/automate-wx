export interface HtmlTextNode {
  type: "text";
  text: string;
}

export interface HtmlElementNode {
  type: "element";
  tag: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  classes: string[];
  children: HtmlNode[];
}

export type HtmlNode = HtmlTextNode | HtmlElementNode;

export interface Footnote {
  /** Original HTML id attribute (e.g. "footnote-1") */
  id: string;
  /** Unique Markdown footnote label (e.g. "ch0001-1" or "1") */
  label: string;
  /** Original footnote number as text (e.g. "1") */
  number: string;
  /** Rendered inline/multiline Markdown body */
  markdown: string;
}

export interface HtmlToMarkdownOptions {
  /** Unique chapter prefix to prevent cross-chapter footnote ID collisions in Pandoc */
  chapterId?: string;
  /** Optional chapter title prepended as `# Title` if not already present */
  chapterTitle?: string;
  /** Base URL used to resolve relative links and image sources */
  baseUrl?: string;
  /** Demote embedded h1..h5 headings by one level so chapter title stays the sole h1 */
  demoteHeadings?: boolean;
  /** Keep leading `>` inside paragraphs as blockquotes instead of escaping them */
  preserveLiteralBlockquotes?: boolean;
  /** Mapping from original/resolved image URL to local relative path inside the book dir */
  imageUrlMap?: ReadonlyMap<string, string>;
  /** CSS selectors skipped during DOM serialization (e.g. ad/nav blocks) without mutating the page */
  excludeSelectors?: string[];
}

export interface ListFrame {
  ordered: boolean;
  index: number;
}

export interface RenderContext {
  footnotes: Map<string, Footnote>;
  footnoteOrder: string[];
  options: HtmlToMarkdownOptions;
  inPre: boolean;
  listStack: ListFrame[];
}
