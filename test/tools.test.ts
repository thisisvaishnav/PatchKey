import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ModelMessage } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { runAgentTurn, trimHistory } from "../src/agent.js";
import { createGroqModel } from "../src/llm/groq.js";
import {
  createFileTools,
  editFileInputSchema,
  listFilesInputSchema,
  readFileInputSchema,
  writeFileInputSchema,
} from "../src/tools/files.js";
import { createSearchTools, searchFilesInputSchema } from "../src/tools/search.js";
import {
  createShellTools,
  executeShellCommand,
  formatShellResult,
  runCommandInputSchema,
} from "../src/tools/shell.js";

const EMPTY_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const EXEC_OPTS = {
  toolCallId: "test-call",
  messages: [],
};

describe("Zod tool input schemas", () => {
  it("rejects extra hallucinated keys and invalid values", () => {
    assert.equal(listFilesInputSchema.safeParse({ extra: true }).success, false);
    assert.equal(listFilesInputSchema.safeParse({ max_depth: 0 }).success, false);
    assert.equal(listFilesInputSchema.safeParse({ max_depth: 7 }).success, false);
    assert.equal(listFilesInputSchema.safeParse({ path: "src", max_depth: 2 }).success, true);

    assert.equal(
      readFileInputSchema.safeParse({ path: "a.ts", start_line: 5, end_line: 2 }).success,
      false,
    );
    assert.equal(readFileInputSchema.safeParse({ path: "" }).success, false);
    assert.equal(
      readFileInputSchema.safeParse({ path: "a.ts", start_line: 1, extra: "nope" }).success,
      false,
    );
    assert.equal(
      readFileInputSchema.safeParse({ path: "a.ts", start_line: 2, end_line: 4 }).success,
      true,
    );

    assert.equal(writeFileInputSchema.safeParse({ path: "a.ts", content: "" }).success, true);
    assert.equal(
      writeFileInputSchema.safeParse({ path: "a.ts", content: "hi", overwrite: true }).success,
      false,
    );

    assert.equal(
      editFileInputSchema.safeParse({ path: "a.ts", target: "", replacement: "x" }).success,
      false,
    );
    assert.equal(
      editFileInputSchema.safeParse({ path: "a.ts", target: "a", replacement: "b" }).success,
      true,
    );

    assert.equal(searchFilesInputSchema.safeParse({ query: "" }).success, false);
    assert.equal(searchFilesInputSchema.safeParse({ query: "hi", extra: 1 }).success, false);
    assert.equal(searchFilesInputSchema.safeParse({ query: "hi", max_results: 0 }).success, false);
    assert.equal(
      searchFilesInputSchema.safeParse({ query: "hi", max_results: 201 }).success,
      false,
    );
    assert.equal(
      searchFilesInputSchema.safeParse({
        query: "hello",
        path: "src",
        glob: "*.ts",
        fixed_strings: true,
        case_sensitive: true,
        max_results: 10,
      }).success,
      true,
    );

    assert.equal(runCommandInputSchema.safeParse({ command: "" }).success, false);
    assert.equal(runCommandInputSchema.safeParse({ command: "ls", extra: true }).success, false);
    assert.equal(runCommandInputSchema.safeParse({ command: "ls", timeout_ms: 500 }).success, false);
    assert.equal(
      runCommandInputSchema.safeParse({ command: "ls", timeout_ms: 120_001 }).success,
      false,
    );
    assert.equal(
      runCommandInputSchema.safeParse({ command: "echo hi", cwd: "src", timeout_ms: 5000 }).success,
      true,
    );
  });
});

