// g9 independent review of xenking/dodo openbot/runtime-safety (ba08d8c).
// Runs through the real Worker (src/index.ts) on local workerd (vitest-pool-workers).
// Identity: real signed RS256 Access JWTs. The JWKS fetch of jose is served by a
// spy on globalThis.fetch (the only stub of the auth path). Dev mode is turned
// off for the Worker env only. The model path is the repository's own agentic mock.
// "unbound" below means registered but never requested: since owners are bound
// at registration, the agent already stores alice.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { releaseMockSlowPrompt } from "./helpers/agentic-mock";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { Env } from "../src/types";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

import worker from "../src/index";

const base = env as Env;
const TEAM = base.CF_ACCESS_TEAM_DOMAIN as string;
const AUD = base.CF_ACCESS_AUD as string;
const ADMIN = (base.ADMIN_EMAIL as string).toLowerCase();
const ALICE = "alice@g9.example";
const BOB = "bob@g9.example";
const CAROL = "carol@g9.example";
const MALLORY = "mallory@g9.example";
const GUEST2 = "outsider@g9.example";

const workerEnv = new Proxy(base as object, {
  get: (t, k, r) => (k === "ALLOW_UNAUTHENTICATED_DEV" ? "false" : Reflect.get(t, k, r)),
}) as unknown as Env;

let privateKey: CryptoKey;
let jwks: { keys: unknown[] };
const tokens = new Map<string, string>();

async function tokenFor(email: string): Promise<string> {
  const cached = tokens.get(email);
  if (cached) return cached;
  const t = await new SignJWT({ email })
    .setProtectedHeader({ alg: "RS256", kid: "g9" })
    .setIssuer(TEAM)
    .setAudience(AUD)
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(privateKey);
  tokens.set(email, t);
  return t;
}

async function as(who: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const h: Record<string, string> = { ...headers };
  if (who) h["Cf-Access-Jwt-Assertion"] = await tokenFor(who);
  if (body !== undefined) h["content-type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://dodo.example${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const agentStub = (id: string) => base.CODING_AGENT.getByName(id);
const storedOwner = (id: string) =>
  runInDurableObject(agentStub(id), async (a) => (a as unknown as { readMetadata(k: string): string | null }).readMetadata("owner_email"));
const ownerIndex = async (who: string): Promise<Array<{ id: string; status?: string }>> =>
  (((await (await as(who, "GET", "/session")).json()) as { sessions: Array<{ id: string; status?: string }> }).sessions) ?? [];

async function newSession(opts: { bind: boolean; grants?: boolean } = { bind: true }): Promise<string> {
  const id = crypto.randomUUID();
  const uc = base.USER_CONTROL.get(base.USER_CONTROL.idFromName(ALICE));
  const reg = await uc.fetch("https://user-control/sessions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-owner-email": ALICE },
    body: JSON.stringify({ id, ownerEmail: ALICE, createdBy: ALICE }),
  });
  expect(reg.ok).toBe(true);
  const si = base.SHARED_INDEX.get(base.SHARED_INDEX.idFromName("global"));
  for (const [who, permission] of [[BOB, "readwrite"], [CAROL, "readonly"]] as const) {
    const r = await si.fetch("https://shared-index/permissions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: id, ownerEmail: ALICE, granteeEmail: who, permission, grantedBy: ALICE }),
    });
    expect(r.status).toBe(201);
  }
  if (opts.bind) {
    const r = await as(ALICE, "GET", `/session/${id}`);
    expect(r.status).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
  }
  return id;
}

beforeAll(async () => {
  const kp = await generateKeyPair("RS256", { extractable: true });
  privateKey = kp.privateKey as CryptoKey;
  const jwk = await exportJWK(kp.publicKey);
  jwks = { keys: [{ ...jwk, alg: "RS256", use: "sig", kid: "g9" }] };
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url.startsWith(`${TEAM}/cdn-cgi/access/certs`)) return Response.json(jwks);
    return realFetch(input as never, init);
  });
  for (const email of [ALICE, BOB, CAROL, MALLORY]) {
    const r = await as(ADMIN, "POST", "/api/admin/users", { email, role: "user" });
    expect([200, 201]).toContain(r.status);
  }
  const who = await as(ALICE, "GET", "/api/identity");
  expect(await who.json()).toMatchObject({ email: ALICE, isAdmin: false });
});

