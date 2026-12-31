import { createGroq } from "@ai-sdk/groq";
import type { LanguageModel } from "ai";

export const GROQ_MODEL = "openai/gpt-oss-20b";
export const SYSTEM_PROMPT =
  "You are PatchKey, a software engineering coding agent. Use list_files, search_files, and read_file (with start_line/end_line for specific blocks of code) to inspect relevant files before editing. Use write_file to create or overwrite files and edit_file for targeted exact replacements; both require user confirmation. Use run_command to execute shell commands (such as tests, builds, or typechecks); it captures stdout, stderr, and the exit code and requires user confirmation. Never claim a command was run if it was denied or failed. Keep changes scoped to the task and match existing conventions. Final response: concise summary with changed file paths, key functions, and any remaining blockers.";

export function createGroqModel(apiKey = process.env.groq): LanguageModel {
  if (!apiKey) {
    throw new Error("Missing `groq` API key in .env.");
  }
  const groq = createGroq({ apiKey });
  return groq(GROQ_MODEL);
}