describe("AI SDK file tools", () => {
  let rootDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "patchkey-root-"));
    outsideDir = await mkdtemp(join(tmpdir(), "patchkey-out-"));
    await mkdir(join(rootDir, "src"), { recursive: true });
    await mkdir(join(rootDir, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(rootDir, ".git"), { recursive: true });
    await writeFile(join(rootDir, "src", "hello.ts"), "line1\nline2\nline3\nline4\n", "utf8");
    await writeFile(join(rootDir, "README.md"), "hello\n", "utf8");
    await writeFile(join(rootDir, "node_modules", "pkg", "index.js"), "ignored\n", "utf8");
    await writeFile(join(rootDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(join(outsideDir, "secret.txt"), "top secret\n", "utf8");
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("list_files lists workspace entries and skips .git and node_modules", async () => {
    const tools = createFileTools({ rootDir, confirmWrite: async () => false });
    const out = await tools.list_files.execute!({}, EXEC_OPTS);
    assert.equal(out, "README.md\nsrc/\nsrc/hello.ts");
  });

  it("read_file returns numbered lines for a full file and a requested line range", async () => {
    const tools = createFileTools({ rootDir, confirmWrite: async () => false });
    const full = await tools.read_file.execute!({ path: "src/hello.ts" }, EXEC_OPTS);
    assert.match(String(full), /^File: src\/hello\.ts \(lines 1-5 of 5\)/);
    assert.match(String(full), /2: line2/);
    assert.match(String(full), /4: line4/);

    const block = await tools.read_file.execute!(
      { path: "src/hello.ts", start_line: 2, end_line: 3 },
      EXEC_OPTS,
    );
    assert.equal(
      block,
      "File: src/hello.ts (lines 2-3 of 5)\n2: line2\n3: line3\n... (use start_line=4 to read more)",
    );
  });

  it("read_file rejects binary files, path traversal, and symlink escapes", async () => {
    const tools = createFileTools({ rootDir, confirmWrite: async () => false });

    await writeFile(join(rootDir, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
    const binary = await tools.read_file.execute!({ path: "bin.dat" }, EXEC_OPTS);
    assert.match(String(binary), /^Error: .*binary file/);

    const traversal = await tools.read_file.execute!({ path: "../secret.txt" }, EXEC_OPTS);
    assert.match(String(traversal), /^Error: .*outside the workspace root/);

    await symlink(join(outsideDir, "secret.txt"), join(rootDir, "escape.txt"));
    const escaped = await tools.read_file.execute!({ path: "escape.txt" }, EXEC_OPTS);
    assert.match(String(escaped), /^Error: .*outside the workspace root/);
  });

  it("write_file creates and overwrites only after confirmation", async () => {
    const previews: string[] = [];
    const denyTools = createFileTools({
      rootDir,
      confirmWrite: async (preview) => {
        previews.push(preview);
        return false;
      },
    });

    const denied = await denyTools.write_file.execute!(
      { path: "new/file.ts", content: "export const x = 1;\n" },
      EXEC_OPTS,
    );
    assert.match(String(denied), /^Denied by user/);
    assert.equal(previews.length, 1);
    assert.match(previews[0] ?? "", /Create new\/file\.ts/);
    await assert.rejects(() => readFile(join(rootDir, "new/file.ts"), "utf8"));

    const allowTools = createFileTools({
      rootDir,
      confirmWrite: async (preview) => {
        previews.push(preview);
        return true;
      },
    });

    const created = await allowTools.write_file.execute!(
      { path: "new/file.ts", content: "export const x = 1;\n" },
      EXEC_OPTS,
    );
    assert.match(String(created), /^Created new\/file\.ts/);
    assert.equal(await readFile(join(rootDir, "new/file.ts"), "utf8"), "export const x = 1;\n");

    const overwritten = await allowTools.write_file.execute!(
      { path: "new/file.ts", content: "export const x = 2;\n" },
      EXEC_OPTS,
    );
    assert.match(String(overwritten), /^Overwrote new\/file\.ts/);
    assert.match(previews[2] ?? "", /Overwrite new\/file\.ts/);
    assert.equal(await readFile(join(rootDir, "new/file.ts"), "utf8"), "export const x = 2;\n");
  });

  it("write_file blocks creating a file through a symlinked directory outside root", async () => {
    await symlink(outsideDir, join(rootDir, "linked-out"));
    const tools = createFileTools({ rootDir, confirmWrite: async () => true });
    const out = await tools.write_file.execute!(
      { path: "linked-out/nested/pwn.txt", content: "nope" },
      EXEC_OPTS,
    );
    assert.match(String(out), /^Error: .*outside the workspace root/);
  });

  it("edit_file replaces unique matches after confirmation and rejects missing/ambiguous matches before prompting", async () => {
    let promptCount = 0;
    const allowTools = createFileTools({
      rootDir,
      confirmWrite: async () => {
        promptCount++;
        return true;
      },
    });

    const missing = await allowTools.edit_file.execute!(
      { path: "src/hello.ts", target: "nope", replacement: "yup" },
      EXEC_OPTS,
    );
    assert.match(String(missing), /^Error: target text was not found/);
    assert.equal(promptCount, 0);

    await writeFile(join(rootDir, "dup.txt"), "abc\nabc\n", "utf8");
    const ambiguous = await allowTools.edit_file.execute!(
      { path: "dup.txt", target: "abc", replacement: "xyz" },
      EXEC_OPTS,
    );
    assert.match(String(ambiguous), /^Error: target text matched 2 times/);
    assert.equal(promptCount, 0);

    const denyTools = createFileTools({
      rootDir,
      confirmWrite: async (preview) => {
        promptCount++;
        assert.match(preview, /- line2/);
        assert.match(preview, /\+ updated/);
        return false;
      },
    });
    const denied = await denyTools.edit_file.execute!(
      { path: "src/hello.ts", target: "line2", replacement: "updated" },
      EXEC_OPTS,
    );
    assert.match(String(denied), /^Denied by user/);
    assert.equal(promptCount, 1);
    assert.equal(
      await readFile(join(rootDir, "src/hello.ts"), "utf8"),
      "line1\nline2\nline3\nline4\n",
    );

    const edited = await allowTools.edit_file.execute!(
      { path: "src/hello.ts", target: "line2", replacement: "updated" },
      EXEC_OPTS,
    );
    assert.equal(edited, "Edited src/hello.ts.");
    assert.equal(
      await readFile(join(rootDir, "src/hello.ts"), "utf8"),
      "line1\nupdated\nline3\nline4\n",
    );
  });
});

describe("createGroqModel", () => {
  it("throws when apiKey is missing and returns a model when provided", () => {
    assert.throws(() => createGroqModel(""), /Missing `groq` API key/);
    const model = createGroqModel("test-key");
    assert.ok(model);
  });
});

describe("runAgentTurn with AI SDK streamText and Zod validation", () => {
  it("runs a multi-step tool call loop and appends responseMessages to history", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "patchkey-agent-"));
    try {
      await writeFile(join(rootDir, "note.txt"), "alpha\nbeta\n", "utf8");
      const history: ModelMessage[] = [{ role: "user", content: "Read line 2 of note.txt" }];
      const output: string[] = [];
      const toolLogs: string[] = [];
      let callCount = 0;

      const model = new MockLanguageModelV4({
        doStream: async () => {
          callCount++;
          if (callCount === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: "text-start", id: "t1" },
                  { type: "text-delta", id: "t1", delta: "Let me check." },
                  { type: "text-end", id: "t1" },
                  {
                    type: "tool-call",
                    toolCallId: "call_read",
                    toolName: "read_file",
                    input: JSON.stringify({ path: "note.txt", start_line: 2, end_line: 2 }),
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage: EMPTY_USAGE,
                  },
                ],
              }),
            };
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "t2" },
                { type: "text-delta", id: "t2", delta: "Line 2 is beta." },
                { type: "text-end", id: "t2" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: EMPTY_USAGE,
                },
              ],
            }),
          };
        },
      });

      await runAgentTurn({
        history,
        rootDir,
        confirmWrite: async () => true,
        onText: (chunk) => output.push(chunk),
        onToolCall: (label) => toolLogs.push(label),
        model,
      });

      assert.equal(callCount, 2);
      assert.deepEqual(toolLogs, ["read_file note.txt (lines 2-2)"]);
      assert.equal(output.join(""), "Let me check.\nLine 2 is beta.");
      assert.equal(history.length, 4);
      assert.equal(history[1]?.role, "assistant");
      assert.equal(history[2]?.role, "tool");
      assert.equal(history[3]?.role, "assistant");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("blocks execution when the model hallucinates invalid tool arguments", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "patchkey-zod-"));
    try {
      await writeFile(join(rootDir, "note.txt"), "alpha\n", "utf8");
      const history: ModelMessage[] = [{ role: "user", content: "Read note.txt" }];
      const toolLogs: string[] = [];
      let callCount = 0;

      const model = new MockLanguageModelV4({
        doStream: async () => {
          callCount++;
          if (callCount === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: "tool-call",
                    toolCallId: "call_bad",
                    toolName: "read_file",
                    input: JSON.stringify({ path: "note.txt", invented_flag: true }),
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage: EMPTY_USAGE,
                  },
                ],
              }),
            };
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "Fixed." },
                { type: "text-end", id: "t1" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: EMPTY_USAGE,
                },
              ],
            }),
          };
        },
      });

      await runAgentTurn({
        history,
        rootDir,
        confirmWrite: async () => true,
        onText: () => {},
        onToolCall: (label) => toolLogs.push(label),
        model,
      });

      assert.equal(callCount, 2);
      // read_file execute handler must never have been invoked for invalid Zod input
      assert.deepEqual(toolLogs, []);
      assert.equal(history[2]?.role, "tool");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("trimHistory removes oldest turns on a user boundary without orphaning tool messages", () => {
    const history: ModelMessage[] = [
      { role: "user", content: "u1" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "list_files",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "list_files",
            output: { type: "text", value: "a.ts" },
          },
        ],
      },
      { role: "assistant", content: "done1" },
      { role: "user", content: "u2" },
      { role: "assistant", content: "done2" },
    ];

    trimHistory(history, 4);
    assert.deepEqual(history, [
      { role: "user", content: "u2" },
      { role: "assistant", content: "done2" },
    ]);
  });

  it("wires search_files and run_command into the agent tool loop", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "patchkey-agent-all-"));
    try {
      await writeFile(join(rootDir, "hello.txt"), "needle_value\n", "utf8");
      const history: ModelMessage[] = [{ role: "user", content: "Search and echo" }];
      const toolLogs: string[] = [];
      let callCount = 0;

      const model = new MockLanguageModelV4({
        doStream: async () => {
          callCount++;
          if (callCount === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: "tool-call",
                    toolCallId: "call_search",
                    toolName: "search_files",
                    input: JSON.stringify({ query: "needle_value" }),
                  },
                  {
                    type: "tool-call",
                    toolCallId: "call_cmd",
                    toolName: "run_command",
                    input: JSON.stringify({ command: "echo agent-ok" }),
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage: EMPTY_USAGE,
                  },
                ],
              }),
            };
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: "All done." },
                { type: "text-end", id: "t1" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: EMPTY_USAGE,
                },
              ],
            }),
          };
        },
      });

      await runAgentTurn({
        history,
        rootDir,
        confirmWrite: async () => false,
        confirmCommand: async () => true,
        onText: () => {},
        onToolCall: (label) => toolLogs.push(label),
        model,
      });

      assert.equal(callCount, 2);
      assert.deepEqual(toolLogs, [
        'search_files "needle_value" in .',
        "run_command echo agent-ok",
      ]);
      const toolMsg = history.find((m) => m.role === "tool");
      assert.ok(toolMsg && Array.isArray(toolMsg.content));
      const serialized = JSON.stringify(toolMsg.content);
      assert.match(serialized, /hello\.txt:1:1:needle_value/);
      assert.match(serialized, /Exit code: 0/);
      assert.match(serialized, /agent-ok/);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});

