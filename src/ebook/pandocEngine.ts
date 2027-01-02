import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import type { EpubBuildInput, EpubChapterInput, EpubEngine, EpubValidationSummary } from "./types.js";
import { validateEpubArchive } from "./zip.js";

export interface PandocExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type PandocExecRunner = (args: readonly string[]) => Promise<PandocExecResult>;

export interface PandocVersion {
  raw: string;
  major: number;
  minor: number;
}

export const PANDOC_INPUT_FORMAT =
  "markdown+footnotes+pipe_tables+strikeout+escaped_line_breaks-tex_math_dollars";

/**
 * When a novel has more chapters than this threshold, chapter paths are written
 * to a temporary Pandoc `--defaults` YAML file to avoid OS `ARG_MAX` / `E2BIG` errors.
 */
export const PANDOC_INLINE_ARGS_THRESHOLD = 200;

export interface PandocEpubEngineOptions {
  inlineArgsThreshold?: number;
}

export async function defaultPandocRunner(
  args: readonly string[],
): Promise<PandocExecResult> {
  const result = await execa("pandoc", [...args], { reject: false });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exitCode: result.exitCode ?? (result.failed ? 1 : 0),
  };
}

/**
 * Parses `pandoc --version` output into major/minor numbers.
 */
export function parsePandocVersion(output: string): PandocVersion | null {
  const match = /pandoc(?:\.exe)?\s+(\d+)\.(\d+)(?:\.\d+)?/i.exec(output);
  if (!match) {
    return null;
  }
  return {
    raw: `${match[1]}.${match[2]}`,
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
  };
}

/**
 * Detects installed Pandoc version, returning `null` when unavailable (`ENOENT`).
 */
export async function detectPandocVersion(
  runner: PandocExecRunner = defaultPandocRunner,
): Promise<PandocVersion | null> {
  try {
    const res = await runner(["--version"]);
    if (res.exitCode !== 0) {
      return null;
    }
    return parsePandocVersion(res.stdout || res.stderr);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return null;
    }
    return null;
  }
}

export interface PreparedPandocChapter {
  chapter: EpubChapterInput;
  markdown: string;
  modified: boolean;
}

