import type { Session } from "./session.js";

export function formatSessionBanner(session: Session, filePath: string, resumed: boolean): string {
  const status = resumed ? `resumed, ${session.messages.length} message(s)` : "new";
  return [
    "PatchKey",
    `Session:  ${session.id} (${status})`,
    `File:     ${filePath}`,
    "Commands: history, sessions, exit",
    "",
  ].join("\n");
}

export function formatPrompt(session: Session): string {
  return `[${session.id.slice(0, 8)}] > `;
}

export function formatSaved(count: number, text: string): string {
  return `  Saved #${count}: ${text}`;
}

export function formatHistory(messages: string[]): string {
  if (messages.length === 0) {
    return "  (No messages yet.)";
  }

  return messages.map((msg, index) => `  ${index + 1}. ${msg}`).join("\n");
}

export function formatSessions(sessions: Session[]): string {
  if (sessions.length === 0) {
    return "  (No saved sessions.)";
  }

  return sessions
    .map((item) => `  ${item.id}  (${item.messages.length} message(s), created ${item.createdAt})`)
    .join("\n");
}

export function formatInvalidSessionId(): string {
  return "Invalid session ID. Use only letters, numbers, hyphens, and underscores.";
}

export function formatExit(session: Session): string {
  return [
    "",
    `Session ${session.id} saved (${session.messages.length} message(s)).`,
    `Resume: bun src/index.ts ${session.id}`,
  ].join("\n");
}
