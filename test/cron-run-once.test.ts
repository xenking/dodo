import { beforeAll, describe, expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { ALICE, agentStub, aliceSession, as, prompts, setupAccess } from "./helpers/access-worker";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

beforeAll(setupAccess);

describe("a scheduled occurrence runs its prompt once", () => {
  type CronAgent = { runCronPrompt(p: { description: string; prompt: string }, s?: { id?: string; time?: number; type?: string }): Promise<void> };

  it("the scheduler retries a callback that threw after the prompt started: one prompt, not two", async () => {
    const id = await aliceSession();
    let calls = 0;
    await runInDurableObject(agentStub(id), async (a) => {
      const agent = a as unknown as CronAgent;
      const real = agent.runCronPrompt.bind(agent);
      agent.runCronPrompt = async (p, s) => {
        calls++;
        await real(p, s);
        if (calls === 1) throw new Error("injected failure after the prompt started");
      };
    });
    expect((await as(ALICE, "POST", `/session/${id}/cron`, { type: "delayed", delayInSeconds: 1, description: "once", prompt: "once" })).status).toBe(201);
    await vi.waitFor(() => { expect(calls).toBeGreaterThanOrEqual(2); }, { timeout: 20000, interval: 100 });
    await vi.waitFor(async () => { expect((await prompts(id)).every((p) => p.status === "completed")).toBe(true); }, { timeout: 20000, interval: 100 });
    await new Promise((r) => setTimeout(r, 1000));
    expect((await prompts(id)).map((p) => p.status)).toEqual(["completed"]);
  });

  it("two deliveries of the same occurrence start one prompt; the next occurrence runs again", async () => {
    const id = await aliceSession();
    await runInDurableObject(agentStub(id), async (a) => {
      const agent = a as unknown as CronAgent;
      const payload = { description: "dup", prompt: "dup" };
      const occurrence = { id: "job-1", time: 1_800_000_000, type: "delayed" };
      await Promise.all([agent.runCronPrompt(payload, occurrence), agent.runCronPrompt(payload, occurrence)]);
    });
    await vi.waitFor(async () => { expect((await prompts(id)).map((p) => p.status)).toEqual(["completed"]); }, { timeout: 20000, interval: 100 });
    await runInDurableObject(agentStub(id), async (a) => {
      await (a as unknown as CronAgent).runCronPrompt({ description: "dup", prompt: "dup" }, { id: "job-1", time: 1_800_000_060, type: "cron" });
    });
    await vi.waitFor(async () => { expect((await prompts(id)).map((p) => p.status)).toEqual(["completed", "completed"]); }, { timeout: 20000, interval: 100 });
  });
});
