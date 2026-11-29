import { beforeAll, describe, expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { ALICE, agentStub, aliceSession, as, prompts, setupAccess } from "./helpers/access-worker";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));
vi.mock("../src/notify", () => ({ dispatchNotification: vi.fn() }));

beforeAll(setupAccess);

type Payload = { description: string; prompt: string };
type Occurrence = { id: string; time: number; type: string };
type Agent = Record<string, any>;

const ONE_SHOT: Occurrence = { id: "job-once", time: 1_800_000_000, type: "delayed" };
const payload: Payload = { description: "occurrence", prompt: "occurrence" };

/**
 * Prompt statuses, queued rows and the number of user turns in the transcript
 * once the session has gone idle (or after 8 s). Two fibers for one prompt
 * row show as two user turns.
 */
async function settled(id: string): Promise<{ prompts: string[]; queued: number; turns: number }> {
  const read = async () => {
    const list = (await prompts(id)).map((p) => p.status);
    const queued = await runInDurableObject(agentStub(id), async (_a, state) =>
      Number(Array.from(state.storage.sql.exec("SELECT COUNT(*) AS n FROM prompt_queue"))[0].n));
    const messages = ((await (await as(ALICE, "GET", `/session/${id}/messages`)).json()) as { messages: Array<{ role: string }> }).messages;
    return { prompts: list, queued, turns: messages.filter((m) => m.role === "user").length };
  };
  const deadline = Date.now() + 8000;
  let state = await read();
  while (Date.now() < deadline) {
    if (state.queued === 0 && state.prompts.every((s) => s === "completed" || s === "failed" || s === "aborted")) break;
    await new Promise((r) => setTimeout(r, 100));
    state = await read();
  }
  await new Promise((r) => setTimeout(r, 300));
  return read();
}

/** Methods that return a promise: they fail by rejecting, never by a synchronous throw. */
const ASYNC_METHODS = new Set(["runCronPrompt", "readAppConfig", "startFiber"]);

/** Make `obj[key]` fail once, before or after the real call. */
function throwOnce(obj: Agent, key: string, when: "before" | "after", label: string): void {
  const real = obj[key].bind(obj);
  let fired = false;
  obj[key] = (...args: unknown[]) => {
    if (fired) return real(...args);
    fired = true;
    if (when === "before") {
      const error = new Error(`injected at ${label}`);
      if (ASYNC_METHODS.has(key)) return Promise.reject(error);
      throw error;
    }
    const out = real(...args);
    if (out && typeof (out as Promise<unknown>).then === "function") {
      return (out as Promise<unknown>).then(() => { throw new Error(`injected at ${label}`); });
    }
    throw new Error(`injected at ${label}`);
  };
}

/**
 * Every step between "the scheduler calls runCronPrompt" and "the prompt
 * fiber runs", in order. Each one throws once; the delivery is then retried.
 */
const STEPS: Array<{ step: string; inject: (x: Agent) => void }> = [
  { step: "1 callback entry", inject: (x) => throwOnce(x, "runCronPrompt", "before", "callback entry") },
  { step: "2 readTitle", inject: (x) => throwOnce(x.control, "readTitle", "before", "readTitle") },
  { step: "3 setTitle", inject: (x) => throwOnce(x.control, "setTitle", "before", "setTitle") },
  { step: "4 beginPrompt", inject: (x) => throwOnce(x.control, "beginPrompt", "before", "beginPrompt") },
  { step: "5 beginPrompt done", inject: (x) => throwOnce(x.control, "beginPrompt", "after", "beginPrompt done") },
  { step: "6 insertPrompt", inject: (x) => throwOnce(x, "insertPrompt", "before", "insertPrompt") },
  { step: "7 insertPrompt done", inject: (x) => throwOnce(x, "insertPrompt", "after", "insertPrompt done") },
  { step: "8 readAppConfig", inject: (x) => throwOnce(x, "readAppConfig", "before", "readAppConfig") },
  { step: "9 readAppConfig done", inject: (x) => throwOnce(x, "readAppConfig", "after", "readAppConfig done") },
  { step: "10 startFiber", inject: (x) => throwOnce(x, "startFiber", "before", "startFiber") },
  { step: "11 startFiber done", inject: (x) => throwOnce(x, "startFiber", "after", "startFiber done") },
  { step: "12 setPromptFiberId", inject: (x) => throwOnce(x, "setPromptFiberId", "before", "setPromptFiberId") },
  { step: "13 setPromptFiberId done", inject: (x) => throwOnce(x, "setPromptFiberId", "after", "setPromptFiberId done") },
  { step: "14 callback returned", inject: (x) => throwOnce(x, "runCronPrompt", "after", "callback returned") },
];

