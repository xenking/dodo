import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTask } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import type { PiEngine } from "../src/pi/engine";
import type { Env } from "../src/types";

const Timed = defineTask<{ until: number }, { phase: "park" } | { phase: "finish" }, string>({
  name: "test.dodo-timed",
  version: 1,
  initial: () => ({ phase: "park" }),
  phases: {
    park: (task, runtime, context) => runtime.commit(() => ({
      status: "sleeping",
      checkpoint: { phase: "finish" },
      until: task.input.until,
    }), context),
    finish: (_task, runtime, context) => runtime.commit(() => ({
      status: "terminal",
      outcome: { status: "completed", result: "woke" },
    }), context),
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});

it("arms the existing Durable Object alarm for a Pi sleep and resumes it after reopening Pi", async () => {
  const stub = (env as unknown as Env).CODING_AGENT.getByName(`pi-wake-${crypto.randomUUID()}`);
  const { id, due } = await runInDurableObject(stub, async (instance, state) => {
    const engine = (instance as unknown as { piEngine(): PiEngine }).piEngine();
    engine["registry"].install(defineExtension({ name: "test-dodo-timed", tasks: [Timed] }));
    const pi = await engine.open();
    const root = await pi.root(BACKGROUND_CONTEXT);
    const due = Date.now() + 2_000;
    const id = await root.commit((tx) => tx.createTask(Timed, { until: due }, {
      ownership: { kind: "conversation" },
      background: true,
    }), BACKGROUND_CONTEXT);
    pi.resume();
    await vi.waitFor(async () => expect(await state.storage.getAlarm()).toBe(due), { timeout: 1_500 });
    await pi.close(BACKGROUND_CONTEXT);
    return { id, due };
  });
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, due - Date.now())));
  await runDurableObjectAlarm(stub);
  await runInDurableObject(stub, async (instance) => {
    const engine = (instance as unknown as { piEngine(): PiEngine }).piEngine();
    const pi = await engine.open();
    await vi.waitFor(async () => {
      expect((await pi.getTask(id, BACKGROUND_CONTEXT))?.state.status).toBe("terminal");
    });
    const settled = await pi.waitForTask(id, BACKGROUND_CONTEXT);
    expect(settled.state.outcome).toEqual({ status: "completed", result: "woke" });
  });
});
