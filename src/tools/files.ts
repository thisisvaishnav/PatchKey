import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { tool } from "ai";
import { z } from "zod";

export interface ToolExecutionOptions {
  rootDir: string;
  confirmWrite: (preview: string) => Promise<boolean>;
  onToolCall?: ((label: string) => void) | undefined;
}

const MAX_LIST_ENTRIES = 200;
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 32 * 1024;
const PREVIEW_MAX_LINES = 20;
const IGNORED_DIRS = new Set([".git", "node_modules"]);

export const listFilesInputSchema = z.strictObject({
  path: z
    .string()
    .optional()
    .describe("Directory path relative to the workspace root. Defaults to '.'."),
  max_depth: z
    .number()
    .int()
    .min(1)
    .max(6)
    .optional()
    .describe("Maximum recursion depth (1 to 6). Defaults to 3."),
});

export const readFileInputSchema = z
  .strictObject({
    path: z.string().min(1).describe("File path relative to the workspace root."),
    start_line: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("First line to read (1-indexed, inclusive)."),
    end_line: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Last line to read (1-indexed, inclusive)."),
  })
  .refine(
    (data) =>
      data.start_line === undefined ||
      data.end_line === undefined ||
      data.end_line >= data.start_line,
    { message: "end_line must be >= start_line." },
  );

export const writeFileInputSchema = z.strictObject({
  path: z.string().min(1).describe("File path relative to the workspace root."),
  content: z.string().describe("Full content to write to the file."),
});

export const editFileInputSchema = z.strictObject({
  path: z.string().min(1).describe("File path relative to the workspace root."),
  target: z
    .string()
    .min(1)
    .describe("Exact existing text to replace. Must appear exactly once in the file."),
  replacement: z.string().describe("New text to replace target with."),
});

function isInsideRoot(rootReal: string, candidate: string): boolean {
  return candidate === rootReal || candidate.startsWith(rootReal + sep);
}

function formatRelative(rootReal: string, target: string): string {
  return relative(rootReal, target) || ".";
}

export function getErrCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function formatError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return `Error: ${message}`;
}

export async function resolveSafePath(
  rootDir: string,
  userPath: string,
): Promise<{ rootReal: string; fullPath: string; relPath: string }> {
  if (!userPath.trim()) {
    throw new Error("Path must not be empty.");
  }

  const rootReal = await realpath(resolve(rootDir));
  const candidate = resolve(rootReal, userPath);
  if (!isInsideRoot(rootReal, candidate)) {
    throw new Error(`Path "${userPath}" is outside the workspace root.`);
  }

  // Walk upward to the nearest existing path so symlinks cannot escape rootDir.
  const trailing: string[] = [];
  let cursor = candidate;
  while (true) {
    try {
      const realCursor = await realpath(cursor);
      if (!isInsideRoot(rootReal, realCursor)) {
        throw new Error(`Path "${userPath}" resolves outside the workspace root.`);
      }
      const fullPath =
        trailing.length > 0 ? resolve(realCursor, ...trailing.reverse()) : realCursor;
      return { rootReal, fullPath, relPath: formatRelative(rootReal, fullPath) };
    } catch (err) {
      if (getErrCode(err) !== "ENOENT") {
        throw err;
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        throw new Error(`Cannot resolve path "${userPath}".`);
      }
      const segment = relative(parent, cursor);
      trailing.push(segment);
      cursor = parent;
    }
  }
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split("\n").length;
}

function formatPreviewLines(text: string, prefix: string): string {
  const lines = text.split("\n");
  const shown = lines.slice(0, PREVIEW_MAX_LINES).map((line) => `${prefix}${line}`);
  if (lines.length > PREVIEW_MAX_LINES) {
    shown.push(`${prefix}... (${lines.length - PREVIEW_MAX_LINES} more lines)`);
  }
  return shown.join("\n");
}

