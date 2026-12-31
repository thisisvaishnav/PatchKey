import { createInterface } from "node:readline";
import { cwd, stdin, stdout } from "node:process";
import type { ModelMessage } from "ai";
import { runAgentTurn, trimHistory } from "./agent.js";

const rl = createInterface({
  input: stdin,
  output: stdout,
});

const pendingLines: string[] = [];
const waiters: Array<(line: string | null) => void> = [];
let closed = false;

rl.on("line", (line) => {
  const waiter = waiters.shift();
  if (waiter) {
    waiter(line);
  } else {
    pendingLines.push(line);
  }
});

rl.on("close", () => {
  closed = true;
  while (waiters.length > 0) {
    waiters.shift()?.(null);
  }
});

function readLine(promptText: string): Promise<string | null> {
  stdout.write(promptText);
  const queued = pendingLines.shift();
  if (queued !== undefined) {
    return Promise.resolve(queued);
  }
  if (closed) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    waiters.push(resolve);
  });
}

const history: ModelMessage[] = [];
const rootDir = cwd();

async function confirmAction(preview: string, prompt: string): Promise<boolean> {
  console.log(`\n${preview}`);
  const answer = await readLine(prompt);
  if (answer === null) return false;
  const normalized = answer.trim().toLowerCase();
  return normalized === "y" || normalized === "yes";
}

function confirmWrite(preview: string): Promise<boolean> {
  return confirmAction(preview, "Apply this change? [y/N]: ");
}

function confirmCommand(preview: string): Promise<boolean> {
  return confirmAction(preview, "Run this command? [y/N]: ");
}

try {
  while (true) {
    const line = await readLine("Ask Patch: ");
    if (line === null) {
      break;
    }

    const ask = line.trim();
    if (ask.toLowerCase() === "exit") {
      break;
    }
    if (ask.toLowerCase() === "/clear") {
      history.length = 0;
      console.log("History cleared.");
      continue;
    }
    if (!ask) {
      continue;
    }

    trimHistory(history);
    const turnStart = history.length;
    history.push({ role: "user", content: ask });
    console.log("Thinking...");

    try {
      await runAgentTurn({
        history,
        rootDir,
        confirmWrite,
        confirmCommand,
        onText: (chunk) => {
          stdout.write(chunk);
        },
        onToolCall: (label) => {
          console.log(`[tool] ${label}`);
        },
      });
      console.log("\n");
    } catch (err) {
      history.splice(turnStart);
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\nError: ${message}\n`);
    }
  }
} finally {
  rl.close();
}
