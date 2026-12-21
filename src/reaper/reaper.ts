import { requeueExpired } from "../db/queries/tasks.js";

export type ReaperLoopOptions = {
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  running?: { current: boolean };
  signal?: AbortSignal;
  requeue?: () => Promise<number>;
};

export async function runReaperLoop(options: ReaperLoopOptions = {}): Promise<void> {
  const pollMs = options.pollMs ?? Number(process.env.REAPER_POLL_MS ?? 1000);
  const signal = options.signal;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      }));
  const running = options.running ?? { current: true };
  const requeue = options.requeue ?? requeueExpired;

  while (running.current && !signal?.aborted) {
    try {
      const count = await requeue();
      if (count > 0) console.log(`requeued ${count} expired task(s)`);
    } catch (err) {
      console.error("requeueExpired failed", err);
    }
    if (!running.current || signal?.aborted) return;
    await sleep(pollMs);
  }
}
