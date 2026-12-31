import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const rl = createInterface({
  input,
  output,
  prompt: "Enter text: ",
});
const history: string[] = [];

try {
  rl.prompt();

  for await (const text of rl) {
    if (text.trim().toLowerCase() === "exit") {
      break;
    }

    const answer = `You entered: ${text}`;
    const entry = `Prompt: ${text} | Answer: ${answer}`;
    history.push(entry);

    console.log(answer);
    rl.prompt();
  }

  console.log("History:", history);
} finally {
  rl.close();
}