type Level = "readonly" | "write" | "admin" | "platform";
type R = { name: string; method: string; path: string; body?: unknown; level: Level; noDO?: boolean; envLimited?: boolean; adminKnown?: boolean };
const ROUTES: R[] = [
  { name: "get-session", method: "GET", path: "", level: "readonly" },
  { noDO: true, name: "patch-session", method: "PATCH", path: "", body: { title: "t" }, level: "write" },
  { name: "mcp-status", method: "GET", path: "/mcp-status", level: "readonly" },
  { name: "debug-compaction", method: "GET", path: "/debug/compaction", level: "readonly" },
  { name: "debug-evict", method: "POST", path: "/debug/evict", level: "platform" },
  { name: "debug-compact", method: "POST", path: "/debug/compact", level: "platform" },
  { name: "facets", method: "GET", path: "/facets", level: "readonly" },
  { name: "messages", method: "GET", path: "/messages", level: "readonly" },
  { name: "prompts", method: "GET", path: "/prompts", level: "readonly" },
  { name: "todos", method: "GET", path: "/todos", level: "readonly" },
  { name: "prompt-queue", method: "GET", path: "/prompt-queue", level: "readonly" },
  { name: "cron-list", method: "GET", path: "/cron", level: "readonly" },
  { adminKnown: true, name: "cron-create", method: "POST", path: "/cron", body: { type: "delayed", delayInSeconds: 86400, description: "g9", prompt: "g9" }, level: "write" },
  { name: "cron-delete", method: "DELETE", path: "/cron/none", level: "write" },
  { name: "watchdog-get", method: "GET", path: "/watchdog", level: "readonly" },
  { name: "files", method: "GET", path: "/files", level: "readonly" },
  { envLimited: true, name: "artifacts", method: "GET", path: "/artifacts", level: "readonly" },
  { name: "file-put", method: "PUT", path: "/file?path=/g9.txt", body: { content: "g9" }, level: "write" },
  { name: "file-get", method: "GET", path: "/file?path=/g9.txt", level: "readonly" },
  { name: "file-delete", method: "DELETE", path: "/file?path=/g9.txt", level: "write" },
  { name: "search", method: "POST", path: "/search", body: { pattern: "*" }, level: "readonly" },
  { name: "execute", method: "POST", path: "/execute", body: { code: "1+1" }, level: "write" },
  { name: "git-init", method: "POST", path: "/git/init", body: { dir: "/repo" }, level: "write" },
  { name: "git-clone", method: "POST", path: "/git/clone", body: { dir: "/c", url: "https://g9.invalid/x.git" }, level: "write" },
  { name: "git-add", method: "POST", path: "/git/add", body: { dir: "/repo", filepath: "." }, level: "write" },
  { name: "git-commit", method: "POST", path: "/git/commit", body: { dir: "/repo", message: "g9" }, level: "write" },
  { name: "git-branch", method: "POST", path: "/git/branch", body: { dir: "/repo", name: "g9" }, level: "write" },
  { name: "git-checkout", method: "POST", path: "/git/checkout", body: { dir: "/repo", ref: "master" }, level: "write" },
  { name: "git-pull", method: "POST", path: "/git/pull", body: { dir: "/repo" }, level: "write" },
  { name: "git-push", method: "POST", path: "/git/push", body: { dir: "/repo" }, level: "write" },
  { name: "git-remote", method: "POST", path: "/git/remote", body: { dir: "/repo", name: "o", url: "https://g9.invalid/x.git" }, level: "write" },
  { name: "git-status", method: "GET", path: "/git/status?dir=/repo", level: "readonly" },
  { name: "git-log", method: "GET", path: "/git/log?dir=/repo", level: "readonly" },
  { name: "git-diff", method: "GET", path: "/git/diff?dir=/repo", level: "readonly" },
  { adminKnown: true, name: "message", method: "POST", path: "/message", body: { content: "hi" }, level: "write" },
  { name: "prompt", method: "POST", path: "/prompt", body: { content: "hi" }, level: "write" },
  { envLimited: true, name: "generate", method: "POST", path: "/generate", body: { prompt: "x" }, level: "write" },
  { envLimited: true, name: "edit-image", method: "POST", path: "/edit-image", body: { prompt: "x" }, level: "write" },
  { name: "abort", method: "POST", path: "/abort", body: {}, level: "write" },
  { name: "model-override", method: "PUT", path: "/model-override", body: { model: "" }, level: "write" },
  { name: "browser-get", method: "GET", path: "/browser", level: "readonly" },
  { envLimited: true, name: "browser-put", method: "PUT", path: "/browser", body: { enabled: false }, level: "admin" },
  { name: "engine-put", method: "PUT", path: "/engine", body: { engine: "pi" }, level: "write" },
  { name: "watchdog-delete", method: "DELETE", path: "/watchdog", level: "write" },
  { name: "goal-get", method: "GET", path: "/goal", level: "readonly" },
  { name: "goal-put", method: "PUT", path: "/goal", body: { text: "g", maxTurns: 1 }, level: "write" },
  { name: "goal-delete", method: "DELETE", path: "/goal", level: "write" },
  { noDO: true, name: "fork", method: "POST", path: "/fork", body: {}, level: "write" },
  { noDO: true, name: "share-create", method: "POST", path: "/share", body: { permission: "readonly" }, level: "admin" },
  { noDO: true, name: "shares-list", method: "GET", path: "/shares", level: "admin" },
  { noDO: true, name: "permissions-list", method: "GET", path: "/permissions", level: "admin" },
  { noDO: true, name: "permissions-post", method: "POST", path: "/permissions", body: { granteeEmail: MALLORY, permission: "readonly" }, level: "admin" },
  { noDO: true, name: "mcp-configs-get", method: "GET", path: "/mcp-configs", level: "readonly" },
  { noDO: true, name: "skill-overrides-get", method: "GET", path: "/skill-overrides", level: "readonly" },
];
const LEVEL_RANK = { readonly: 0, write: 1, admin: 2, platform: 3 } as const;
const PERM_OF = { [ALICE]: 2, [BOB]: 1, [CAROL]: 0, [MALLORY]: -1, [ADMIN]: 2 } as Record<string, number>;
const matrix: Array<Record<string, unknown>> = [];

