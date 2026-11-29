import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { SessionEventLog } from "../src/session-event-log";
import type { Env } from "../src/types";

it("replays committed tool events after the cursor, in order", async () => {
  const stub = (env as unknown as Env).CODING_AGENT.getByName(`event-log-${crypto.randomUUID()}`);
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    const first = new SessionEventLog(sql);
    const cursor = first.append({ type: "tool_call", data: "call" }, '"call"')!;
    expect(first.append({ type: "token", data: "ignored" }, '"ignored"')).toBeUndefined();
    const result = first.append({ type: "tool_result", data: "result" }, '"result"');
    const message = first.append({ type: "message", data: "final" }, '"final"');
    const reopened = new SessionEventLog(sql);
    expect(reopened.replay(cursor)).toEqual({ kind: "events", events: [
      { id: result, type: "tool_result", data: '"result"' },
      { id: message, type: "message", data: '"final"' },
    ] });
    reopened.clear();
    expect(reopened.replay(cursor)).toEqual({ kind: "reset", latest: 0 });
    expect(reopened.append({ type: "message", data: "new" }, '"new"')).toBeGreaterThan(message!);
  });
});

it("asks the client to resync when a replay exceeds its retention budget", async () => {
  const stub = (env as unknown as Env).CODING_AGENT.getByName(`event-log-${crypto.randomUUID()}`);
  await runInDurableObject(stub, (_instance, state) => {
    const log = new SessionEventLog(state.storage.sql);
    const cursor = log.append({ type: "message", data: "first" }, '"first"')!;
    const oversized = "Z".repeat(65 * 1024);
    const latest = log.append({ type: "message", data: oversized }, JSON.stringify(oversized));
    expect(log.replay(cursor)).toEqual({ kind: "reset", latest });
    for (let i = 0; i < 129; ++i) log.append({ type: "message", data: i }, String(i));
    expect(log.replay(latest!)).toMatchObject({ kind: "reset" });
  });
});
