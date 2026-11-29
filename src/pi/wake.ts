import { LifecycleCapability, type LifecycleJobContext, type LifecycleJobOutcome } from "agents/lifecycle";
import type { Wake } from "@earendil-works/pi-durable";

const jobId = "dodo:pi-wake";
const heartbeatMs = 30_000;

function deadline(wake: Wake, now: number): number | undefined {
  return wake.active ? Math.min(wake.at ?? Infinity, now + heartbeatMs) : wake.at;
}

export class PiWake extends LifecycleCapability {
  constructor(
    private readonly resume: () => Promise<Wake | undefined>,
    private readonly track: (work: Promise<unknown>) => void,
  ) {
    super("dodo-pi-wake");
  }

  readonly onWake = (wake: Wake): void => {
    const time = deadline(wake, Date.now());
    if (time === undefined) return;
    this.track(this.lifecycle.jobs.push({
      id: jobId,
      fn: "resume",
      time,
      singleflight: true,
      recoveryLoop: true,
    }).catch((error: unknown) => {
      console.error("Dodo failed to schedule Pi wake", error);
    }));
  };

  async onJob({ job }: LifecycleJobContext): Promise<LifecycleJobOutcome> {
    if (job.fn !== "resume") return;
    const wake = await this.resume();
    const now = Date.now();
    const time = wake === undefined ? now + heartbeatMs : deadline(wake, now);
    return time === undefined ? undefined : { rescheduleAt: time };
  }
}
