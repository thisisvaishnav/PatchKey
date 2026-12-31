import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { tool } from "ai";
import { z } from "zod";
import { formatError, getErrCode, resolveSafePath } from "./files.js";

export interface SearchToolOptions {
  rootDir: string;
  onToolCall?: ((label: string) => void) | undefined;
  timeoutMs?: number | undefined;
}

export interface RipgrepOptions {
  cwd: string;
  target: string;
  query: string;
  glob?: string | undefined;
  fixedStrings?: boolean | undefined;
  caseSensitive?: boolean | undefined;
  maxResults: number;
  timeoutMs?: number | undefined;
}

export interface RipgrepResult {
  matches: string[];
  truncated: boolean;
  noMatches: boolean;
  exitCode: number | null;
  stderr: string;
  timedOut: boolean;
  error?: string | undefined;
}

const DEFAULT_MAX_RESULTS = 50;
const MAX_ALLOWED_RESULTS = 200;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_COLUMNS = 300;
const DEFAULT_TIMEOUT_MS = 15_000;

export const searchFilesInputSchema = z.strictObject({
  query: z.string().min(1).describe("Text or regular expression pattern to search for."),
  path: z
    .string()
    .optional()
    .describe("File or directory path relative to the workspace root. Defaults to '.'."),
  glob: z
    .string()
    .optional()
    .describe("Optional glob pattern to filter files (e.g. '*.ts' or 'src/**')."),
  fixed_strings: z
    .boolean()
    .optional()
    .describe("Treat query as a literal string instead of a regex. Defaults to false."),
  case_sensitive: z
    .boolean()
    .optional()
    .describe("Use case-sensitive matching. Defaults to false."),
  max_results: z
    .number()
    .int()
    .min(1)
    .max(MAX_ALLOWED_RESULTS)
    .optional()
    .describe(
      `Maximum number of matching lines to return (1 to ${MAX_ALLOWED_RESULTS}). Defaults to ${DEFAULT_MAX_RESULTS}.`,
    ),
});

export function runRipgrep(options: RipgrepOptions): Promise<RipgrepResult> {
  const args = [
    "--line-number",
    "--column",
    "--no-heading",
    "--color=never",
    "--with-filename",
    "--hidden",
    "--max-columns",
    String(MAX_COLUMNS),
    "--max-columns-preview",
    "--glob",
    "!.git",
    "--glob",
    "!node_modules",
  ];

  if (options.fixedStrings) {
    args.push("--fixed-strings");
  }
  args.push(options.caseSensitive ? "--case-sensitive" : "--ignore-case");
  if (options.glob) {
    args.push("--glob", options.glob);
  }
  args.push("-e", options.query, "--", options.target);

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise((resolve) => {
    const child = spawn("rg", args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const matches: string[] = [];
    let matchBytes = 0;
    let lineRemainder = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let killedEarly = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    function finish(result: RipgrepResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    }

    function pushLine(rawLine: string): void {
      if (!rawLine || truncated) return;
      const line = rawLine.startsWith("./") ? rawLine.slice(2) : rawLine;
      if (matches.length >= options.maxResults) {
        truncated = true;
        if (!killedEarly) {
          killedEarly = true;
          child.kill("SIGTERM");
        }
        return;
      }
      const lineBytes = Buffer.byteLength(line, "utf8") + 1;
      if (matches.length > 0 && matchBytes + lineBytes > MAX_OUTPUT_BYTES) {
        truncated = true;
        if (!killedEarly) {
          killedEarly = true;
          child.kill("SIGTERM");
        }
        return;
      }
      matches.push(line);
      matchBytes += lineBytes;
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (truncated) return;
      const combined = lineRemainder + chunk;
      const lines = combined.split(/\r?\n/);
      lineRemainder = lines.pop() ?? "";
      for (const line of lines) {
        pushLine(line);
        if (truncated) break;
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    });

    child.on("error", (err) => {
      const message =
        getErrCode(err) === "ENOENT"
          ? "ripgrep (rg) is not installed or not found in PATH."
          : err.message;
      finish({
        matches: [],
        truncated: false,
        noMatches: false,
        exitCode: null,
        stderr: stderr.trim(),
        timedOut: false,
        error: message,
      });
    });

    child.on("close", (code) => {
      if (!truncated && lineRemainder.length > 0) {
        pushLine(lineRemainder);
      }
      finish({
        matches,
        truncated,
        noMatches: !killedEarly && !timedOut && code === 1 && matches.length === 0,
        exitCode: code,
        stderr: stderr.trim(),
        timedOut,
      });
    });
  });
}

export function createSearchTools(options: SearchToolOptions) {
  return {
    search_files: tool({
      description:
        "Search for text or a regex pattern in files using ripgrep (rg). Skips .git and node_modules. Returns matching lines as path:line:column:text.",
      inputSchema: searchFilesInputSchema,
      execute: async ({
        query,
        path: target = ".",
        glob,
        fixed_strings: fixedStrings = false,
        case_sensitive: caseSensitive = false,
        max_results: maxResults = DEFAULT_MAX_RESULTS,
      }) => {
        try {
          const { rootReal, fullPath, relPath } = await resolveSafePath(options.rootDir, target);
          await stat(fullPath);

          const globLabel = glob ? ` (glob ${glob})` : "";
          options.onToolCall?.(`search_files "${query}" in ${relPath}${globLabel}`);

          const result = await runRipgrep({
            cwd: rootReal,
            target: relPath,
            query,
            glob,
            fixedStrings,
            caseSensitive,
            maxResults,
            timeoutMs: options.timeoutMs,
          });

          if (result.error) {
            return `Error: ${result.error}`;
          }
          if (result.timedOut) {
            return `Error: ripgrep timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms.`;
          }
          if (result.noMatches) {
            return "No matches found.";
          }
          if (!result.truncated && result.exitCode !== null && result.exitCode >= 2) {
            const detail = result.stderr || `ripgrep exited with code ${result.exitCode}`;
            return `Error: ${detail}`;
          }

          const suffix = result.truncated
            ? `\n... (truncated at ${result.matches.length} matches; narrow query, path, or glob)`
            : "";
          return `${result.matches.join("\n")}${suffix}`;
        } catch (err) {
          return formatError(err);
        }
      },
    }),
  };
}