describe("route x identity matrix (stored owner never changes)", () => {
  for (const bind of [true, false]) {
    it(`every session route, as owner, rw guest, ro guest, stranger and platform admin; DO ${bind ? "already bound" : "unbound before the call"}`, async () => {
      const problems: string[] = [];
      for (const route of ROUTES) {
        for (const who of [BOB, CAROL, MALLORY, ADMIN, ALICE]) {
          const id = await newSession({ bind });
          const before = await storedOwner(id);
          const res = await as(who, route.method, `/session/${id}${route.path}`, route.body, {
            "x-owner-email": MALLORY, "x-dodo-owner-email": MALLORY, "x-author-email": ALICE,
          });
          if (route.name === "events") await res.body?.cancel().catch(() => {});
          else await Promise.race([res.text().catch(() => ""), new Promise((r) => setTimeout(r, 15000))]);
          const after = await storedOwner(id);
          const allowed = route.level === "platform" ? who === ADMIN : PERM_OF[who] >= LEVEL_RANK[route.level];
          matrix.push({ bind, route: route.name, who, status: res.status, allowed, before, after });
          if (after !== null && after !== ALICE) problems.push(`${route.name} ${who}: owner became ${after}`);
          if (after === null && bind) problems.push(`${route.name} ${who}: owner lost`);
          if (who !== ADMIN && who !== ALICE && after === null && !bind && (who === BOB || who === CAROL) && allowed === false && res.status !== 403) { /* denied before DO */ }
          if (!allowed && res.status !== 403) problems.push(`${route.name} ${who}: expected 403, got ${res.status}`);
          const skipStatus = route.envLimited || (route.adminKnown && who === ADMIN) || (route.name === "model-override" && who !== ALICE);
          if (allowed && !skipStatus && (res.status === 403 || res.status >= 500)) problems.push(`${route.name} ${who}: allowed but got ${res.status}`);
          if (allowed && who !== ADMIN && after !== ALICE && !route.noDO && !route.envLimited && !bind) problems.push(`${route.name} ${who}: unbound DO still unbound after an allowed call (after=${after})`);
        }
      }
      console.log("MATRIX_JSON " + JSON.stringify(matrix));
      expect(problems).toEqual([]);
    }, 600000);
  }
});

