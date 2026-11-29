import { beforeAll, describe, expect, it, vi } from "vitest";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Env } from "../src/types";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

import worker from "../src/index";

// The test Worker authenticates every request as dev@dodo.local. These tests
// make dev@dodo.local a readwrite guest on a session that alice owns and
// check that the guest's requests never become the session owner.
const typedEnv = env as Env;
const OWNER = "alice@example.com";
const GUEST = "dev@dodo.local";

async function call(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://dodo.example${path}`, init), typedEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, { body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers }, method: "POST" });

const storedOwner = (sessionId: string) =>
  runInDurableObject(typedEnv.CODING_AGENT.getByName(sessionId), async (agent) =>
    (agent as unknown as { readMetadata(key: string): string | null }).readMetadata("owner_email"));

async function aliceSessionSharedWithGuest(bindOwner: boolean): Promise<string> {
  const sessionId = crypto.randomUUID();
  const uc = typedEnv.USER_CONTROL.get(typedEnv.USER_CONTROL.idFromName(OWNER));
  const registered = await uc.fetch("https://user-control/sessions", {
    body: JSON.stringify({ createdBy: OWNER, id: sessionId, ownerEmail: OWNER }),
    headers: { "content-type": "application/json", "x-owner-email": OWNER },
    method: "POST",
  });
  expect(registered.ok).toBe(true);
  const shared = typedEnv.SHARED_INDEX.get(typedEnv.SHARED_INDEX.idFromName("global"));
  const granted = await shared.fetch("https://shared-index/permissions", {
    body: JSON.stringify({ grantedBy: OWNER, granteeEmail: GUEST, ownerEmail: OWNER, permission: "readwrite", sessionId }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  expect(granted.status).toBe(201);
  if (bindOwner) {
    const res = await call(`/session/${sessionId}/messages`);
    expect(res.status).toBe(200);
    await runInDurableObject(typedEnv.CODING_AGENT.getByName(sessionId), async (agent) => {
      (agent as unknown as { writeMetadata(key: string, value: string): void }).writeMetadata("owner_email", OWNER);
    });
    expect(await storedOwner(sessionId)).toBe(OWNER);
  }
  return sessionId;
}

const GIT_ROUTES: Array<[string, unknown]> = [
  ["git/clone", { dir: "/clone", url: "https://owner-boundary.invalid/repo.git" }],
  ["git/commit", { dir: "/repo", message: "guest commit" }],
  ["git/pull", { dir: "/repo" }],
  ["git/push", { dir: "/repo" }],
];

describe("session owner boundary", () => {
  beforeAll(async () => {
    const res = await call("/api/config");
    expect(res.status).toBe(200);
  });

  for (const [route, body] of GIT_ROUTES) {
    it(`a readwrite guest's ${route} keeps the stored owner`, async () => {
      const sessionId = await aliceSessionSharedWithGuest(true);
      await post(`/session/${sessionId}/${route}`, body);
      expect(await storedOwner(sessionId)).toBe(OWNER);
    });

    it(`a readwrite guest's ${route} binds the real owner, not the guest, on a fresh session`, async () => {
      const sessionId = await aliceSessionSharedWithGuest(false);
      await post(`/session/${sessionId}/${route}`, body);
      expect(await storedOwner(sessionId)).toBe(OWNER);
    });
  }

  it("the session DO never replaces a stored owner with a later x-owner-email", async () => {
    const sessionId = await aliceSessionSharedWithGuest(true);
    const stub = typedEnv.CODING_AGENT.getByName(sessionId) as unknown as { fetch(r: Request): Promise<Response> };
    const res = await stub.fetch(new Request("https://coding-agent/messages", { headers: { "x-dodo-session-id": sessionId, "x-owner-email": "mallory@example.com" } }));
    expect(res.status).toBe(200);
    expect(await storedOwner(sessionId)).toBe(OWNER);
  });

  it("a client-set x-owner-email never reaches the session", async () => {
    const sessionId = await aliceSessionSharedWithGuest(true);
    await post(`/session/${sessionId}/git/init`, { dir: "/repo" }, { "x-owner-email": "mallory@example.com", "x-dodo-owner-email": "mallory@example.com" });
    await call(`/session/${sessionId}/messages`, { headers: { "x-owner-email": "mallory@example.com" } });
    expect(await storedOwner(sessionId)).toBe(OWNER);
  });

  it("a guest commits as itself, never as the owner or a client-chosen author", async () => {
    const sessionId = await aliceSessionSharedWithGuest(true);
    expect((await post(`/session/${sessionId}/git/init`, { dir: "/repo" })).status).toBe(200);
    await call(`/session/${sessionId}/file?path=/repo/README.md`, {
      body: JSON.stringify({ content: "# guest\n" }),
      headers: { "content-type": "application/json" },
      method: "PUT",
    });
    expect((await post(`/session/${sessionId}/git/add`, { dir: "/repo", filepath: "." })).status).toBe(200);
    const commit = await post(`/session/${sessionId}/git/commit`, { dir: "/repo", message: "guest commit" }, { "x-author-email": OWNER });
    expect(commit.status).toBe(200);
    const log = (await (await call(`/session/${sessionId}/git/log?dir=/repo&depth=1`)).json()) as { entries: Array<{ author?: { email?: string; name?: string } }> };
    expect(log.entries[0]?.author).toMatchObject({ email: GUEST, name: GUEST });
    expect(await storedOwner(sessionId)).toBe(OWNER);
  });

  it("the owner's commit keeps the configured git identity", async () => {
    const created = await call("/session", { method: "POST" });
    const { id: sessionId } = (await created.json()) as { id: string };
    expect((await post(`/session/${sessionId}/git/init`, { dir: "/repo" })).status).toBe(200);
    await call(`/session/${sessionId}/file?path=/repo/README.md`, {
      body: JSON.stringify({ content: "# owner\n" }),
      headers: { "content-type": "application/json" },
      method: "PUT",
    });
    expect((await post(`/session/${sessionId}/git/add`, { dir: "/repo", filepath: "." })).status).toBe(200);
    expect((await post(`/session/${sessionId}/git/commit`, { dir: "/repo", message: "owner commit" }, { "x-author-email": "mallory@example.com" })).status).toBe(200);
    const log = (await (await call(`/session/${sessionId}/git/log?dir=/repo&depth=1`)).json()) as { entries: Array<{ author?: { email?: string } }> };
    expect(log.entries[0]?.author?.email).not.toBe("mallory@example.com");
    expect(log.entries[0]?.author?.email).not.toBe(GUEST);
  });

  // The service-mode MCP token acts as the platform admin, who does not own
  // alice's session.
  async function mcpToolCall(name: string, args: Record<string, unknown>): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json, text/event-stream", Authorization: "Bearer test-mcp-token", "content-type": "application/json" };
    const init = await call("/mcp", { body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "initialize", params: { capabilities: {}, clientInfo: { name: "test", version: "1.0" }, protocolVersion: "2025-03-26" } }), headers, method: "POST" });
    const mcpSession = init.headers.get("mcp-session-id");
    if (mcpSession) headers["mcp-session-id"] = mcpSession;
    await call("/mcp", { body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), headers, method: "POST" });
    return call("/mcp", { body: JSON.stringify({ id: 2, jsonrpc: "2.0", method: "tools/call", params: { arguments: args, name } }), headers, method: "POST" });
  }

  it("an MCP call by a non-owner keeps the stored owner", async () => {
    const sessionId = await aliceSessionSharedWithGuest(true);
    // The tool runs while the streamed response is read.
    expect(await (await mcpToolCall("get_messages", { sessionId })).text()).toContain("messages");
    expect(await storedOwner(sessionId)).toBe(OWNER);
  });

  it("an MCP call by a non-owner does not bind itself as owner of a fresh session", async () => {
    const sessionId = await aliceSessionSharedWithGuest(false);
    // The tool runs while the streamed response is read.
    expect(await (await mcpToolCall("get_messages", { sessionId })).text()).toContain("messages");
    expect(await storedOwner(sessionId)).not.toBe(typedEnv.ADMIN_EMAIL);
  });
});
