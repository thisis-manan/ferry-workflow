import { afterEach, expect, test, vi } from "vitest";
import { runReaperLoop } from "../../src/reaper/reaper.js";
import { runWorkerLoop } from "../../src/worker/worker.js";

afterEach(() => {
  vi.restoreAllMocks();
});

test("a failed claim does not stop the worker", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let calls = 0;

  await runWorkerLoop({
    workerId: "worker-1",
    exitWhenIdle: true,
    sleep: async () => {},
    claim: async () => {
      calls += 1;
      if (calls === 1) throw new Error("connection reset");
      return null;
    },
  });

  expect(calls).toBe(2);
});

test("a failed requeue does not stop the reaper", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const running = { current: true };
  let calls = 0;

  await runReaperLoop({
    running,
    sleep: async () => {},
    requeue: async () => {
      calls += 1;
      if (calls === 1) throw new Error("connection reset");
      running.current = false;
      return 0;
    },
  });

  expect(calls).toBe(2);
});

test("abort wakes the reaper sleep", async () => {
  const shutdown = new AbortController();
  const started = Date.now();
  let polls = 0;

  const loop = runReaperLoop({
    signal: shutdown.signal,
    pollMs: 10_000,
    requeue: async () => {
      polls += 1;
      return 0;
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  shutdown.abort();
  await loop;

  expect(polls).toBe(1);
  expect(Date.now() - started).toBeLessThan(1_000);
});
