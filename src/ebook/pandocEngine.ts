import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import type { EpubBuildInput, EpubEngine, EpubValidationSummary } from "./types.js";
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
    "--file-scope",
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

      const chapterFiles = input.chapters.map((c) => c.absolutePath);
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

      const validation = await validateEpubArchive(tmpEpub);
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
