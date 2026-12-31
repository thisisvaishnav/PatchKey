const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = "openai/gpt-oss-20b";
const sysp =
  "You are a software engineering coding agent. Inspect relevant files before editing, keep changes scoped to the task, and match existing conventions. Run tests, linters, or typechecks after edits and report pass/fail results. Ask before running destructive commands or changing secrets/env files. Final response: concise summary with changed file paths, key functions, and any remaining blockers";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export async function* askGroq(messages: ChatMessage[]): AsyncGenerator<string> {
  const apiKey = process.env.groq;
  if (!apiKey) throw new Error("Missing `groq` API key in .env.");

  const response = await fetch(GROQ_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      stream: true,
      messages: [{ role: "system", content: sysp }, ...messages],
    }),
  });

  if (!response.ok) {
    throw new Error(`Groq API error (${response.status}): ${await response.text()}`);
  }
  if (!response.body) {
    throw new Error("Empty response body from Groq.");
  }

  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:") || trimmed === "data: [DONE]") continue;

      const json = JSON.parse(trimmed.slice(5).trim());
      const text = json.choices?.[0]?.delta?.content;
      if (text) yield text;
    }
  }
}