describe("a scheduled occurrence starts exactly one prompt", () => {
  for (const { step, inject } of STEPS) {
    it(`an exception at step ${step}, then a redelivery: one completed prompt`, async () => {
      const id = await aliceSession();
      await runInDurableObject(agentStub(id), async (a) => {
        const x = a as Agent;
        inject(x);
        await expect(x.runCronPrompt(payload, ONE_SHOT)).rejects.toThrow("injected");
        await x.runCronPrompt(payload, ONE_SHOT);
      });
      const after = await settled(id);
      console.log(`STEP ${step} | prompts=${JSON.stringify(after.prompts)} queued=${after.queued} turns=${after.turns}`);
      expect(after).toEqual({ prompts: ["completed"], queued: 0, turns: 1 });
    });
  }

  it("two parallel deliveries, the first failing after its start was recorded: one prompt", async () => {
    const id = await aliceSession();
    await runInDurableObject(agentStub(id), async (a) => {
      const x = a as Agent;
      throwOnce(x, "readAppConfig", "before", "readAppConfig");
      const results = await Promise.allSettled([x.runCronPrompt(payload, ONE_SHOT), x.runCronPrompt(payload, ONE_SHOT)]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      await x.runCronPrompt(payload, ONE_SHOT);
    });
    expect(await settled(id)).toEqual({ prompts: ["completed"], queued: 0, turns: 1 });
  });

  it("five parallel deliveries of one occurrence: one prompt", async () => {
    const id = await aliceSession();
    await runInDurableObject(agentStub(id), async (a) => {
      const x = a as Agent;
      await Promise.all(Array.from({ length: 5 }, () => x.runCronPrompt(payload, ONE_SHOT)));
    });
    expect(await settled(id)).toEqual({ prompts: ["completed"], queued: 0, turns: 1 });
  });

  it("the real alarm retries a callback whose title write failed: one prompt", async () => {
    const id = await aliceSession();
    let callbacks = 0;
    await runInDurableObject(agentStub(id), async (a) => {
      const x = a as Agent;
      throwOnce(x.control, "setTitle", "before", "setTitle");
      const real = x.runCronPrompt.bind(x);
      x.runCronPrompt = async (...args: unknown[]) => { callbacks++; return real(...args); };
    });
    expect((await as(ALICE, "POST", `/session/${id}/cron`, { type: "delayed", delayInSeconds: 1, description: "alarm", prompt: "alarm" })).status).toBe(201);
    await vi.waitFor(() => expect(callbacks).toBeGreaterThanOrEqual(2), { timeout: 20000, interval: 100 });
    expect(await settled(id)).toEqual({ prompts: ["completed"], queued: 0, turns: 1 });
  });

  it("the real alarm retries a callback whose config read failed after the start was recorded: one prompt", async () => {
    const id = await aliceSession();
    let callbacks = 0;
    await runInDurableObject(agentStub(id), async (a) => {
      const x = a as Agent;
      const real = x.runCronPrompt.bind(x);
      x.runCronPrompt = async (...args: unknown[]) => {
        callbacks++;
        if (callbacks === 1) throwOnce(x, "readAppConfig", "before", "readAppConfig");
        return real(...args);
      };
    });
    expect((await as(ALICE, "POST", `/session/${id}/cron`, { type: "delayed", delayInSeconds: 1, description: "alarm2", prompt: "alarm2" })).status).toBe(201);
    await vi.waitFor(() => expect(callbacks).toBeGreaterThanOrEqual(2), { timeout: 20000, interval: 100 });
    expect(await settled(id)).toEqual({ prompts: ["completed"], queued: 0, turns: 1 });
  });

  it("a one-shot job delivered again 30 days later does not run again", async () => {
    const id = await aliceSession();
    await runInDurableObject(agentStub(id), async (a) => {
      await (a as Agent).runCronPrompt(payload, ONE_SHOT);
    });
    expect(await settled(id)).toEqual({ prompts: ["completed"], queued: 0, turns: 1 });
    const later = Date.now() + 30 * 24 * 60 * 60 * 1000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => later);
    try {
      await runInDurableObject(agentStub(id), async (a) => {
        await (a as Agent).runCronPrompt(payload, ONE_SHOT);
      });
    } finally {
      spy.mockRestore();
    }
    expect(await settled(id)).toEqual({ prompts: ["completed"], queued: 0, turns: 1 });
  });

  it("an edited payload on redelivery of the same job is suppressed", async () => {
    const id = await aliceSession();
    await runInDurableObject(agentStub(id), async (a) => {
      const x = a as Agent;
      await x.runCronPrompt(payload, ONE_SHOT);
      await x.runCronPrompt({ description: "edited", prompt: "edited" }, ONE_SHOT);
    });
    expect(await settled(id)).toEqual({ prompts: ["completed"], queued: 0, turns: 1 });
  });

  it("different one-shot jobs due at the same time both run", async () => {
    const id = await aliceSession();
    await runInDurableObject(agentStub(id), async (a) => {
      const x = a as Agent;
      await Promise.all([
        x.runCronPrompt({ description: "a", prompt: "a" }, { id: "a", time: 1_800_000_000, type: "delayed" }),
        x.runCronPrompt({ description: "b", prompt: "b" }, { id: "b", time: 1_800_000_000, type: "delayed" }),
      ]);
    });
    expect(await settled(id)).toEqual({ prompts: ["completed", "completed"], queued: 0, turns: 2 });
  });

  it("a recurring job runs each occurrence once, and an older occurrence delivered late does not run", async () => {
    const id = await aliceSession();
    const first = { id: "repeat", time: 1_800_000_000, type: "cron" };
    const next = { id: "repeat", time: 1_800_000_060, type: "cron" };
    await runInDurableObject(agentStub(id), async (a) => {
      const x = a as Agent;
      await x.runCronPrompt(payload, first);
      await x.runCronPrompt(payload, first);
    });
    expect(await settled(id)).toEqual({ prompts: ["completed"], queued: 0, turns: 1 });
    await runInDurableObject(agentStub(id), async (a) => {
      const x = a as Agent;
      await x.runCronPrompt(payload, next);
      await x.runCronPrompt(payload, next);
      await x.runCronPrompt(payload, first);
    });
    expect(await settled(id)).toEqual({ prompts: ["completed", "completed"], queued: 0, turns: 2 });
  });

  it("a one-shot job due while another prompt runs is queued once, even when delivered twice", async () => {
    const id = await aliceSession();
    await runInDurableObject(agentStub(id), async (a) => {
      const x = a as Agent;
      await x.runCronPrompt(payload, { id: "busy-first", time: 1_800_000_000, type: "delayed" });
      await x.runCronPrompt(payload, ONE_SHOT);
      await x.runCronPrompt(payload, ONE_SHOT);
    });
    expect(await settled(id)).toEqual({ prompts: ["completed", "completed"], queued: 0, turns: 2 });
  });
});