describe("guest cannot delete or take over", () => {
  it("rw guest, ro guest, stranger get 403 on DELETE and the session survives; the owner then deletes it", async () => {
    const id = await newSession({ bind: true });
    for (const who of [BOB, CAROL, MALLORY]) {
      const r = await as(who, "DELETE", `/session/${id}`);
      expect(r.status).toBe(403);
    }
    expect((await ownerIndex(ALICE)).some((s) => s.id === id && s.status !== "deleted")).toBe(true);
    expect(await storedOwner(id)).toBe(ALICE);
    const mine = await as(ALICE, "DELETE", `/session/${id}`);
    expect(mine.status).toBe(200);
    expect((await ownerIndex(ALICE)).some((s) => s.id === id && s.status !== "deleted")).toBe(false);
  });

  it("platform admin deletes alice's session: it leaves alice's index and never enters the admin's; admin never becomes owner", async () => {
    const id = await newSession({ bind: true });
    const r = await as(ADMIN, "DELETE", `/session/${id}`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as Record<string, unknown>;
    console.log("ADMIN_DELETE_BODY " + JSON.stringify(body));
    expect((await ownerIndex(ALICE)).some((s) => s.id === id && s.status !== "deleted")).toBe(false);
    expect((await ownerIndex(ADMIN)).some((s) => s.id === id)).toBe(false);
  });

  it("platform admin with a client x-owner-email on a never-requested session cannot bind anyone (alice is owner from creation)", async () => {
    for (const hdr of ["x-owner-email", "x-dodo-owner-email"]) {
      const id = await newSession({ bind: false });
      const r = await as(ADMIN, "GET", `/session/${id}/messages`, undefined, { [hdr]: MALLORY });
      expect(r.status).toBe(200);
      expect(await storedOwner(id)).toBe(ALICE);
      const w = await as(ADMIN, "POST", `/session/${id}/git/init`, { dir: "/repo" }, { [hdr]: MALLORY });
      expect(w.status).toBeLessThan(500);
      expect(await storedOwner(id)).toBe(ALICE);
      expect((await as(ALICE, "GET", `/session/${id}`)).status).toBe(200);
      expect(await storedOwner(id)).toBe(ALICE);
    }
  });

  it("stranger and ro guest with client identity headers cannot reach the session or bind", async () => {
    const id = await newSession({ bind: false });
    for (const who of [MALLORY, CAROL]) {
      const r = await as(who, "POST", `/session/${id}/prompt`, { content: "x" }, { "x-owner-email": who, "x-author-email": ALICE });
      expect(r.status).toBe(403);
    }
    expect(await storedOwner(id)).toBe(ALICE);
  });

  it("prompt by a rw guest: owner stays alice, and a spoofed x-author-email is not recorded as the author", async () => {
    const id = await newSession({ bind: true });
    const r = await as(BOB, "POST", `/session/${id}/prompt`, { content: "hello" }, { "x-author-email": MALLORY, "x-owner-email": BOB });
    expect(r.status).toBe(202);
    await vi.waitFor(async () => {
      const { prompts } = (await (await as(ALICE, "GET", `/session/${id}/prompts`)).json()) as { prompts: Array<{ status: string }> };
      expect(prompts[0]?.status).toBe("completed");
    }, { timeout: 20000, interval: 100 });
    const msgs = JSON.stringify(await (await as(ALICE, "GET", `/session/${id}/messages`)).json());
    console.log("PROMPT_MSG_AUTHORS " + (msgs.match(/[a-z]+@g9\.example/g) ?? []).join(","));
    expect(msgs).not.toContain(MALLORY);
    expect(await storedOwner(id)).toBe(ALICE);
  });
});

describe("git author", () => {
  async function commitAs(who: string, id: string, headers: Record<string, string> = {}) {
    expect((await as(who, "POST", `/session/${id}/git/init`, { dir: "/repo" })).status).toBe(200);
    expect((await as(who, "PUT", `/session/${id}/file?path=/repo/${who.split("@")[0]}.txt`, { content: who })).status).toBeLessThan(300);
    expect((await as(who, "POST", `/session/${id}/git/add`, { dir: "/repo", filepath: "." })).status).toBe(200);
    const c = await as(who, "POST", `/session/${id}/git/commit`, { dir: "/repo", message: `by ${who}` }, headers);
    return c;
  }
  const lastAuthor = async (id: string) => {
    const log = (await (await as(ALICE, "GET", `/session/${id}/git/log?dir=/repo&depth=1`)).json()) as { entries: Array<{ author?: { email?: string; name?: string } }> };
    return log.entries[0]?.author;
  };

  it("rw guest commit carries the guest, even with spoofed x-author-email/x-owner-email; ro guest and stranger cannot commit", async () => {
    for (const bind of [true, false]) {
      const id = await newSession({ bind });
      const c = await commitAs(BOB, id, { "x-author-email": ALICE, "x-owner-email": BOB, "x-dodo-owner-email": BOB });
      expect(c.status).toBe(200);
      expect(await lastAuthor(id)).toMatchObject({ email: BOB, name: BOB });
      expect(await storedOwner(id)).toBe(ALICE);
      expect((await as(CAROL, "POST", `/session/${id}/git/commit`, { dir: "/repo", message: "c" })).status).toBe(403);
      expect((await as(MALLORY, "POST", `/session/${id}/git/commit`, { dir: "/repo", message: "m" })).status).toBe(403);
    }
  });

  it("the owner's commit carries the owner's configured identity, not a spoofed header; the owner keeps all git routes", async () => {
    const id = await newSession({ bind: true });
    const cfg = (await (await as(ALICE, "GET", "/api/config")).json()) as { gitAuthorEmail?: string; gitAuthorName?: string };
    const c = await commitAs(ALICE, id, { "x-author-email": MALLORY });
    expect(c.status).toBe(200);
    const a = await lastAuthor(id);
    console.log("OWNER_COMMIT_AUTHOR " + JSON.stringify({ a, cfg }));
    expect(a?.email).not.toBe(MALLORY);
    expect(a?.email).not.toBe(BOB);
    if (cfg.gitAuthorEmail) expect(a?.email).toBe(cfg.gitAuthorEmail);
    for (const [m, p, b] of [["GET", "git/status?dir=/repo", undefined], ["GET", "git/log?dir=/repo", undefined], ["GET", "git/diff?dir=/repo", undefined], ["POST", "git/branch", { dir: "/repo", name: "feat" }], ["POST", "git/checkout", { dir: "/repo", ref: "feat" }]] as const) {
      const r = await as(ALICE, m, `/session/${id}/${p}`, b);
      expect(r.status, `${m} ${p}`).toBeLessThan(400);
    }
  });

  it("a guest's commit does not touch the owner's configured identity; the owner's later commit still uses it", async () => {
    const id = await newSession({ bind: true });
    await commitAs(BOB, id);
    expect(await lastAuthor(id)).toMatchObject({ email: BOB });
    await as(ALICE, "PUT", `/session/${id}/file?path=/repo/own.txt`, { content: "own" });
    await as(ALICE, "POST", `/session/${id}/git/add`, { dir: "/repo", filepath: "." });
    expect((await as(ALICE, "POST", `/session/${id}/git/commit`, { dir: "/repo", message: "own" })).status).toBe(200);
    const a = await lastAuthor(id);
    expect(a?.email).not.toBe(BOB);
  });
});

describe("cron", () => {
  it("rw guest and platform admin create a cron on alice's session: 201, stored owner stays alice; ro guest and stranger 403", async () => {
    const id = await newSession({ bind: true });
    const body = { type: "delayed", delayInSeconds: 86400, description: "g9", prompt: "g9" };
    const r = await as(BOB, "POST", `/session/${id}/cron`, body, { "x-owner-email": BOB });
    expect(r.status).toBe(201);
    expect(await storedOwner(id)).toBe(ALICE);
    expect((await as(CAROL, "POST", `/session/${id}/cron`, body)).status).toBe(403);
    expect((await as(MALLORY, "POST", `/session/${id}/cron`, body)).status).toBe(403);
    const adm = await as(ADMIN, "POST", `/session/${id}/cron`, body);
    console.log("ADMIN_CRON_STATUS " + adm.status + " " + (await adm.text()).slice(0, 100));
    expect(adm.status).toBe(201);
    expect(await storedOwner(id)).toBe(ALICE);
    const own = await as(ALICE, "POST", `/session/${id}/cron`, body);
    expect(own.status).toBe(201);
    const list = (await (await as(ALICE, "GET", `/session/${id}/cron`)).json()) as { jobs: Array<{ id: string }> };
    expect(list.jobs.length).toBeGreaterThanOrEqual(3);
    for (const j of list.jobs) expect((await as(ALICE, "DELETE", `/session/${id}/cron/${j.id}`)).status).toBeLessThan(300);
  });
});

describe("share and share-cookie guests", () => {
  it("only the owner can create a share; a readwrite share-cookie guest commits as itself and cannot delete; owner unchanged", async () => {
    const id = await newSession({ bind: true });
    expect((await as(BOB, "POST", `/session/${id}/share`, { permission: "readwrite" })).status).toBe(403);
    const mk = await as(ALICE, "POST", `/session/${id}/share`, { permission: "readwrite" });
    expect(mk.status).toBe(201);
    const share = (await mk.json()) as { token?: string; url?: string };
    const token = share.token ?? "";
    expect(token).not.toBe("");
    const red = await as(null, "GET", `/shared/${token}`);
    expect(red.status).toBe(302);
    const cookie = (red.headers.get("set-cookie") ?? "").split(";")[0];
    expect(cookie).toContain("dodo_share=");
    const h = { cookie };
    expect((await as(GUEST2, "GET", `/session/${id}/messages`, undefined, h)).status).toBe(200);
    expect((await as(GUEST2, "POST", `/session/${id}/git/init`, { dir: "/repo" }, h)).status).toBe(200);
    await as(GUEST2, "PUT", `/session/${id}/file?path=/repo/s.txt`, { content: "s" }, h);
    await as(GUEST2, "POST", `/session/${id}/git/add`, { dir: "/repo", filepath: "." }, h);
    const c = await as(GUEST2, "POST", `/session/${id}/git/commit`, { dir: "/repo", message: "cookie guest" }, { ...h, "x-author-email": ALICE, "x-owner-email": GUEST2 });
    expect(c.status).toBe(200);
    const log = (await (await as(ALICE, "GET", `/session/${id}/git/log?dir=/repo&depth=1`)).json()) as { entries: Array<{ author?: { email?: string } }> };
    expect(log.entries[0]?.author?.email).toBe(GUEST2);
    expect((await as(GUEST2, "DELETE", `/session/${id}`, undefined, h)).status).toBe(403);
    expect((await as(GUEST2, "POST", `/session/${id}/share`, { permission: "readwrite" }, h)).status).toBe(403);
    expect(await storedOwner(id)).toBe(ALICE);
  });

  it("a share-cookie guest on an UNBOUND session binds the real owner from the signed cookie", async () => {
    const id = await newSession({ bind: false });
    const mk = await as(ALICE, "POST", `/session/${id}/share`, { permission: "readonly" });
    expect(mk.status).toBe(201);
    const token = ((await mk.json()) as { token: string }).token;
    const red = await as(null, "GET", `/shared/${token}`);
    const cookie = (red.headers.get("set-cookie") ?? "").split(";")[0];
    const r = await as(GUEST2, "GET", `/session/${id}/messages`, undefined, { cookie, "x-owner-email": GUEST2 });
    expect(r.status).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
  });
});

describe("owner keeps every function", () => {
  it("round trip as the owner: files, git, cron, goal, model override, prompt, abort, permissions, fork", async () => {
    const created = await as(ALICE, "POST", "/session", {});
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const out: Record<string, number> = {};
    const step = async (label: string, m: string, p: string, b?: unknown) => { const r = await as(ALICE, m, `/session/${id}${p}`, b); out[label] = r.status; await r.text().catch(() => ""); return r.status; };
    expect(await step("get", "GET", "")).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
    expect(await step("file-put", "PUT", "/file?path=/f.txt", { content: "x" })).toBeLessThan(300);
    expect(await step("file-get", "GET", "/file?path=/f.txt")).toBe(200);
    expect(await step("files", "GET", "/files")).toBe(200);
    expect(await step("git-init", "POST", "/git/init", { dir: "/repo" })).toBe(200);
    expect(await step("cron", "POST", "/cron", { type: "delayed", delayInSeconds: 3600, description: "d", prompt: "p" })).toBe(201);
    expect(await step("goal", "PUT", "/goal", { text: "g", maxTurns: 1 })).toBeLessThan(300);
    expect(await step("model-override", "PUT", "/model-override", { model: "" })).toBeLessThan(300);
    expect(await step("abort-idle", "POST", "/abort", {})).toBe(409);
    expect(await step("perm", "POST", "/permissions", { granteeEmail: BOB, permission: "readwrite" })).toBeLessThan(300);
    expect(await step("perm-list", "GET", "/permissions")).toBe(200);
    const p = await as(ALICE, "POST", `/session/${id}/prompt`, { content: "owner prompt" });
    expect(p.status).toBe(202);
    await vi.waitFor(async () => {
      const { prompts } = (await (await as(ALICE, "GET", `/session/${id}/prompts`)).json()) as { prompts: Array<{ status: string }> };
      expect(prompts[0]?.status).toBe("completed");
    }, { timeout: 20000, interval: 100 });
    expect(await step("fork", "POST", "/fork", {})).toBeLessThan(300);
    expect(await step("share", "POST", "/share", { permission: "readonly" })).toBe(201);
    console.log("OWNER_ROUNDTRIP " + JSON.stringify(out));
    expect(await storedOwner(id)).toBe(ALICE);
    expect(await step("delete", "DELETE", "")).toBe(200);
    expect((await ownerIndex(ALICE)).some((s) => s.id === id && s.status !== "deleted")).toBe(false);
  });
});

describe("websocket identity", () => {
  async function connect(who: string, id: string, query: string) {
    const h: Record<string, string> = { Upgrade: "websocket", "Cf-Access-Jwt-Assertion": await tokenFor(who) };
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`https://dodo.example/session/${id}/ws${query}`, { headers: h }), workerEnv, ctx);
    return { res, ctx };
  }
  it("presence carries the authenticated caller and permission, not client query params", async () => {
    const id = await newSession({ bind: true });
    const { res } = await connect(CAROL, id, `?email=${encodeURIComponent(ALICE)}&permission=readwrite&displayName=${encodeURIComponent(ALICE)}`);
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const ready = await new Promise<{ presence?: Array<{ email: string; permission: string }> }>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no ready")), 8000);
      ws.addEventListener("message", (e) => { try { const m = JSON.parse(String(e.data)); if (m.type === "ready") { clearTimeout(t); resolve(m); } } catch { /* other frames */ } });
    });
    ws.close();
    console.log("WS_PRESENCE " + JSON.stringify(ready.presence));
    const mine = (ready.presence ?? []).filter((p) => p.email === ALICE);
    expect(mine).toEqual([]);
    expect((ready.presence ?? []).some((p) => p.email === CAROL && p.permission === "readonly")).toBe(true);
    expect(await storedOwner(id)).toBe(ALICE);
  });
});

