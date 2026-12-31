import { randomUUID } from "node:crypto";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import {
  formatExit,
  formatHistory,
  formatInvalidSessionId,
  formatPrompt,
  formatSaved,
  formatSessionBanner,
  formatSessions,
} from "./format.js";
import {
  isValidSessionId,
  listSessions,
  loadOrCreateSession,
  saveSession,
  sessionFilePath,
} from "./session.js";

async function main(): Promise<void> {
  const requestedId = process.argv[2];
  if (requestedId !== undefined && !isValidSessionId(requestedId)) {
    console.error(formatInvalidSessionId());
    process.exit(1);
  }

  const sessionId = requestedId ?? randomUUID();
  const { session, resumed } = await loadOrCreateSession(sessionId);

  console.log(formatSessionBanner(session, sessionFilePath(session.id), resumed));

  const rl = createInterface({
    input,
    output,
    prompt: formatPrompt(session),
  });

  let closed = false;
  rl.once("close", () => {
    closed = true;
  });

  const showPrompt = (): void => {
    if (!closed) {
      rl.prompt();
    }
  };

  try {
    showPrompt();

    for await (const text of rl) {
      const command = text.trim().toLowerCase();

      if (command === "exit") {
        break;
      }

      switch (command) {
        case "history":
          console.log(formatHistory(session.messages));
          break;
        case "sessions": {
          const allSessions = await listSessions();
          console.log(formatSessions(allSessions));
          break;
        }
        default:
          session.messages.push(text);
          await saveSession(session);
          console.log(formatSaved(session.messages.length, text));
          break;
      }

      showPrompt();
    }

    console.log(formatExit(session));
  } finally {
    rl.close();
  }
}

await main();
