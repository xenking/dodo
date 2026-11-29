import { beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN, ALICE, BOB, aliceSession, as, setupAccess, storedOwner } from "./helpers/access-worker";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

beforeAll(setupAccess);

describe("a platform admin on someone else's session", () => {
  it("creates a cron job (201) and the owner stays alice", async () => {
    const id = await aliceSession();
    const r = await as(ADMIN, "POST", `/session/${id}/cron`, { type: "delayed", delayInSeconds: 86400, description: "a", prompt: "a" });
    expect(r.status).toBe(201);
    expect(await storedOwner(id)).toBe(ALICE);
  });

  it("sets the model override (200), a rw guest still cannot (403), the owner stays alice", async () => {
    const id = await aliceSession();
    await as(ALICE, "POST", `/session/${id}/permissions`, { granteeEmail: BOB, permission: "readwrite" });
    expect((await as(ADMIN, "PUT", `/session/${id}/model-override`, { model: "@cf/test/model-x" })).status).toBe(200);
    expect((await as(BOB, "PUT", `/session/${id}/model-override`, { model: "@cf/test/model-y" })).status).toBe(403);
    expect(await storedOwner(id)).toBe(ALICE);
  });
});
