import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface Session {
  id: string;
  createdAt: string;
  messages: string[];
}

const SESSIONS_DIR = join(".patchkey", "sessions");
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

export function sessionFilePath(id: string): string {
  return join(SESSIONS_DIR, `${id}.json`);
}

function isSession(value: unknown): value is Session {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.createdAt === "string" &&
    Array.isArray(candidate.messages) &&
    candidate.messages.every((msg): msg is string => typeof msg === "string")
  );
}

function isFileNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function parseSession(raw: string): Session | null {
  const parsed: unknown = JSON.parse(raw);
  return isSession(parsed) ? parsed : null;
}

export async function loadOrCreateSession(id: string): Promise<{ session: Session; resumed: boolean }> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  const filePath = sessionFilePath(id);

  try {
    const raw = await readFile(filePath, "utf8");
    const session = parseSession(raw);

    if (session === null) {
      throw new Error(`Invalid session file format: ${filePath}`);
    }

    return { session, resumed: true };
  } catch (error) {
    if (!isFileNotFound(error)) {
      throw error;
    }

    const session: Session = {
      id,
      createdAt: new Date().toISOString(),
      messages: [],
    };
    await saveSession(session);
    return { session, resumed: false };
  }
}

export async function saveSession(session: Session): Promise<void> {
  await writeFile(sessionFilePath(session.id), JSON.stringify(session, null, 2), "utf8");
}

export async function listSessions(): Promise<Session[]> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  const entries = await readdir(SESSIONS_DIR);
  const sessions: Session[] = [];

  for (const entry of entries) {
    if (!entry.endsWith(".json")) {
      continue;
    }

    const raw = await readFile(join(SESSIONS_DIR, entry), "utf8");
    const session = parseSession(raw);
    if (session !== null) {
      sessions.push(session);
    }
  }

  sessions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return sessions;
}
