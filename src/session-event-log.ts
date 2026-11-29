import type { SessionEvent } from "./types";

const retainedEvents = 128;
const maxEventBytes = 64 * 1024;
const resumableTypes = new Set(["message", "tool_call", "tool_result"]);

type StoredEvent = { id: number; type: string; data: string | null };
type Replay = { kind: "events"; events: StoredEvent[] } | { kind: "reset"; latest: number };

export class SessionEventLog {
  constructor(private readonly sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS session_events (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, data TEXT)");
  }

  append(event: SessionEvent, data: string): number | undefined {
    if (!resumableTypes.has(event.type)) return undefined;
    const bounded = new TextEncoder().encode(data).byteLength <= maxEventBytes ? data : null;
    const { id } = this.sql.exec<{ id: number }>(
      "INSERT INTO session_events (type, data) VALUES (?, ?) RETURNING id", event.type, bounded,
    ).one();
    this.sql.exec("DELETE FROM session_events WHERE id <= ?", id - retainedEvents);
    return id;
  }

  replay(cursor: number): Replay {
    const { oldest, latest } = this.sql.exec<{ oldest: number | null; latest: number | null }>(
      "SELECT MIN(id) AS oldest, MAX(id) AS latest FROM session_events",
    ).one();
    if (cursor > (latest ?? 0) || (oldest !== null && cursor < oldest - 1)) {
      return { kind: "reset", latest: latest ?? 0 };
    }
    const events = this.sql.exec<StoredEvent>(
      "SELECT id, type, data FROM session_events WHERE id > ? ORDER BY id", cursor,
    ).toArray();
    if (events.some((event) => event.data === null)) return { kind: "reset", latest: latest ?? 0 };
    return { kind: "events", events };
  }

  clear(): void {
    this.sql.exec("DELETE FROM session_events");
  }
}
