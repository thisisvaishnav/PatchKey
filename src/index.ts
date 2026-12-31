import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { askGroq, type ChatMessage } from "./llm/groq.js";

const rl = createInterface({
  input: stdin,
  output: stdout,
  prompt: "Ask Patch: ",
});

const history: ChatMessage[] = [];

try {
  rl.prompt();

  for await (const line of rl) {
    const ask = line.trim();
    if (ask.toLowerCase() === "exit") {
      break;
    }
    if (ask.toLowerCase() === "/clear"){
      history.length = 0;
      console.log("History cleared.");
      rl.prompt();
      continue;
    }
    if (history.length > 20) {
      history.shift(); // Remove the oldest message to maintain a maximum of 20 messages
    }
    
    if (ask) {
      history.push({ role: "user", content: ask });
      console.log("Thinking...");

      let reply = "";
      for await (const chunk of askGroq(history)) {
        reply += chunk;
        stdout.write(chunk);
      }

      if (reply) {
        history.push({ role: "assistant", content: reply });
      }
      console.log("\n");
    }

    rl.prompt();
  }
} finally {
  rl.close();
}
