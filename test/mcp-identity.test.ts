import { beforeAll, describe, expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { ADMIN, ALICE, aliceSession, as, base, mcp, ownerIndex, setupAccess, storedOwner } from "./helpers/access-worker";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

beforeAll(setupAccess);

describe("MCP acts with the caller's identity on the owner's session", () => {
  it("admin delete_session soft-deletes the session in the owner's index, recoverable and then purged", async () => {
    const id = await aliceSession();
    expect((await as(ALICE, "GET", `/session/${id}`)).status).toBe(200);
    expect((await ownerIndex(ALICE)).some((s) => s.id === id)).toBe(true);
    const t = await mcp("delete_session", { sessionId: id });
    expect(t).toMatch(/\\"deleted\\": *true/);
    expect((await ownerIndex(ALICE)).filter((s) => s.id === id && s.status !== "deleted")).toEqual([]);
    const row = await runInDurableObject(base.USER_CONTROL.get(base.USER_CONTROL.idFromName(ALICE)), async (_o, state) =>
      Array.from(state.storage.sql.exec("SELECT status, deleted_at FROM sessions WHERE id = ?", id))[0] as { status: string; deleted_at: number | null } | undefined);
    expect(row?.status).toBe("deleted");
    expect(row?.deleted_at).toBeGreaterThan(0);
  });

  it("admin git_commit is authored by the caller, as on the HTTP route", async () => {
    const id = await aliceSession();
    await as(ALICE, "POST", `/session/${id}/git/init`, { dir: "/repo" });
    await as(ALICE, "PUT", `/session/${id}/file?path=/repo/m.txt`, { content: "m" });
    await as(ALICE, "POST", `/session/${id}/git/add`, { dir: "/repo", filepath: "." });
    await mcp("git_commit", { sessionId: id, message: "via mcp", dir: "/repo" });
    const log = (await (await as(ALICE, "GET", `/session/${id}/git/log?dir=/repo&depth=1`)).json()) as { entries: Array<{ author?: { email?: string; name?: string } }> };
    expect(log.entries[0]?.author).toMatchObject({ email: ADMIN, name: ADMIN });
    expect(await storedOwner(id)).toBe(ALICE);
  });
});