describe("ripgrep search_files tool", () => {
  let rootDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "patchkey-rg-"));
    outsideDir = await mkdtemp(join(tmpdir(), "patchkey-rg-out-"));
    await mkdir(join(rootDir, "src"), { recursive: true });
    await mkdir(join(rootDir, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(rootDir, ".git"), { recursive: true });
    await writeFile(
      join(rootDir, "src", "app.ts"),
      "export const Greeting = 'Hello World';\nexport const flag = '--verbose';\nconst a = [1, 2];\n",
      "utf8",
    );
    await writeFile(join(rootDir, "README.md"), "hello readme\nhello again\n", "utf8");
    await writeFile(join(rootDir, "node_modules", "pkg", "index.js"), "hello ignored\n", "utf8");
    await writeFile(join(rootDir, ".git", "config"), "hello git\n", "utf8");
    await writeFile(join(outsideDir, "secret.txt"), "hello secret\n", "utf8");
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("finds matches, skips .git/node_modules, and respects glob/case/fixed_strings/max_results", async () => {
    const tools = createSearchTools({ rootDir });

    const all = String(await tools.search_files.execute!({ query: "hello" }, EXEC_OPTS));
    assert.match(all, /README\.md:1:1:hello readme/);
    assert.match(all, /README\.md:2:1:hello again/);
    assert.match(all, /src\/app\.ts:1:26:export const Greeting = 'Hello World';/);
    assert.doesNotMatch(all, /node_modules/);
    assert.doesNotMatch(all, /\.git/);

    const tsOnly = String(
      await tools.search_files.execute!(
        { query: "hello", glob: "*.ts", case_sensitive: true },
        EXEC_OPTS,
      ),
    );
    assert.equal(tsOnly, "No matches found.");

    const exactCase = String(
      await tools.search_files.execute!(
        { query: "Hello", glob: "*.ts", case_sensitive: true },
        EXEC_OPTS,
      ),
    );
    assert.match(exactCase, /^src\/app\.ts:1:26:/);

    const literalRegex = String(
      await tools.search_files.execute!({ query: "[1, 2]", fixed_strings: true }, EXEC_OPTS),
    );
    assert.match(literalRegex, /src\/app\.ts:3:11:const a = \[1, 2\];/);

    const dashQuery = String(await tools.search_files.execute!({ query: "--verbose" }, EXEC_OPTS));
    assert.match(dashQuery, /src\/app\.ts:2:22:/);

    const capped = String(
      await tools.search_files.execute!({ query: "hello", max_results: 2 }, EXEC_OPTS),
    );
    assert.match(capped, /\.\.\. \(truncated at 2 matches/);
    assert.equal(capped.split("\n").length, 3);
  });

  it("returns explicit errors for invalid regex, traversal, and symlink escape", async () => {
    const tools = createSearchTools({ rootDir });

    const invalidRegex = String(await tools.search_files.execute!({ query: "[" }, EXEC_OPTS));
    assert.match(invalidRegex, /^Error: /);

    const traversal = String(
      await tools.search_files.execute!({ query: "hello", path: "../" }, EXEC_OPTS),
    );
    assert.match(traversal, /^Error: .*outside the workspace root/);

    await symlink(outsideDir, join(rootDir, "linked-out"));
    const escaped = String(
      await tools.search_files.execute!({ query: "hello", path: "linked-out" }, EXEC_OPTS),
    );
    assert.match(escaped, /^Error: .*outside the workspace root/);
  });
});