export function createFileTools(options: ToolExecutionOptions) {
  return {
    list_files: tool({
      description:
        "List files and directories relative to the workspace root. Skips .git and node_modules.",
      inputSchema: listFilesInputSchema,
      execute: async ({ path: target = ".", max_depth: maxDepth = 3 }) => {
        try {
          const { rootReal, fullPath, relPath } = await resolveSafePath(options.rootDir, target);
          options.onToolCall?.(`list_files ${relPath} (depth ${maxDepth})`);

          const info = await stat(fullPath);
          if (!info.isDirectory()) {
            throw new Error(`"${relPath}" is not a directory.`);
          }

          const entries: string[] = [];
          let truncated = false;

          async function walk(dir: string, depth: number): Promise<void> {
            if (truncated) return;
            const dirents = await readdir(dir, { withFileTypes: true });
            dirents.sort((a, b) => a.name.localeCompare(b.name));

            for (const dirent of dirents) {
              if (entries.length >= MAX_LIST_ENTRIES) {
                truncated = true;
                return;
              }
              if (dirent.isDirectory() && IGNORED_DIRS.has(dirent.name)) {
                continue;
              }

              const childPath = resolve(dir, dirent.name);
              const childRel = formatRelative(rootReal, childPath);

              if (dirent.isDirectory()) {
                entries.push(`${childRel}/`);
                if (depth < maxDepth) {
                  await walk(childPath, depth + 1);
                }
              } else {
                entries.push(childRel);
              }
            }
          }

          await walk(fullPath, 1);

          if (entries.length === 0) {
            return `(empty directory: ${relPath})`;
          }

          const suffix = truncated
            ? `\n... (truncated at ${MAX_LIST_ENTRIES} entries; narrow path or max_depth)`
            : "";
          return `${entries.join("\n")}${suffix}`;
        } catch (err) {
          return formatError(err);
        }
      },
    }),

    read_file: tool({
      description: "Read a text file (or a specific block of lines) with 1-based line numbers.",
      inputSchema: readFileInputSchema,
      execute: async ({ path: target, start_line: startLine, end_line: endLine }) => {
        try {
          const { fullPath, relPath } = await resolveSafePath(options.rootDir, target);

          const rangeLabel =
            startLine !== undefined || endLine !== undefined
              ? ` (lines ${startLine ?? 1}-${endLine ?? "end"})`
              : "";
          options.onToolCall?.(`read_file ${relPath}${rangeLabel}`);

          const info = await stat(fullPath);
          if (!info.isFile()) {
            throw new Error(`"${relPath}" is not a regular file.`);
          }

          const raw = await readFile(fullPath);
          if (raw.includes(0)) {
            throw new Error(`"${relPath}" appears to be a binary file.`);
          }

          const lines = raw.toString("utf8").split("\n");
          const totalLines = lines.length;
          const firstLine = startLine ?? 1;

          if (firstLine > totalLines) {
            throw new Error(
              `start_line (${firstLine}) is beyond end of "${relPath}" (${totalLines} lines).`,
            );
          }

          const requestedEnd = endLine !== undefined ? Math.min(endLine, totalLines) : totalLines;
          const maxEnd = Math.min(requestedEnd, firstLine + MAX_READ_LINES - 1);

          const numbered: string[] = [];
          let bytes = 0;
          let lastShown = firstLine - 1;
          let hitByteCap = false;

          for (let lineNum = firstLine; lineNum <= maxEnd; lineNum++) {
            const content = lines[lineNum - 1] ?? "";
            const formatted = `${lineNum}: ${content}`;
            const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
            if (numbered.length > 0 && bytes + lineBytes > MAX_READ_BYTES) {
              hitByteCap = true;
              break;
            }
            numbered.push(formatted);
            bytes += lineBytes;
            lastShown = lineNum;
          }

          const header = `File: ${relPath} (lines ${firstLine}-${lastShown} of ${totalLines})`;
          const footer =
            lastShown < totalLines
              ? `\n... (use start_line=${lastShown + 1} to read more${hitByteCap ? "; byte limit reached" : ""})`
              : "";
          return `${header}\n${numbered.join("\n")}${footer}`;
        } catch (err) {
          return formatError(err);
        }
      },
    }),

    write_file: tool({
      description:
        "Create a new file or overwrite an existing file. Creates parent directories if needed. Requires user confirmation.",
      inputSchema: writeFileInputSchema,
      execute: async ({ path: target, content }) => {
        try {
          const { fullPath, relPath } = await resolveSafePath(options.rootDir, target);

          let existed = false;
          let oldLineCount = 0;
          try {
            const info = await stat(fullPath);
            if (!info.isFile()) {
              throw new Error(`"${relPath}" exists and is not a regular file.`);
            }
            existed = true;
            const existing = await readFile(fullPath, "utf8");
            oldLineCount = countLines(existing);
          } catch (err) {
            if (getErrCode(err) !== "ENOENT") {
              throw err;
            }
          }

          const newLineCount = countLines(content);
          const actionLabel = existed
            ? `Overwrite ${relPath} (${oldLineCount} -> ${newLineCount} lines)`
            : `Create ${relPath} (${newLineCount} lines)`;
          options.onToolCall?.(`write_file ${relPath}`);

          const preview = `${actionLabel}\n${formatPreviewLines(content, "+ ")}`;
          const approved = await options.confirmWrite(preview);
          if (!approved) {
            return "Denied by user. Do not retry this write unless the user asks.";
          }

          await mkdir(dirname(fullPath), { recursive: true });
          await writeFile(fullPath, content, "utf8");
          return `${existed ? "Overwrote" : "Created"} ${relPath} (${newLineCount} lines).`;
        } catch (err) {
          return formatError(err);
        }
      },
    }),

    edit_file: tool({
      description:
        "Edit an existing file by replacing an exact, unique text match. Requires user confirmation.",
      inputSchema: editFileInputSchema,
      execute: async ({ path: target, target: search, replacement }) => {
        try {
          const { fullPath, relPath } = await resolveSafePath(options.rootDir, target);
          const info = await stat(fullPath);
          if (!info.isFile()) {
            throw new Error(`"${relPath}" is not a regular file.`);
          }

          const original = await readFile(fullPath, "utf8");
          const firstIdx = original.indexOf(search);
          if (firstIdx === -1) {
            throw new Error(
              `target text was not found in "${relPath}". Read the file and match exact text.`,
            );
          }

          let matchCount = 0;
          let searchFrom = 0;
          while (true) {
            const idx = original.indexOf(search, searchFrom);
            if (idx === -1) break;
            matchCount++;
            searchFrom = idx + Math.max(search.length, 1);
          }

          if (matchCount > 1) {
            throw new Error(
              `target text matched ${matchCount} times in "${relPath}". Include more surrounding lines to make it unique.`,
            );
          }

          options.onToolCall?.(`edit_file ${relPath}`);

          const preview = [
            `Edit ${relPath}`,
            formatPreviewLines(search, "- "),
            formatPreviewLines(replacement, "+ "),
          ].join("\n");

          const approved = await options.confirmWrite(preview);
          if (!approved) {
            return "Denied by user. Do not retry this edit unless the user asks.";
          }

          const updated =
            original.slice(0, firstIdx) + replacement + original.slice(firstIdx + search.length);
          await writeFile(fullPath, updated, "utf8");
          return `Edited ${relPath}.`;
        } catch (err) {
          return formatError(err);
        }
      },
    }),
  };
}