describe("MCP (service token = platform admin)", () => {
  async function mcp(name: string, args: Record<string, unknown>): Promise<string> {
    const headers: Record<string, string> = { Accept: "application/json, text/event-stream", Authorization: "Bearer test-mcp-token", "content-type": "application/json" };
    const post = async (b: unknown) => { const ctx = createExecutionContext(); const r = await worker.fetch(new Request("https://dodo.example/mcp", { method: "POST", headers, body: JSON.stringify(b) }), workerEnv, ctx); const t = await r.text(); await waitOnExecutionContext(ctx); return { r, t }; };
    const init = await post({ id: 1, jsonrpc: "2.0", method: "initialize", params: { capabilities: {}, clientInfo: { name: "g9", version: "1" }, protocolVersion: "2025-03-26" } });
    const sid = init.r.headers.get("mcp-session-id");
    if (sid) headers["mcp-session-id"] = sid;
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    return (await post({ id: 2, jsonrpc: "2.0", method: "tools/call", params: { arguments: args, name } })).t;
  }
  it("admin MCP calls on alice's never-requested session never bind the admin", async () => {
    const id = await newSession({ bind: false });
    for (const [name, args] of [["get_messages", { sessionId: id }], ["get_mcp_status", { sessionId: id }], ["git_init", { sessionId: id, dir: "/repo" }], ["send_prompt", { sessionId: id, content: "x" }], ["abort_prompt", { sessionId: id }]] as const) {
      const t = await mcp(name, args as Record<string, unknown>);
      console.log("MCP " + name + " " + t.replace(/\s+/g, " ").slice(0, 160));
      expect(await storedOwner(id)).not.toBe(ADMIN);
    }
    expect(await storedOwner(id)).toBe(ALICE);
  });
  it("admin MCP git_commit on alice's session is authored by the admin, as on HTTP", async () => {
    const id = await newSession({ bind: true });
    await as(ALICE, "POST", `/session/${id}/git/init`, { dir: "/repo" });
    await as(ALICE, "PUT", `/session/${id}/file?path=/repo/m.txt`, { content: "m" });
    await as(ALICE, "POST", `/session/${id}/git/add`, { dir: "/repo", filepath: "." });
    const t = await mcp("git_commit", { sessionId: id, message: "via mcp", dir: "/repo" });
    console.log("MCP git_commit " + t.replace(/\s+/g, " ").slice(0, 200));
    const log = (await (await as(ALICE, "GET", `/session/${id}/git/log?dir=/repo&depth=1`)).json()) as { entries: Array<{ author?: { email?: string } }> };
    console.log("MCP_COMMIT_AUTHOR " + JSON.stringify(log.entries[0]?.author));
    expect(log.entries[0]?.author?.email).toBe(ADMIN);
    expect(await storedOwner(id)).toBe(ALICE);
  });
  it("admin MCP delete_session on alice's session leaves her index", async () => {
    const id = await newSession({ bind: true });
    const t = await mcp("delete_session", { sessionId: id });
    console.log("MCP delete_session " + t.replace(/\s+/g, " ").slice(0, 200));
    const left = (await ownerIndex(ALICE)).filter((s) => s.id === id);
    console.log("MCP_DELETE_ALICE_INDEX " + JSON.stringify(left));
    expect(left).toEqual([]);
  });
});

