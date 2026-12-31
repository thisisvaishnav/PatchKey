import { randomUUID } from "node:crypto";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import {
  isValidSessionId,
  listSessions,
  loadOrCreateSession,
  saveSession,
  sessionFilePath,
} from "./session.js";

const requestedId = process.argv[2];
if (requestedId !== undefined && !isValidSessionId(requestedId)) {
  console.error("Invalid session ID. Use only letters, numbers, hyphens, and underscores.");
  process.exit(1);
}

const sessionId = requestedId ?? randomUUID();
const { session, resumed } = await loadOrCreateSession(sessionId);

console.log(
  resumed
    ? `Resumed session ${session.id} (${session.messages.length} message(s))`
    : `Started new session ${session.id}`,
);
console.log(`Saved to: ${sessionFilePath(session.id)}`);

const rl = createInterface({
  input,
  output,
  prompt: `[${session.id.slice(0, 8)}] ("history", "sessions", "exit") > `,
});

let closed = false;
rl.once("close", () => {
  closed = true;
});

function showPrompt(): void {
  if (!closed) {
    rl.prompt();
  }
}

try {
  showPrompt();

  for await (const text of rl) {
    const command = text.trim().toLowerCase();

    if (command === "exit") {
      break;
    }

    if (command === "history") {
      console.log(session.messages);
      showPrompt();
      continue;
    }

    if (command === "sessions") {
      const all = await listSessions();
      for (const item of all) {
        console.log(`${item.id} (${item.messages.length} message(s), created ${item.createdAt})`);
      }
      showPrompt();
      continue;
    }

    session.messages.push(text);
    await saveSession(session);
    console.log(`Saved (${session.messages.length}): ${text}`);
    showPrompt();
  }

  console.log(`Session ${session.id} saved (${session.messages.length} message(s)).`);
  console.log(`Resume with: bun src/index.ts ${session.id}`);
} finally {
  rl.close();
}
