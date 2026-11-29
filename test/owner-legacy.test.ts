import { beforeAll, describe, expect, it, vi } from "vitest";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import { ADMIN, ALICE, BOB, GUEST, MALLORY, aliceSession, as, base, ownerIndex, setupAccess, storedOwner, userMcpToken } from "./helpers/access-worker";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

beforeAll(setupAccess);

/** A session row alice's index holds whose agent has no owner (registered before owners were bound at creation). */
async function legacyRow(): Promise<string> {
  const id = crypto.randomUUID();
  await runInDurableObject(base.USER_CONTROL.get(base.USER_CONTROL.idFromName(ALICE)), async (_o, state) => {
    state.storage.sql.exec("INSERT INTO sessions (id, title, status, owner_email, created_by, created_at, updated_at, kind) VALUES (?, NULL, 'idle', ?, ?, 0, 0, 'user')", id, ALICE, ALICE);
  });
  return id;
}

/** Run `code` through the MCP codemode `execute` tool with `token`; returns the tool result text. */
async function codemode(token: string, code: string): Promise<string> {
  const headers: Record<string, string> = { Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`, "content-type": "application/json" };
  const post = async (body: unknown) => {
    const ctx = createExecutionContext();
    const r = await worker.fetch(new Request("https://dodo.example/mcp/codemode", { method: "POST", headers, body: JSON.stringify(body) }), base, ctx);
    const text = await r.text();
    await waitOnExecutionContext(ctx);
    return { r, text };
  };
  const init = await post({ id: 1, jsonrpc: "2.0", method: "initialize", params: { capabilities: {}, clientInfo: { name: "legacy", version: "1" }, protocolVersion: "2025-03-26" } });
  const sid = init.r.headers.get("mcp-session-id");
  if (sid) headers["mcp-session-id"] = sid;
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  return (await post({ id: 2, jsonrpc: "2.0", method: "tools/call", params: { name: "execute", arguments: { code } } })).text;
}

const registerAs = (token: string, id: string, email: string) =>
  codemode(token, `async () => dodo.request({ method: "POST", path: "/sessions", body: ${JSON.stringify({ id, ownerEmail: email, createdBy: email })} })`);

/** A share link minted before the fork, through SharedIndex as the Worker did then. */
async function shareCookie(id: string): Promise<string> {
  const si = base.SHARED_INDEX.get(base.SHARED_INDEX.idFromName("global"));
  const mk = await si.fetch("https://shared-index/shares", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: id, ownerEmail: ALICE, permission: "readwrite", createdBy: ALICE }),
  });
  const { token } = (await mk.json()) as { token: string };
  const red = await as(null, "GET", `/shared/${token}`);
  return (red.headers.get("set-cookie") ?? "").split(";")[0];
}

/** A grant written before the fork (a grant on an unbound row is refused now: 409 "Session has no owner"). */
async function legacyGrant(id: string, grantee: string): Promise<void> {
  await runInDurableObject(base.SHARED_INDEX.get(base.SHARED_INDEX.idFromName("global")), async (_o, state) => {
    state.storage.sql.exec("INSERT INTO session_permissions (session_id, owner_email, grantee_email, permission, granted_by, created_at) VALUES (?, ?, ?, 'readwrite', ?, 0)", id, ALICE, grantee, ALICE);
  });
}

describe("a legacy session row with no bound owner", () => {
  it("the owner whose index lists it binds it with a first ordinary request, once", async () => {
    const id = await legacyRow();
    expect(await storedOwner(id)).toBeNull();
    expect((await as(ALICE, "POST", `/session/${id}/message`, { content: "hi" })).status).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
    expect((await as(ALICE, "POST", `/session/${id}/prompt`, { content: "again" })).status).toBe(202);
    expect(await storedOwner(id)).toBe(ALICE);
  });

  it("a grantee, a platform admin and a share-link holder cannot bind it to themselves; the owner then can", async () => {
    const id = await legacyRow();
    await legacyGrant(id, BOB);
    const cookie = await shareCookie(id);
    expect(cookie).toMatch(/^dodo_share=/);
    const attempts: Array<[string, string, Record<string, string>]> = [[BOB, "rw grantee", {}], [ADMIN, "platform admin", {}], [GUEST, "share-link holder", { cookie }]];
    for (const [who, label, headers] of attempts) {
      expect((await as(who, "GET", `/session/${id}/messages`, undefined, headers)).status, `${label} GET messages`).toBe(200);
      expect((await as(who, "POST", `/session/${id}/message`, { content: "hi" }, headers)).status, `${label} message`).toBe(409);
      expect((await as(who, "POST", `/session/${id}/prompt`, { content: "hi" }, headers)).status, `${label} prompt`).toBe(409);
      expect(await storedOwner(id), label).toBeNull();
    }
    expect((await as(ALICE, "GET", `/session/${id}/messages`)).status).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
    for (const [who, label, headers] of attempts) {
      expect((await as(who, "POST", `/session/${id}/message`, { content: "hi" }, headers)).status, `${label} message after bind`).toBe(200);
    }
    expect(await storedOwner(id)).toBe(ALICE);
  });

  it("another user cannot register it in their own index over MCP codemode and so bind it", async () => {
    const id = await legacyRow();
    for (const [who, token] of [[MALLORY, await userMcpToken(MALLORY)], [ADMIN, "test-mcp-token"]] as const) {
      const out = await registerAs(token, id, who);
      console.log(`LEGACY_REGISTER ${who} owner=${await storedOwner(id)} listed=${(await ownerIndex(who)).some((s) => s.id === id)} result=${out.slice(0, 160).replace(/\n/g, " ")}`);
      expect(await storedOwner(id), who).toBeNull();
      expect((await ownerIndex(who)).map((s) => s.id), who).not.toContain(id);
      expect(out, who).toContain('"isError":true');
    }
    expect((await as(MALLORY, "GET", `/session/${id}/messages`)).status).not.toBe(200);
    expect((await as(ALICE, "POST", `/session/${id}/message`, { content: "hi" })).status).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
  });
});

describe("a session is listed under its owner only", () => {
  it("another user cannot add someone's session to their own index over MCP codemode and so gain owner access", async () => {
    const id = await aliceSession();
    const out = await registerAs(await userMcpToken(MALLORY), id, MALLORY);
    const read = await as(MALLORY, "GET", `/session/${id}/messages`);
    const send = await as(MALLORY, "POST", `/session/${id}/message`, { content: "hi" });
    console.log(`BOUND_REGISTER listed=${(await ownerIndex(MALLORY)).some((s) => s.id === id)} read=${read.status} message=${send.status} owner=${await storedOwner(id)} result=${out.slice(0, 160).replace(/\n/g, " ")}`);
    expect(read.status).not.toBe(200);
    expect(send.status).not.toBe(200);
    expect((await ownerIndex(MALLORY)).map((s) => s.id)).not.toContain(id);
    expect(await storedOwner(id)).toBe(ALICE);
    expect(out).toContain('"isError":true');
  });

  it("a UserControl refuses to list a session whose agent another user owns (409), whoever asks it", async () => {
    const id = await aliceSession();
    const uc = base.USER_CONTROL.get(base.USER_CONTROL.idFromName(MALLORY));
    const r = await uc.fetch("https://user-control/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-owner-email": MALLORY },
      body: JSON.stringify({ id, ownerEmail: MALLORY, createdBy: MALLORY }),
    });
    expect(r.status).toBe(409);
    expect((await ownerIndex(MALLORY)).map((s) => s.id)).not.toContain(id);
    expect((await as(MALLORY, "GET", `/session/${id}/messages`)).status).not.toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
  });
});