function escapePandocHeadingText(title: string): string {
  return title
    .replace(/[\r\n]+/g, " ")
    .trim()
    .replace(/([\\<>[\]#])/g, "\\$1");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Prepares chapter Markdown documents for Pandoc compilation without `--file-scope`:
 * - Ensures every chapter starts with a top-level `# ` (H1) heading so
 *   `--split-level=1` / `--epub-chapter-level=1` always splits it into its own XHTML file.
 * - Namespaces footnote labels that collide across multiple chapters (outside fenced code blocks)
 *   so Pandoc never merges or drops duplicate footnotes.
 */
export function prepareChapterMarkdownForPandoc(
  chapters: readonly EpubChapterInput[],
): PreparedPandocChapter[] {
  const footnoteDefRe = /^(\[\^)([^\]\s]+)(\]:)/;
  const fenceRe = /^ {0,3}(`{3,}|~{3,})/;

  const chapterMeta = chapters.map((chapter) => {
    const lines = chapter.markdown.replace(/\r\n?/g, "\n").split("\n");
    let hasTopLevelH1 = false;
    const definedLabels = new Set<string>();
    let inFence: { char: string; len: number } | null = null;

    for (const line of lines) {
      const fenceMatch = fenceRe.exec(line);
      if (fenceMatch) {
        const char = fenceMatch[1][0];
        const len = fenceMatch[1].length;
        if (!inFence) {
          inFence = { char, len };
        } else if (char === inFence.char && len >= inFence.len && line.trim().length === len) {
          inFence = null;
        }
        continue;
      }
      if (inFence) {
        continue;
      }

      if (!hasTopLevelH1 && /^#\s+/.test(line)) {
        hasTopLevelH1 = true;
      }

      const defMatch = footnoteDefRe.exec(line);
      if (defMatch?.[2]) {
        definedLabels.add(defMatch[2]);
      }
    }

    return { hasTopLevelH1, definedLabels };
  });

  const labelCounts = new Map<string, number>();
  for (const meta of chapterMeta) {
    for (const label of meta.definedLabels) {
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
  }

  return chapters.map((chapter, idx) => {
    const meta = chapterMeta[idx];
    const renameMap = new Map<string, string>();
    const prefix = `ch${String(idx + 1).padStart(4, "0")}`;
    for (const label of meta.definedLabels) {
      if ((labelCounts.get(label) ?? 0) > 1) {
        renameMap.set(label, `${prefix}-${label}`);
      }
    }

    let markdown = chapter.markdown;
    let modified = false;

    if (renameMap.size > 0) {
      const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
      const sortedLabels = Array.from(renameMap.keys()).sort((a, b) => b.length - a.length);
      const refRe = new RegExp(
        `(^|[^\\\\])\\[\\^(${sortedLabels.map(escapeRegExp).join("|")})\\](?!:)`,
        "g",
      );
      let inFence: { char: string; len: number } | null = null;
      const rewritten = lines.map((line) => {
        const fenceMatch = fenceRe.exec(line);
        if (fenceMatch) {
          const char = fenceMatch[1][0];
          const len = fenceMatch[1].length;
          if (!inFence) {
            inFence = { char, len };
          } else if (char === inFence.char && len >= inFence.len && line.trim().length === len) {
            inFence = null;
          }
          return line;
        }
        if (inFence) {
          return line;
        }

        const defMatch = footnoteDefRe.exec(line);
        if (defMatch && renameMap.has(defMatch[2])) {
          const newDefLabel = renameMap.get(defMatch[2])!;
          const rest = line.slice(defMatch[0].length).replace(refRe, (_m, lead: string, lbl: string) => {
            return `${lead}[^${renameMap.get(lbl)!}]`;
          });
          return `[^${newDefLabel}]:${rest}`;
        }

        return line.replace(refRe, (_m, lead: string, lbl: string) => {
          return `${lead}[^${renameMap.get(lbl)!}]`;
        });
      });

      markdown = rewritten.join("\n");
      modified = true;
    }

    if (!meta.hasTopLevelH1) {
      const headingText = escapePandocHeadingText(chapter.title || `Chapter ${chapter.index}`);
      markdown = `# ${headingText}\n\n${markdown}`;
      modified = true;
    }

    return { chapter, markdown, modified };
  });
}

/**
 * Builds version-aware Pandoc CLI arguments for EPUB3 generation.
 */
export function buildPandocArgs(options: {
  chapterFiles: readonly string[];
  defaultsFile?: string;
  metadataFile: string;
  cssFile: string;
  coverFile?: string;
  outputFile: string;
  pandocVersion: PandocVersion;
  resourcePaths?: readonly string[];
}): string[] {
  const splitFlag =
    options.pandocVersion.major >= 3
      ? "--split-level=1"
      : "--epub-chapter-level=1";

  const args: string[] = [
    ...(options.defaultsFile
      ? [`--defaults=${options.defaultsFile}`]
      : options.chapterFiles),
    "-f",
    PANDOC_INPUT_FORMAT,
    "-t",
    "epub3",
    `--metadata-file=${options.metadataFile}`,
    "--toc",
    "--toc-depth=2",
    splitFlag,
    "--reference-location=block",
    `--css=${options.cssFile}`,
  ];

  if (options.resourcePaths && options.resourcePaths.length > 0) {
    const uniquePaths = Array.from(new Set(options.resourcePaths));
    args.push(`--resource-path=${uniquePaths.join(path.delimiter)}`);
  }

  if (options.coverFile) {
    args.push(`--epub-cover-image=${options.coverFile}`);
  }

  args.push("-o", options.outputFile);
  return args;
}

/**
 * Pandoc-backed EPUB 3.0 engine with atomic temporary output, version-aware
 * flags (`--split-level=1` on Pandoc 3+, `--epub-chapter-level=1` on Pandoc 2.x),
 * and post-build ZIP/EPUB archive validation.
 */
export class PandocEpubEngine implements EpubEngine {
  readonly name = "pandoc" as const;
  readonly #runner: PandocExecRunner;
  readonly #inlineArgsThreshold: number;
  #cachedVersion: PandocVersion | null | undefined;

  constructor(
    runner: PandocExecRunner = defaultPandocRunner,
    options: PandocEpubEngineOptions = {},
  ) {
    this.#runner = runner;
    this.#inlineArgsThreshold =
      options.inlineArgsThreshold ?? PANDOC_INLINE_ARGS_THRESHOLD;
  }

  async getVersion(): Promise<PandocVersion | null> {
    if (this.#cachedVersion === undefined) {
      this.#cachedVersion = await detectPandocVersion(this.#runner);
    }
    return this.#cachedVersion;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.getVersion()) !== null;
  }

  async build(input: EpubBuildInput, outputPath: string): Promise<EpubValidationSummary> {
    const version = await this.getVersion();
    if (!version) {
      throw new Error("Pandoc is not installed or not available in PATH");
    }

    await mkdir(path.dirname(outputPath), { recursive: true });
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "automate-wx-pandoc-"));
    const tmpEpub = `${outputPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp.epub`;

    try {
      const metadataFile = path.join(tempDir, "metadata.yaml");
      const cssFile = path.join(tempDir, "styles.css");
      await writeFile(metadataFile, input.metadataYaml, "utf8");
      await writeFile(cssFile, input.css, "utf8");

      const resourcePaths: string[] = [input.bookDir];
      if (input.chapters.length > 0) {
        resourcePaths.push(path.dirname(input.chapters[0].absolutePath));
      }

      const prepared = prepareChapterMarkdownForPandoc(input.chapters);
      const tempChaptersDir = path.join(tempDir, "chapters");
      let createdTempChaptersDir = false;
      const chapterFiles: string[] = [];
      for (const item of prepared) {
        if (item.modified) {
          if (!createdTempChaptersDir) {
            await mkdir(tempChaptersDir, { recursive: true });
            createdTempChaptersDir = true;
          }
          const stagedPath = path.join(tempChaptersDir, item.chapter.filename);
          await writeFile(stagedPath, item.markdown, "utf8");
          chapterFiles.push(stagedPath);
        } else {
          chapterFiles.push(item.chapter.absolutePath);
        }
      }

      let defaultsFile: string | undefined;
      if (chapterFiles.length > this.#inlineArgsThreshold) {
        defaultsFile = path.join(tempDir, "inputs.yaml");
        const yamlLines = [
          "input-files:",
          ...chapterFiles.map((file) => `  - ${JSON.stringify(file)}`),
          "",
        ];
        await writeFile(defaultsFile, yamlLines.join("\n"), "utf8");
      }

      const args = buildPandocArgs({
        chapterFiles,
        ...(defaultsFile ? { defaultsFile } : {}),
        metadataFile,
        cssFile,
        coverFile: input.coverFilePath,
        outputFile: tmpEpub,
        pandocVersion: version,
        resourcePaths,
      });

      const result = await this.#runner(args);
      if (result.exitCode !== 0) {
        const detail = (result.stderr || result.stdout || "").trim();
        throw new Error(
          `Pandoc failed (exit code ${result.exitCode}) while building "${input.slug}"${detail ? `: ${detail}` : ""}`,
        );
      }

      const validation = await validateEpubArchive(tmpEpub, {
        expectedChapterCount: input.chapters.length,
      });
      if (!validation.valid) {
        throw new Error(
          `Pandoc generated an invalid EPUB for "${input.slug}": ${validation.errors.join("; ")}`,
        );
      }

      await rename(tmpEpub, outputPath);
      return validation;
    } catch (error) {
      await rm(tmpEpub, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
