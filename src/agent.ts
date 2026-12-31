import { stepCountIs, streamText, type LanguageModel, type ModelMessage } from "ai";
import { createGroqModel, SYSTEM_PROMPT } from "./llm/groq.js";
import { createFileTools, type ToolExecutionOptions } from "./tools/files.js";
import { createSearchTools } from "./tools/search.js";
import { createShellTools, type ShellToolOptions } from "./tools/shell.js";

const DEFAULT_MAX_STEPS = 10;
const DEFAULT_MAX_HISTORY = 20;

export interface AgentTurnOptions {
  history: ModelMessage[];
  rootDir: string;
  confirmWrite: ToolExecutionOptions["confirmWrite"];
  confirmCommand?: ShellToolOptions["confirmCommand"] | undefined;
  onText: (chunk: string) => void;
  onToolCall?: ((label: string) => void) | undefined;
  model?: LanguageModel | undefined;
  maxSteps?: number | undefined;
}

export function trimHistory(history: ModelMessage[], maxMessages = DEFAULT_MAX_HISTORY): void {
  if (history.length <= maxMessages) return;

  let dropCount = history.length - maxMessages;
  while (dropCount < history.length && history[dropCount]?.role !== "user") {
    dropCount++;
  }

  // Only trim on a user boundary so assistant tool calls stay paired with tool results.
  if (dropCount < history.length) {
    history.splice(0, dropCount);
  }
}

export async function runAgentTurn(options: AgentTurnOptions): Promise<void> {
  const { history, rootDir, confirmWrite, onText, onToolCall } = options;
  const confirmCommand = options.confirmCommand ?? confirmWrite;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const model = options.model ?? createGroqModel();

  const result = streamText({
    model,
    instructions: SYSTEM_PROMPT,
    messages: history,
    tools: {
      ...createFileTools({ rootDir, confirmWrite, onToolCall }),
      ...createSearchTools({ rootDir, onToolCall }),
      ...createShellTools({ rootDir, confirmCommand, onToolCall }),
    },
    stopWhen: stepCountIs(maxSteps),
  });

  let stepHasText = false;

  for await (const part of result.fullStream) {
    switch (part.type) {
      case "text-delta":
        stepHasText = true;
        onText(part.text);
        break;
      case "tool-call":
        if (stepHasText) {
          onText("\n");
          stepHasText = false;
        }
        break;
      case "finish-step":
        stepHasText = false;
        break;
      case "error":
        throw part.error instanceof Error ? part.error : new Error(String(part.error));
      default:
        break;
    }
  }

  const [responseMessages, steps] = await Promise.all([result.responseMessages, result.steps]);
  history.push(...responseMessages);

  const lastStep = steps.at(-1);
  if (steps.length >= maxSteps && lastStep && lastStep.toolCalls.length > 0) {
    onText(`\n[stopped] Reached maximum tool-call steps (${maxSteps}).`);
  }
}