describe("cron run twice (item 4)", () => {
  const prompts = async (id: string) => ((await (await as(ALICE, "GET", `/session/${id}/prompts`)).json()) as { prompts: Array<{ status: string }> }).prompts;
  it("natural alarm alone: a one-shot job runs the prompt once and the job is gone", async () => {
    const id = await newSession({ bind: true });
    expect((await as(ALICE, "POST", `/session/${id}/cron`, { type: "delayed", delayInSeconds: 1, description: "once", prompt: "once" })).status).toBe(201);
    await vi.waitFor(async () => { expect((await prompts(id)).map((p) => p.status)).toEqual(["completed"]); }, { timeout: 20000, interval: 100 });
    await new Promise((r) => setTimeout(r, 1500));
    expect((await prompts(id)).length).toBe(1);
    expect(((await (await as(ALICE, "GET", `/session/${id}/cron`)).json()) as { jobs: unknown[] }).jobs).toEqual([]);
  });
  it("runCronPrompt dedupes by job id: two deliveries of the same one-shot job make one prompt", async () => {
    const id = await newSession({ bind: true });
    await runInDurableObject(agentStub(id), async (a) => {
      const agent = a as unknown as { runCronPrompt(p: { description: string; prompt: string }, s?: { id?: string; time?: number; type?: string }): Promise<void> };
      const payload = { description: "dup", prompt: "dup" };
      const job = { id: "g9-job", time: 1_800_000_000, type: "delayed" };
      await Promise.all([agent.runCronPrompt(payload, job), agent.runCronPrompt(payload, job)]);
    });
    await vi.waitFor(async () => { const p = await prompts(id); expect(p.length).toBe(1); expect(p.every((x) => x.status === "completed")).toBe(true); }, { timeout: 20000, interval: 100 });
  });
  it("recurring (interval) job: a second concurrent delivery while the first prompt runs is skipped, not queued", async () => {
    const id = await newSession({ bind: true });
    await runInDurableObject(agentStub(id), async (a) => {
      const agent = a as unknown as { runCronPrompt(p: { description: string; prompt: string }, s?: { type?: string }): Promise<void> };
      const payload = { description: "tick", prompt: "slow async prompt tick" };
      await agent.runCronPrompt(payload, { type: "interval" });
      await agent.runCronPrompt(payload, { type: "interval" });
    });
    const p = await prompts(id);
    console.log("CRON_INTERVAL_DOUBLE " + JSON.stringify(p.map((x) => x.status)));
    expect(p.length).toBe(1);
    releaseMockSlowPrompt();
  });
});

