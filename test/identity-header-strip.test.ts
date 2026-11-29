import { beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN, ALICE, BOB, IDENTITY_HEADERS, MALLORY, aliceSession, as, seen, setupAccess, storedOwner } from "./helpers/access-worker";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

beforeAll(setupAccess);

describe("the Worker strips client identity headers on every path", () => {
  // Each header on a route where the Worker sets nothing else for it, so a
  // client copy would reach the Durable Object if the strip were gone.
  const CASES: Array<{ header: (typeof IDENTITY_HEADERS)[number]; who: string; method: string; path: (id: string) => string; body?: unknown }> = [
    { header: "x-owner-email", who: BOB, method: "GET", path: (id) => `/session/${id}/messages` },
    { header: "x-owner-email", who: ADMIN, method: "POST", path: (id) => `/session/${id}/git/init`, body: { dir: "/repo" } },
    { header: "x-dodo-owner-email", who: BOB, method: "GET", path: (id) => `/session/${id}/messages` },
    { header: "x-dodo-owner-email", who: ADMIN, method: "GET", path: (id) => `/session/${id}` },
    { header: "x-author-email", who: BOB, method: "GET", path: () => "/agents/coding-agent/none/callback" },
  ];
  for (const c of CASES) {
    it(`${c.header} from ${c.who === ADMIN ? "a platform admin" : "a guest"} on ${c.path(":id")} never reaches a Durable Object`, async () => {
      const id = await aliceSession();
      const g = await as(ALICE, "POST", `/session/${id}/permissions`, { granteeEmail: BOB, permission: "readwrite" });
      expect(g.status).toBe(201);
      seen.length = 0;
      const r = await as(c.who, c.method, c.path(id), c.body, { [c.header]: MALLORY });
      await r.text().catch(() => "");
      expect(seen.length).toBeGreaterThan(0);
      const leaked = seen.filter((s) => s.headers[c.header] === MALLORY).map((s) => `${s.binding} ${s.url}`);
      expect(leaked).toEqual([]);
      expect(await storedOwner(id)).toBe(ALICE);
    });
  }
});
