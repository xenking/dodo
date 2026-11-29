import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";

async function post(path: string, body?: unknown, key?: string): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://dodo.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

it("returns a stored response for the same prompt key and rejects changed input", async () => {
  const created = await post("/session");
  expect(created.status).toBe(201);
  const { id } = await created.json<{ id: string }>();
  const path = `/session/${id}/prompt`;
  const key = "prompt-receipt";
  const payload = { content: "offline prompt", callbackUrl: "ftp://fixture.invalid/notification" };
  const first = await post(path, payload, key);
  const retry = await post(path, payload, key);
  const conflict = await post(path, { ...payload, content: "different prompt" }, key);
  expect(first.status).toBe(400);
  expect(retry.status).toBe(first.status);
  expect(await retry.json()).toEqual(await first.json());
  expect(retry.headers.get("idempotent-replay")).toBe("true");
  expect(conflict.status).toBe(409);
});
