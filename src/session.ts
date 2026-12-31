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

export async function loadOrCreateSession(id: string): Promise<{ session: Session; resumed: boolean }> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  const filePath = sessionFilePath(id);

  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);

    if (!isSession(parsed)) {
      throw new Error(`Invalid session file format: ${filePath}`);
    }

    return { session: parsed, resumed: true };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      const session: Session = {
        id,
        createdAt: new Date().toISOString(),
        messages: [],
      };
      await saveSession(session);
      return { session, resumed: false };
    }
    throw error;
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
    const parsed: unknown = JSON.parse(raw);
    if (isSession(parsed)) {
      sessions.push(parsed);
    }
  }

  sessions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return sessions;
}
