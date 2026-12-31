import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { tool } from "ai";
import { z } from "zod";
import { formatError, resolveSafePath } from "./files.js";

export interface ShellToolOptions {
  rootDir: string;
  confirmCommand: (preview: string) => Promise<boolean>;
  onToolCall?: ((label: string) => void) | undefined;
  defaultTimeoutMs?: number | undefined;
}

export interface ShellCommandOptions {
  command: string;
  cwd: string;
  timeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
}

export interface ShellCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  error?: string | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 32 * 1024;
const KILL_GRACE_MS = 2_000;

export const runCommandInputSchema = z.strictObject({
  command: z.string().min(1).describe("Shell command to execute."),
  cwd: z
    .string()
    .optional()
    .describe("Working directory relative to the workspace root. Defaults to '.'."),
  timeout_ms: z
    .number()
    .int()
    .min(1000)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(
      `Command timeout in milliseconds (1000 to ${MAX_TIMEOUT_MS}). Defaults to ${DEFAULT_TIMEOUT_MS}.`,
    ),
});

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, signal);
    } else {
      process.kill(pid, signal);
    }
  } catch {
    // Process may have already exited.
  }
}

class OutputCollector {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;
  public truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer): void {
    if (this.truncated) return;
    const remaining = this.maxBytes - this.totalBytes;
    if (remaining <= 0) {
      this.truncated = true;
      return;
    }
    if (chunk.length > remaining) {
      this.chunks.push(chunk.subarray(0, remaining));
      this.totalBytes += remaining;
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

export function executeShellCommand(options: ShellCommandOptions): Promise<ShellCommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;

  return new Promise((resolve) => {
    const child = spawn(options.command, {
      cwd: options.cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      detached: process.platform !== "win32",
    });

    const stdout = new OutputCollector(maxOutputBytes);
    const stderr = new OutputCollector(maxOutputBytes);
    let timedOut = false;
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid, "SIGTERM");
      forceKillTimer = setTimeout(() => {
        killProcessTree(child.pid, "SIGKILL");
      }, KILL_GRACE_MS);
    }, timeoutMs);

    function finish(result: ShellCommandResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
      }
      resolve(result);
    }

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout.append(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr.append(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });

    child.on("error", (err) => {
      finish({
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        exitCode: null,
        signal: null,
        timedOut,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        error: err.message,
      });
    });

    child.on("close", (code, signal) => {
      finish({
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        exitCode: code,
        signal,
        timedOut,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
      });
    });
  });
}

export function formatShellResult(
  result: ShellCommandResult,
  timeoutMs: number,
  maxOutputBytes = MAX_OUTPUT_BYTES,
): string {
  if (result.error) {
    return `Error: ${result.error}`;
  }

  let status: string;
  if (result.timedOut) {
    status = `Command timed out after ${timeoutMs}ms (exit code: ${result.exitCode ?? "null"}, signal: ${result.signal ?? "none"}).`;
  } else if (result.exitCode !== null) {
    status = `Exit code: ${result.exitCode}`;
  } else if (result.signal) {
    status = `Terminated by signal: ${result.signal}`;
  } else {
    status = "Exit code: unknown";
  }

  const sections: string[] = [status];
  const hasStdout = result.stdout.length > 0 || result.stdoutTruncated;
  const hasStderr = result.stderr.length > 0 || result.stderrTruncated;

  if (hasStdout) {
    const body = result.stdout.replace(/\n$/, "");
    const suffix = result.stdoutTruncated
      ? `\n... (stdout truncated at ${maxOutputBytes} bytes)`
      : "";
    sections.push(`stdout:\n${body}${suffix}`);
  }

  if (hasStderr) {
    const body = result.stderr.replace(/\n$/, "");
    const suffix = result.stderrTruncated
      ? `\n... (stderr truncated at ${maxOutputBytes} bytes)`
      : "";
    sections.push(`stderr:\n${body}${suffix}`);
  }

  if (!hasStdout && !hasStderr) {
    sections.push("(no output)");
  }

  return sections.join("\n");
}

export function createShellTools(options: ShellToolOptions) {
  return {
    run_command: tool({
      description:
        "Execute a shell command inside the workspace and capture stdout, stderr, and exit code. Requires user confirmation.",
      inputSchema: runCommandInputSchema,
      execute: async ({
        command,
        cwd: target = ".",
        timeout_ms: timeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      }) => {
        try {
          const { fullPath, relPath } = await resolveSafePath(options.rootDir, target);
          const info = await stat(fullPath);
          if (!info.isDirectory()) {
            throw new Error(`"${relPath}" is not a directory.`);
          }

          options.onToolCall?.(`run_command ${command}`);

          const preview = `Run command in ${relPath}:\n$ ${command}`;
          const approved = await options.confirmCommand(preview);
          if (!approved) {
            return "Denied by user. Do not retry this command unless the user asks.";
          }

          const result = await executeShellCommand({
            command,
            cwd: fullPath,
            timeoutMs,
          });
          return formatShellResult(result, timeoutMs);
        } catch (err) {
          return formatError(err);
        }
      },
    }),
  };
}
