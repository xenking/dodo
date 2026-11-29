// Real-Worker test harness: signed RS256 Access JWTs (the JWKS fetch is the
// only stub), dev mode off for the Worker env, and a recorder of every request
// the Worker sends to a Durable Object.
import { expect, vi } from "vitest";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { Env } from "../../src/types";
import worker from "../../src/index";

export const base = env as Env;
export const TEAM = base.CF_ACCESS_TEAM_DOMAIN as string;
export const AUD = base.CF_ACCESS_AUD as string;
export const ADMIN = (base.ADMIN_EMAIL as string).toLowerCase();
export const ALICE = "alice@owner3.example";
export const BOB = "bob@owner3.example";
export const MALLORY = "mallory@owner3.example";
export const GUEST = "guest@owner3.example";
export const IDENTITY_HEADERS = ["x-owner-email", "x-dodo-owner-email", "x-author-email"] as const;

type Seen = { binding: string; url: string; headers: Record<string, string> };
export const seen: Seen[] = [];

function recordingNamespace(name: string, ns: DurableObjectNamespace): DurableObjectNamespace {
  const wrapStub = (stub: DurableObjectStub) =>
    new Proxy(stub, {
      get(target, key) {
        if (key === "fetch") {
          return (input: RequestInfo | URL, init?: RequestInit) => {
            const req = new Request(input as RequestInfo, init);
            const headers: Record<string, string> = {};
            req.headers.forEach((v, k) => { headers[k] = v; });
            seen.push({ binding: name, url: req.url, headers });
            return target.fetch(req);
          };
        }
        const v = Reflect.get(target, key);
        return typeof v === "function" ? (...args: unknown[]) => (target as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[key](...args) : v;
      },
    });
  return new Proxy(ns, {
    get(target, key) {
      const v = Reflect.get(target, key);
      if (key === "get") return (id: DurableObjectId, opts?: unknown) => wrapStub(target.get(id, opts as never));
      if (key === "getByName") return (n: string, opts?: unknown) => wrapStub(target.getByName(n, opts as never));
      return typeof v === "function" ? (...args: unknown[]) => (target as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[key](...args) : v;
    },
  });
}

const RECORDED = ["CODING_AGENT", "USER_CONTROL", "SHARED_INDEX"] as const;
const workerEnv = new Proxy(base as object, {
  get: (t, k, r) => {
    if (k === "ALLOW_UNAUTHENTICATED_DEV") return "false";
    if ((RECORDED as readonly PropertyKey[]).includes(k)) return recordingNamespace(String(k), Reflect.get(t, k, r) as DurableObjectNamespace);
    return Reflect.get(t, k, r);
  },
}) as unknown as Env;

let privateKey: CryptoKey;
const tokens = new Map<string, string>();
export async function tokenFor(email: string): Promise<string> {
  const cached = tokens.get(email);
  if (cached) return cached;
  const t = await new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "o3" }).setIssuer(TEAM).setAudience(AUD).setIssuedAt().setExpirationTime("2h").sign(privateKey);
  tokens.set(email, t);
  return t;
}

export async function as(who: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const h: Record<string, string> = { ...headers };
  if (who) h["Cf-Access-Jwt-Assertion"] = await tokenFor(who);
  if (body !== undefined) h["content-type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://dodo.example${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export const agentStub = (id: string) => base.CODING_AGENT.getByName(id);
export const storedOwner = (id: string) =>
  runInDurableObject(agentStub(id), async (a) => (a as unknown as { readMetadata(k: string): string | null }).readMetadata("owner_email"));
export const ownerIndex = async (who: string): Promise<Array<{ id: string; status?: string }>> =>
  (((await (await as(who, "GET", "/session")).json()) as { sessions: Array<{ id: string; status?: string }> }).sessions) ?? [];
export const prompts = async (id: string) =>
  ((await (await as(ALICE, "GET", `/session/${id}/prompts`)).json()) as { prompts: Array<{ status: string }> }).prompts;

/** A session alice created (registered in her UserControl), never requested since. */
export async function aliceSession(): Promise<string> {
  const id = crypto.randomUUID();
  const uc = base.USER_CONTROL.get(base.USER_CONTROL.idFromName(ALICE));
  const reg = await uc.fetch("https://user-control/sessions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-owner-email": ALICE },
    body: JSON.stringify({ id, ownerEmail: ALICE, createdBy: ALICE }),
  });
  expect(reg.status).toBe(201);
  return id;
}

export async function mcp(name: string, args: Record<string, unknown>, token = "test-mcp-token"): Promise<string> {
  const headers: Record<string, string> = { Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`, "content-type": "application/json" };
  const post = async (b: unknown) => {
    const ctx = createExecutionContext();
    const r = await worker.fetch(new Request("https://dodo.example/mcp", { method: "POST", headers, body: JSON.stringify(b) }), workerEnv, ctx);
    const t = await r.text();
    await waitOnExecutionContext(ctx);
    return { r, t };
  };
  const init = await post({ id: 1, jsonrpc: "2.0", method: "initialize", params: { capabilities: {}, clientInfo: { name: "o3", version: "1" }, protocolVersion: "2025-03-26" } });
  const sid = init.r.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  return (await post({ id: 2, jsonrpc: "2.0", method: "tools/call", params: { arguments: args, name } })).t;
}

export async function setupAccess(): Promise<void> {
  const kp = await generateKeyPair("RS256", { extractable: true });
  privateKey = kp.privateKey as CryptoKey;
  const jwk = await exportJWK(kp.publicKey);
  const jwks = { keys: [{ ...jwk, alg: "RS256", use: "sig", kid: "o3" }] };
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url.startsWith(`${TEAM}/cdn-cgi/access/certs`)) return Response.json(jwks);
    return realFetch(input as never, init);
  });
  for (const email of [ALICE, BOB, MALLORY, GUEST]) {
    const r = await as(ADMIN, "POST", "/api/admin/users", { email, role: "user" });
    expect([200, 201]).toContain(r.status);
  }
}

/** A per-user MCP token for `who`, created through the real Worker route. */
export async function userMcpToken(who: string): Promise<string> {
  const r = await as(who, "POST", "/api/user/mcp-tokens", { label: "test" });
  expect(r.status).toBe(200);
  return ((await r.json()) as { token: string }).token;
}
