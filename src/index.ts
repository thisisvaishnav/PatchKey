import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const MODEL = "openai/gpt-oss-20b";
const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";

const apiKey = process.env.groq;
if (!apiKey) {
  console.error("Missing `groq` API key in .env.");
  process.exit(1);
}

const history: string[] = [];

interface GroqResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

async function askGroq(prompt: string): Promise<string> {
  const response = await fetch(GROQ_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Groq API error (${response.status}): ${errorText}`);
  }

  const data = (await response.json()) as GroqResponse;
  return data.choices?.[0]?.message?.content?.trim() ?? "(Empty response)";
}

const rl = createInterface({
  input,
  output,
  prompt: "Ask Groq: ",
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
    const prompt = text.trim();

    if (prompt.toLowerCase() === "exit") {
      break;
    }

    if (prompt === "") {
      showPrompt();
      continue;
    }

    try {
      const answer = await askGroq(prompt);
      const entry = `Prompt: ${prompt} | Answer: ${answer}`;
      history.push(entry);
      console.log(`\n${answer}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${message}`);
    }

    showPrompt();
  }

  console.log("History:", history);
} finally {
  rl.close();
}
