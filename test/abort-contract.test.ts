import { describe, expect, it, vi } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Env } from "../src/types";
import { releaseMockSlowPrompt } from "./helpers/agentic-mock";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

import worker from "../src/index";

// HTTP abort keeps the upstream contract: 200 when it aborts the active
// prompt, 409 when there is nothing to abort. Clients (the web UI, the pi
// extension, MCP abort_prompt and this repo's own abort test) read 409 as
// "nothing running yet or any more".
async function call(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://dodo.example${path}`, init), env as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function createSession(): Promise<string> {
  const res = await call("/session", { method: "POST" });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

describe("HTTP abort contract", () => {
  it("answers 409 when no prompt is active", async () => {
    const sessionId = await createSession();
    const res = await call(`/session/${sessionId}/abort`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "No active prompt" });
  });

  it("aborts the active prompt once; a retry by prompt id answers 409 and keeps it aborted", async () => {
    const sessionId = await createSession();
    const ctx = createExecutionContext();
    const start = await worker.fetch(new Request(`https://dodo.example/session/${sessionId}/prompt`, {
      body: JSON.stringify({ content: "slow async prompt" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }), env as Env, ctx);
    expect(start.status).toBe(202);
    const { promptId } = (await start.json()) as { promptId: string };

    let first: Response | undefined;
    await vi.waitFor(async () => {
      first = await call(`/session/${sessionId}/abort?promptId=${promptId}`, { method: "POST" });
      expect(first.status).toBe(200);
    }, { interval: 50, timeout: 10000 });
    expect(await first!.json()).toEqual({ aborted: true, promptId });

    const retry = await call(`/session/${sessionId}/abort?promptId=${promptId}`, { method: "POST" });
    expect(retry.status).toBe(409);
    releaseMockSlowPrompt();
    await waitOnExecutionContext(ctx);
    await vi.waitFor(async () => {
      const { prompts } = (await (await call(`/session/${sessionId}/prompts`)).json()) as { prompts: Array<{ id: string; status: string }> };
      expect(prompts[0]).toMatchObject({ id: promptId, status: "aborted" });
    });
  });
});
