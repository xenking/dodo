/// <reference types="vite/client" />
import { beforeAll, describe, expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { ADMIN, ALICE, GUEST, MALLORY, aliceSession, as, base, setupAccess, storedOwner } from "./helpers/access-worker";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

beforeAll(setupAccess);

describe("the stored owner has one writer", () => {
  const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const OWNER_WRITE = /(?:writeMetadata|\.write)\(\s*["'`]owner_email["'`]|INSERT INTO metadata[^;]*owner_email/g;

  it("exactly one source line writes the session owner, inside CodingAgent.bindOwner", () => {
    const writes: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      text.split("\n").forEach((line, i) => { if (line.match(OWNER_WRITE)) writes.push(`${file}:${i + 1}`); });
    }
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(writes).toHaveLength(1);
    const [file, line] = writes[0].split(":");
    const lines = sources[file].split("\n").slice(0, Number(line));
    const enclosing = lines.reverse().find((l) => /^\s{2}(?:async |private |public )*\w+\(/.test(l));
    expect(file).toBe("../src/coding-agent.ts");
    expect(enclosing).toMatch(/^\s{2}async bindOwner\(/);
  });

  it("bindOwner has one caller, UserControl session registration; no DO reads an owner header", () => {
    const calls: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      text.split("\n").forEach((line, i) => { if (/\.bindOwner\(/.test(line)) calls.push(`${file}:${i + 1}`); });
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^\.\.\/src\/user-control\.ts:/);
    expect(sources["../src/coding-agent.ts"]).not.toMatch(/headers\.get\(\s*["'](?:x-owner-email|x-dodo-owner-email)["']/);
  });
});

describe("the owner is set at creation, from the creator", () => {
  it("registration binds the creator before any request", async () => {
    const id = await aliceSession();
    expect(await storedOwner(id)).toBe(ALICE);
  });

  it("a platform admin's grant on a never-requested session: the grant records alice and the grantee's first call keeps alice", async () => {
    const id = await aliceSession();
    const g = await as(ADMIN, "POST", `/session/${id}/permissions`, { granteeEmail: MALLORY, permission: "readwrite" });
    expect(g.status).toBe(201);
    const perms = (await (await as(ADMIN, "GET", `/session/${id}/permissions`)).json()) as { permissions: Array<{ granteeEmail: string; ownerEmail: string }> };
    expect(perms.permissions.find((p) => p.granteeEmail === MALLORY)?.ownerEmail).toBe(ALICE);
    expect((await as(MALLORY, "GET", `/session/${id}/messages`)).status).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
  });

  it("a platform admin's share on a never-requested session: the share records alice and a cookie guest keeps alice", async () => {
    const id = await aliceSession();
    const mk = await as(ADMIN, "POST", `/session/${id}/share`, { permission: "readwrite" });
    expect(mk.status).toBe(201);
    const { token } = (await mk.json()) as { token: string };
    const shares = (await (await as(ALICE, "GET", `/session/${id}/shares`)).json()) as { shares: Array<{ ownerEmail: string }> };
    expect(shares.shares.map((s) => s.ownerEmail)).toEqual([ALICE]);
    const red = await as(null, "GET", `/shared/${token}`);
    const cookie = (red.headers.get("set-cookie") ?? "").split(";")[0];
    expect((await as(GUEST, "POST", `/session/${id}/git/init`, { dir: "/repo" }, { cookie })).status).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
  });

  it("a platform admin sends message (200) and prompt (202) on a never-requested session; the owner stays alice", async () => {
    const id = await aliceSession();
    expect((await as(ADMIN, "POST", `/session/${id}/message`, { content: "hi" })).status).toBe(200);
    const id2 = await aliceSession();
    expect((await as(ADMIN, "POST", `/session/${id2}/prompt`, { content: "hi" })).status).toBe(202);
    expect(await storedOwner(id)).toBe(ALICE);
    expect(await storedOwner(id2)).toBe(ALICE);
  });

  it("a session row without a bound agent (written before this change) answers 409, not 502 or 400, to anyone but the user whose index lists it", async () => {
    const id = crypto.randomUUID();
    await runInDurableObject(base.USER_CONTROL.get(base.USER_CONTROL.idFromName(ALICE)), async (_o, state) => {
      state.storage.sql.exec("INSERT INTO sessions (id, title, status, owner_email, created_by, created_at, updated_at, kind) VALUES (?, NULL, 'idle', ?, ?, 0, 0, 'user')", id, ALICE, ALICE);
    });
    for (const who of [ADMIN]) {
      const m = await as(who, "POST", `/session/${id}/message`, { content: "hi" });
      expect(m.status, `${who} message`).toBe(409);
      const p = await as(who, "POST", `/session/${id}/prompt`, { content: "hi" });
      expect(p.status, `${who} prompt`).toBe(409);
      for (const [path, body] of [["/generate", { prompt: "x" }], ["/edit-image", { prompt: "x", images: [] }], ["/cron", { type: "delayed", delayInSeconds: 3600, description: "d", prompt: "p" }]] as const) {
        expect((await as(who, "POST", `/session/${id}${path}`, body)).status, `${who} ${path}`).toBe(409);
      }
    }
    expect(await storedOwner(id)).toBeNull();
  });
});
