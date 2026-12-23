import { idempotencyKey, normalizeEffect, type TaskEffect } from "../db/queries/effects.js";
import {
  claimTask,
  completeTask,
  failTask,
  releaseLease,
  type ClaimedTask,
} from "../db/queries/tasks.js";
import { getHandler } from "./handlers.js";
import { startHeartbeat } from "./heartbeat.js";

const POLL_MS = 500;

type StopReason = "timeout" | "lost_lease" | "shutdown";

export type WorkerLoopOptions = {
  workerId: string;
  sleep?: (ms: number) => Promise<void>;
  running?: { current: boolean };
  exitWhenIdle?: boolean;
  leaseSeconds?: number;
  maxTasks?: number;
  signal?: AbortSignal;
  claim?: (workerId: string, leaseSeconds?: number) => Promise<ClaimedTask | null>;
};

export async function runWorkerLoop(options: WorkerLoopOptions): Promise<void> {
  const signal = options.signal;
  const sleep =
    options.sleep ??
    ((ms) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      }));
  const running = options.running ?? { current: true };
  const claim = options.claim ?? claimTask;
  let finished = 0;

  while (running.current && !signal?.aborted) {
    let task: ClaimedTask | null;
    try {
      task = await claim(options.workerId, options.leaseSeconds);
    } catch (err) {
      console.error("claimTask failed", err);
      await sleep(POLL_MS);
      continue;
    }
    if (!task) {
      if (options.exitWhenIdle) return;
      await sleep(POLL_MS);
      continue;
    }

    const controller = new AbortController();
    let stopReason: StopReason | null = null;
    const mark = (reason: StopReason) => {
      if (stopReason !== null) return;
      stopReason = reason;
      controller.abort();
    };

    const stopHeartbeat = startHeartbeat(task, options.workerId, options.leaseSeconds, () =>
      mark("lost_lease"),
    );
    const onShutdown = () => mark("shutdown");
    signal?.addEventListener("abort", onShutdown, { once: true });

    try {
      const effect = normalizeEffect(
        await runUntilSettled(task.timeoutMs, () => mark("timeout"), () =>
          getHandler(task.name)({
            taskId: task.id,
            workflowId: task.workflowId,
            workerId: options.workerId,
            key: task.key,
            input: task.input,
            attempts: task.attempts,
            idempotencyKey: idempotencyKey(task.workflowId, task.key),
            signal: controller.signal,
          }),
        ),
      );

      if (stopReason === "lost_lease") {
        // The lease belongs to someone else. Do not write the row.
      } else if (stopReason === "timeout") {
        await failTask(
          task.id,
          options.workerId,
          task.attempts,
          `timed out after ${task.timeoutMs}ms`,
        );
      } else if (stopReason === "shutdown") {
        // A handler that ignored abort and returned is still an aborted run.
        await releaseLease(task.id, options.workerId, task.attempts);
      } else {
        try {
          const ok = await completeTask(task.id, options.workerId, task.attempts, effect);
          if (!ok) {
            console.warn(`completeTask did not update task ${task.id} (lost lease?)`);
          }
        } catch (err) {
          // Handler already succeeded. Leave the lease for the reaper.
          console.error(`completeTask failed for task ${task.id}`, err);
        }
      }
    } catch (err) {
      if (stopReason === "lost_lease") {
        // The handler stopped after the lease moved on. Leave the row alone.
      } else if (stopReason === "shutdown") {
        try {
          await releaseLease(task.id, options.workerId, task.attempts);
        } catch (releaseErr) {
          console.error(`releaseLease failed for task ${task.id}`, releaseErr);
        }
      } else {
        console.error(`task ${task.id} failed`, err);
        const message = err instanceof Error ? err.message : String(err);
        try {
          await failTask(task.id, options.workerId, task.attempts, message);
        } catch (failErr) {
          console.error(`failTask failed for task ${task.id}`, failErr);
        }
      }
    } finally {
      signal?.removeEventListener("abort", onShutdown);
      stopHeartbeat();
      finished += 1;
    }

    if (signal?.aborted || !running.current) return;
    if (options.maxTasks !== undefined && finished >= options.maxTasks) return;
  }
}

function runUntilSettled(
  timeoutMs: number,
  markTimeout: () => void,
  run: () => Promise<TaskEffect | void>,
): Promise<TaskEffect | void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      markTimeout();
    }, timeoutMs);

    let pending: Promise<TaskEffect | void>;
    try {
      pending = run();
    } catch (err) {
      clearTimeout(timer);
      reject(err);
      return;
    }

    pending.then(
      (effect) => {
        clearTimeout(timer);
        resolve(effect);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