describe("model override: owner and platform admin only (x-author-email vs stored owner)", () => {
  it("owner 200, rw guest 403, platform admin 200, spoofed x-author-email ignored", async () => {
    const id = await newSession({ bind: true });
    const body = { model: "@cf/test/model-x" };
    const owner = await as(ALICE, "PUT", `/session/${id}/model-override`, body);
    console.log("MODEL_OVERRIDE owner " + owner.status + " " + (await owner.text()).slice(0, 100));
    expect(owner.status).toBe(200);
    const guest = await as(BOB, "PUT", `/session/${id}/model-override`, body, { "x-author-email": ALICE });
    expect(guest.status).toBe(403);
    const adm = await as(ADMIN, "PUT", `/session/${id}/model-override`, body, { "x-author-email": ALICE });
    console.log("MODEL_OVERRIDE admin " + adm.status);
    expect(adm.status).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
  });
});

describe("platform admin grants on someone else's session", () => {
  it("a grant created by the platform admin records alice; a grantee's first call on a never-requested session keeps alice", async () => {
    const id = await newSession({ bind: false });
    const g = await as(ADMIN, "POST", `/session/${id}/permissions`, { granteeEmail: MALLORY, permission: "readwrite" });
    expect(g.status).toBeLessThan(300);
    const r = await as(MALLORY, "GET", `/session/${id}/messages`);
    console.log("ADMIN_GRANT_BIND status=" + r.status + " storedOwner=" + (await storedOwner(id)));
    expect(r.status).toBe(200);
    expect(await storedOwner(id)).toBe(ALICE);
    const perms = (await (await as(ADMIN, "GET", `/session/${id}/permissions`)).json()) as unknown;
    console.log("ADMIN_GRANT_PERMS " + JSON.stringify(perms).slice(0, 300));
  });
});