describe("shell run_command tool", () => {
  let rootDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "patchkey-sh-"));
    outsideDir = await mkdtemp(join(tmpdir(), "patchkey-sh-out-"));
    await mkdir(join(rootDir, "sub"), { recursive: true });
    await writeFile(join(rootDir, "sub", "marker.txt"), "ok\n", "utf8");
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("captures stdout, stderr, and exit codes for success and failure", async () => {
    const ok = await executeShellCommand({
      command: `node -e "console.log('out-msg'); console.error('err-msg');"`,
      cwd: rootDir,
    });
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.timedOut, false);
    assert.equal(ok.stdout.trim(), "out-msg");
    assert.equal(ok.stderr.trim(), "err-msg");

    const formattedOk = formatShellResult(ok, 30_000);
    assert.equal(formattedOk, "Exit code: 0\nstdout:\nout-msg\nstderr:\nerr-msg");

    const fail = await executeShellCommand({
      command: `node -e "console.error('boom'); process.exit(7);"`,
      cwd: rootDir,
    });
    assert.equal(fail.exitCode, 7);
    assert.equal(fail.stderr.trim(), "boom");
    assert.equal(formatShellResult(fail, 30_000), "Exit code: 7\nstderr:\nboom");
  });

  it("requires confirmation, runs inside cwd, and blocks cwd escapes", async () => {
    const previews: string[] = [];
    const denyTools = createShellTools({
      rootDir,
      confirmCommand: async (preview) => {
        previews.push(preview);
        return false;
      },
    });

    const denied = String(
      await denyTools.run_command.execute!(
        { command: `node -e "require('fs').writeFileSync('nope.txt', 'x')"` },
        EXEC_OPTS,
      ),
    );
    assert.match(denied, /^Denied by user/);
    assert.equal(previews.length, 1);
    assert.match(previews[0] ?? "", /Run command in \.:\n\$ node -e/);
    await assert.rejects(() => readFile(join(rootDir, "nope.txt"), "utf8"));

    const allowTools = createShellTools({
      rootDir,
      confirmCommand: async () => true,
    });

    const ran = String(
      await allowTools.run_command.execute!(
        { command: `node -e "console.log(require('fs').readFileSync('marker.txt','utf8').trim())"`, cwd: "sub" },
        EXEC_OPTS,
      ),
    );
    assert.equal(ran, "Exit code: 0\nstdout:\nok");

    const escapeTraversal = String(
      await allowTools.run_command.execute!({ command: "pwd", cwd: ".." }, EXEC_OPTS),
    );
    assert.match(escapeTraversal, /^Error: .*outside the workspace root/);

    await symlink(outsideDir, join(rootDir, "linked-out"));
    const escapeSymlink = String(
      await allowTools.run_command.execute!({ command: "pwd", cwd: "linked-out" }, EXEC_OPTS),
    );
    assert.match(escapeSymlink, /^Error: .*outside the workspace root/);

    const fileAsCwd = String(
      await allowTools.run_command.execute!({ command: "pwd", cwd: "sub/marker.txt" }, EXEC_OPTS),
    );
    assert.match(fileAsCwd, /^Error: "sub\/marker\.txt" is not a directory\./);
  });

  it("enforces timeout and truncates oversized stdout/stderr", async () => {
    const timedOut = await executeShellCommand({
      command: `node -e "setTimeout(() => {}, 10000)"`,
      cwd: rootDir,
      timeoutMs: 250,
    });
    assert.equal(timedOut.timedOut, true);
    assert.match(formatShellResult(timedOut, 250), /^Command timed out after 250ms/);

    const truncated = await executeShellCommand({
      command: `node -e "process.stdout.write('a'.repeat(500)); process.stderr.write('b'.repeat(500));"`,
      cwd: rootDir,
      maxOutputBytes: 100,
    });
    assert.equal(truncated.exitCode, 0);
    assert.equal(truncated.stdoutTruncated, true);
    assert.equal(truncated.stderrTruncated, true);
    assert.equal(truncated.stdout.length, 100);
    assert.equal(truncated.stderr.length, 100);
    assert.match(formatShellResult(truncated, 30_000, 100), /stdout truncated at 100 bytes/);
    assert.match(formatShellResult(truncated, 30_000, 100), /stderr truncated at 100 bytes/);
  });
});
