import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import {
  EffectConflictError,
  idempotencyKey,
  normalizeEffect,
  type TaskEffect,
} from "../../src/db/queries/effects.js";
import { createWorkflow } from "../../src/db/queries/workflows.js";
import * as taskQueries from "../../src/db/queries/tasks.js";
import { claimTask, completeTask, failTask, requeueExpired } from "../../src/db/queries/tasks.js";
import { pool } from "../../src/db/pool.js";
import { getHandler, registerHandler, runWorkerLoop } from "../../src/worker/embed.js";
import { resetDatabase } from "../helpers/db.js";

beforeAll(() => {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must be set (vitest uses TEST_DATABASE_URL)");
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});

afterAll(async () => {
  await pool.end();
});

test("two workers claim different tasks", async () => {
  await createWorkflow({
    name: "batch",
    tasks: Array.from({ length: 8 }, (_, i) => ({ name: `t${i}` })),
  });

  const claimed = await Promise.all([
    claimTask("worker-a", 30),
    claimTask("worker-b", 30),
    claimTask("worker-c", 30),
    claimTask("worker-d", 30),
  ]);

  const ids = claimed.map((task) => task?.id);
  expect(ids.every((id) => id !== undefined)).toBe(true);
  expect(new Set(ids).size).toBe(4);
});

test("a worker runs every task once", async () => {
  const { id } = await createWorkflow({
    name: "demo",
    tasks: [
      { key: "a", name: "echo" },
      { key: "b", name: "echo" },
    ],
  });

  await runWorkerLoop({ workerId: "worker-1", exitWhenIdle: true, leaseSeconds: 30 });

  const tasks = await pool.query<{ status: string }>(
    `SELECT status FROM task WHERE workflow_id = $1`,
    [id],
  );
  expect(tasks.rows.every((row) => row.status === "done")).toBe(true);

  const workflow = await pool.query<{ status: string }>(
    `SELECT status FROM workflows WHERE id = $1`,
    [id],
  );
  expect(workflow.rows[0]?.status).toBe("done");
});

test("a failing task is retried then marked failed", async () => {
  const { id } = await createWorkflow({
    name: "flaky",
    tasks: [{ name: "fail" }],
  });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const task = await claimTask("worker-1", 30);
    expect(task?.attempts).toBe(attempt);
    await failTask(task!.id, "worker-1", task!.attempts);
    await pool.query(`UPDATE task SET run_at = now() WHERE workflow_id = $1`, [id]);
  }

  const task = await pool.query<{ status: string; attempts: number }>(
    `SELECT status, attempts FROM task WHERE workflow_id = $1`,
    [id],
  );
  expect(task.rows[0]).toMatchObject({ status: "failed", attempts: 3 });

  const workflow = await pool.query<{ status: string }>(
    `SELECT status FROM workflows WHERE id = $1`,
    [id],
  );
  expect(workflow.rows[0]?.status).toBe("failed");
});

test("a task fails until attempts reach maxAttempts", async () => {
  const { id } = await createWorkflow({
    name: "budget",
    tasks: [{ name: "fail", maxAttempts: 8 }],
  });

  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const task = await claimTask("worker-1", 30);
    expect(task?.attempts).toBe(attempt);
    await failTask(task!.id, "worker-1", task!.attempts);
    const row = await pool.query<{ status: string; attempts: number; max_attempts: number }>(
      `SELECT status, attempts, max_attempts FROM task WHERE workflow_id = $1`,
      [id],
    );
    expect(row.rows[0]?.max_attempts).toBe(8);
    if (attempt < 8) {
      expect(row.rows[0]).toMatchObject({ status: "pending", attempts: attempt });
      await pool.query(`UPDATE task SET run_at = now() WHERE workflow_id = $1`, [id]);
    } else {
      expect(row.rows[0]).toMatchObject({ status: "failed", attempts: 8 });
    }
  }

  const workflow = await pool.query<{ status: string }>(
    `SELECT status FROM workflows WHERE id = $1`,
    [id],
  );
  expect(workflow.rows[0]?.status).toBe("failed");
});

test("the reaper returns an expired lease to the queue", async () => {
  await createWorkflow({
    name: "crash",
    tasks: [{ name: "echo" }],
  });

  const task = await claimTask("worker-dead", 30);
  expect(task).not.toBeNull();

  await pool.query(`UPDATE task SET locked_until = now() - interval '1 second' WHERE id = $1`, [
    task!.id,
  ]);
  expect(await requeueExpired()).toBe(1);

  const again = await claimTask("worker-live", 30);
  expect(again?.id).toBe(task!.id);
  expect(again?.attempts).toBe(2);
});

test("a diamond runs the join only after both branches", async () => {
  await createWorkflow({
    name: "diamond",
    tasks: [
      { key: "A", name: "echo" },
      { key: "B", name: "echo", dependsOn: ["A"] },
      { key: "C", name: "echo", dependsOn: ["A"] },
      { key: "D", name: "echo", dependsOn: ["B", "C"] },
    ],
  });

  const first = await claimTask("worker", 30);
  expect(first?.key).toBe("A");
  await completeTask(first!.id, "worker", first!.attempts);

  const branch = [];
  for (const workerId of ["worker-b", "worker-c"]) {
    const task = await claimTask(workerId, 30);
    expect(task).not.toBeNull();
    branch.push({ workerId, task: task! });
  }
  expect(new Set(branch.map((item) => item.task.key))).toEqual(new Set(["B", "C"]));
  for (const item of branch) {
    await completeTask(item.task.id, item.workerId, item.task.attempts);
  }

  const join = await claimTask("worker", 30);
  expect(join?.key).toBe("D");
});

test("a failed task fails the tasks that depend on it", async () => {
  const { id } = await createWorkflow({
    name: "blocked",
    tasks: [
      { key: "A", name: "fail" },
      { key: "B", name: "echo", dependsOn: ["A"] },
    ],
  });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const task = await claimTask("worker-1", 30);
    expect(task?.key).toBe("A");
    await failTask(task!.id, "worker-1", task!.attempts);
    await pool.query(`UPDATE task SET run_at = now() WHERE workflow_id = $1 AND key = 'A'`, [id]);
  }

  const rows = await pool.query<{ key: string; status: string }>(
    `SELECT key, status FROM task WHERE workflow_id = $1 ORDER BY key`,
    [id],
  );
  expect(rows.rows).toEqual([
    { key: "A", status: "failed" },
    { key: "B", status: "failed" },
  ]);
});

test("a task that exceeds its timeout is scheduled for retry", async () => {
  const { id } = await createWorkflow({
    name: "slow",
    tasks: [{ name: "sleep", timeoutMs: 50 }],
  });

  await runWorkerLoop({
    workerId: "worker-1",
    exitWhenIdle: true,
    maxTasks: 1,
    leaseSeconds: 30,
  });

  const row = await pool.query<{ status: string; attempts: number }>(
    `SELECT status, attempts FROM task WHERE workflow_id = $1`,
    [id],
  );
  expect(row.rows[0]).toMatchObject({ status: "pending", attempts: 1 });
});

test("each claim records an attempt and the outcome", async () => {
  const { id } = await createWorkflow({
    name: "history",
    tasks: [{ name: "echo" }, { name: "fail" }],
  });

  const echo = await claimTask("worker-1", 30);
  expect(echo?.name).toBe("echo");
  await completeTask(echo!.id, "worker-1", echo!.attempts);

  const failed = await claimTask("worker-1", 30);
  expect(failed?.name).toBe("fail");
  await failTask(failed!.id, "worker-1", failed!.attempts, "fail handler");

  const attempts = await pool.query<{ attempt: number; outcome: string; error: string | null }>(
    `SELECT attempt, outcome, error
     FROM task_attempts
     WHERE task_id IN (SELECT id FROM task WHERE workflow_id = $1)
     ORDER BY task_id, attempt`,
    [id],
  );
  expect(attempts.rows).toEqual([
    { attempt: 1, outcome: "succeeded", error: null },
    { attempt: 1, outcome: "failed", error: "fail handler" },
  ]);
});

async function runHandler(
  task: {
    id: number;
    workflowId: number;
    key: string;
    name: string;
    input: unknown;
    attempts: number;
  },
  workerId: string,
): Promise<TaskEffect> {
  return normalizeEffect(
    await getHandler(task.name)({
      taskId: task.id,
      workflowId: task.workflowId,
      workerId,
      key: task.key,
      input: task.input,
      attempts: task.attempts,
      idempotencyKey: idempotencyKey(task.workflowId, task.key),
      signal: AbortSignal.timeout(5_000),
    }),
  );
}

async function effectCounts(key: string): Promise<{ effects: string; emails: string }> {
  const effects = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM task_effects WHERE idempotency_key = $1`,
    [key],
  );
  const emails = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM sent_emails WHERE idempotency_key = $1`,
    [key],
  );
  return { effects: effects.rows[0]?.count ?? "0", emails: emails.rows[0]?.count ?? "0" };
}

test("a handler return does not record an effect until completion", async () => {
  const created = await createWorkflow({
    name: "mail",
    tasks: [{ key: "welcome", name: "send-email" }],
  });

  const first = await claimTask("worker-a", 30);
  expect(first).not.toBeNull();
  const key = idempotencyKey(created.id, first!.key);
  await runHandler(first!, "worker-a");
  expect(await effectCounts(key)).toEqual({ effects: "0", emails: "0" });

  await pool.query(`UPDATE task SET locked_until = now() - interval '1 second' WHERE id = $1`, [
    first!.id,
  ]);
  expect(await requeueExpired()).toBe(1);

  const second = await claimTask("worker-b", 30);
  expect(second?.id).toBe(first!.id);
  const effect = await runHandler(second!, "worker-b");
  expect(await completeTask(second!.id, "worker-b", second!.attempts, effect)).toBe(true);
  expect(await effectCounts(key)).toEqual({ effects: "1", emails: "1" });
});

test("completing each handler writes one effect row", async () => {
  const created = await createWorkflow({
    name: "effects",
    tasks: [
      { key: "echo", name: "echo" },
      { key: "mail", name: "send-email" },
      { key: "chaos", name: "chaos-email" },
    ],
  });

  await runWorkerLoop({ workerId: "worker-1", exitWhenIdle: true, leaseSeconds: 30 });

  const rows = await pool.query<{ key: string; handler: string; attempt: number }>(
    `SELECT t.key, e.handler, e.attempt
     FROM task t
     JOIN task_effects e ON e.task_id = t.id
     WHERE t.workflow_id = $1
     ORDER BY t.key`,
    [created.id],
  );
  expect(rows.rows).toEqual([
    { key: "chaos", handler: "chaos-email", attempt: 1 },
    { key: "echo", handler: "echo", attempt: 1 },
    { key: "mail", handler: "send-email", attempt: 1 },
  ]);

  const emails = await pool.query<{ idempotency_key: string }>(
    `SELECT idempotency_key FROM sent_emails ORDER BY idempotency_key`,
  );
  expect(emails.rows.map((row) => row.idempotency_key)).toEqual([
    `${created.id}:chaos`,
    `${created.id}:mail`,
  ]);
});

test("void and none complete a custom handler without an email row", async () => {
  registerHandler("deliver-void", async () => {});
  registerHandler("deliver-none", async () => ({ kind: "none" }));
  const created = await createWorkflow({
    name: "delivery",
    tasks: [
      { key: "void", name: "deliver-void" },
      { key: "none", name: "deliver-none" },
    ],
  });

  await runWorkerLoop({ workerId: "worker-1", exitWhenIdle: true, leaseSeconds: 30 });

  const tasks = await pool.query<{ key: string; status: string }>(
    `SELECT key, status FROM task WHERE workflow_id = $1 ORDER BY key`,
    [created.id],
  );
  expect(tasks.rows).toEqual([
    { key: "none", status: "done" },
    { key: "void", status: "done" },
  ]);

  const effects = await pool.query<{ key: string; handler: string; attempt: number }>(
    `SELECT t.key, e.handler, e.attempt
     FROM task t
     JOIN task_effects e ON e.task_id = t.id
     WHERE t.workflow_id = $1
     ORDER BY t.key`,
    [created.id],
  );
  expect(effects.rows).toEqual([
    { key: "none", handler: "deliver-none", attempt: 1 },
    { key: "void", handler: "deliver-void", attempt: 1 },
  ]);
  expect(await effectCounts(`${created.id}:void`)).toEqual({ effects: "1", emails: "0" });
  expect(await effectCounts(`${created.id}:none`)).toEqual({ effects: "1", emails: "0" });

  const emails = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM sent_emails`);
  expect(emails.rows[0]?.count).toBe("0");
});

test("a lost completion fence writes no effect", async () => {
  const created = await createWorkflow({
    name: "fence",
    tasks: [{ key: "echo", name: "echo" }],
  });
  const task = await claimTask("worker-a", 30);
  expect(task).not.toBeNull();

  expect(await completeTask(task!.id, "worker-b", task!.attempts)).toBe(false);
  expect(await effectCounts(idempotencyKey(created.id, task!.key))).toEqual({
    effects: "0",
    emails: "0",
  });

  const status = await pool.query<{ status: string }>(`SELECT status FROM task WHERE id = $1`, [
    task!.id,
  ]);
  expect(status.rows[0]?.status).toBe("running");
});

test("a conflicting effect rolls completion back", async () => {
  const created = await createWorkflow({
    name: "conflict",
    tasks: [{ key: "welcome", name: "send-email" }],
  });
  const task = await claimTask("worker-a", 30);
  expect(task).not.toBeNull();
  const key = idempotencyKey(created.id, task!.key);
  const effect = await runHandler(task!, "worker-a");
  expect(await completeTask(task!.id, "worker-a", task!.attempts, effect)).toBe(true);

  await pool.query(
    `UPDATE task
     SET status = 'running',
         locked_by = 'worker-a',
         locked_until = now() + interval '30 seconds'
     WHERE id = $1`,
    [task!.id],
  );

  await expect(completeTask(task!.id, "worker-a", task!.attempts, effect)).rejects.toBeInstanceOf(
    EffectConflictError,
  );

  const status = await pool.query<{ status: string; locked_by: string | null }>(
    `SELECT status, locked_by FROM task WHERE id = $1`,
    [task!.id],
  );
  expect(status.rows[0]).toMatchObject({ status: "running", locked_by: "worker-a" });
  expect(await effectCounts(key)).toEqual({ effects: "1", emails: "1" });
});

test("failure writes no effect", async () => {
  const created = await createWorkflow({
    name: "no-effect",
    tasks: [{ key: "fail", name: "fail" }],
  });

  const failed = await claimTask("worker-1", 30);
  expect(failed?.key).toBe("fail");
  await failTask(failed!.id, "worker-1", failed!.attempts, "fail handler");
  expect(await effectCounts(idempotencyKey(created.id, "fail"))).toEqual({
    effects: "0",
    emails: "0",
  });
});

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 5_000) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

test("an unknown handler fails the attempt", async () => {
  const { id } = await createWorkflow({
    name: "typo",
    tasks: [{ name: "not-a-handler" }],
  });

  await runWorkerLoop({
    workerId: "worker-1",
    exitWhenIdle: true,
    maxTasks: 1,
    leaseSeconds: 30,
  });

  const row = await pool.query<{ status: string; attempts: number }>(
    `SELECT status, attempts FROM task WHERE workflow_id = $1`,
    [id],
  );
  expect(row.rows[0]).toMatchObject({ status: "pending", attempts: 1 });

  const attempt = await pool.query<{ error: string }>(
    `SELECT error FROM task_attempts WHERE task_id = (SELECT id FROM task WHERE workflow_id = $1)`,
    [id],
  );
  expect(attempt.rows[0]?.error).toBe("unknown handler: not-a-handler");
});

test("heartbeat extends the lease while a handler runs past one interval", async () => {
  registerHandler("hold-lease", async (ctx) => {
    await new Promise<void>((resolve, reject) => {
      if (ctx.signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const timer = setTimeout(resolve, 2_000);
      ctx.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  });
  const { id } = await createWorkflow({
    name: "heartbeat",
    tasks: [{ name: "hold-lease", timeoutMs: 5_000 }],
  });
  const shutdown = new AbortController();

  const loop = runWorkerLoop({
    workerId: "worker-1",
    exitWhenIdle: true,
    maxTasks: 1,
    leaseSeconds: 1,
    signal: shutdown.signal,
  });

  try {
    let originalUntil: Date | undefined;
    await waitFor(async () => {
      const row = await pool.query<{ status: string; locked_until: Date | null }>(
        `SELECT status, locked_until FROM task WHERE workflow_id = $1`,
        [id],
      );
      if (row.rows[0]?.status !== "running" || row.rows[0].locked_until === null) return false;
      originalUntil = row.rows[0].locked_until;
      return true;
    });

    await waitFor(async () => {
      const row = await pool.query<{
        status: string;
        extended: boolean;
        original_expired: boolean;
        live: boolean;
      }>(
        `SELECT status,
                locked_until > $2 AS extended,
                now() > $2 AS original_expired,
                locked_until > now() AS live
         FROM task
         WHERE workflow_id = $1`,
        [id, originalUntil],
      );
      const current = row.rows[0];
      return (
        current?.status === "running" &&
        current.extended &&
        current.original_expired &&
        current.live
      );
    });

    await loop;

    const done = await pool.query<{ status: string }>(
      `SELECT status FROM task WHERE workflow_id = $1`,
      [id],
    );
    expect(done.rows[0]?.status).toBe("done");
  } finally {
    shutdown.abort();
    await loop;
  }
});

test("a lost lease aborts the handler and does not complete the task", async () => {
  const { id } = await createWorkflow({
    name: "lease",
    tasks: [{ name: "sleep", timeoutMs: 30_000 }],
  });

  const loop = runWorkerLoop({
    workerId: "worker-1",
    maxTasks: 1,
    leaseSeconds: 1,
  });

  await waitFor(async () => {
    const row = await pool.query<{ status: string }>(
      `SELECT status FROM task WHERE workflow_id = $1`,
      [id],
    );
    return row.rows[0]?.status === "running";
  });

  await pool.query(`UPDATE task SET locked_by = 'other' WHERE workflow_id = $1`, [id]);
  await loop;

  const row = await pool.query<{ status: string; locked_by: string }>(
    `SELECT status, locked_by FROM task WHERE workflow_id = $1`,
    [id],
  );
  expect(row.rows[0]).toMatchObject({ status: "running", locked_by: "other" });
});

test("shutdown releases the current lease", async () => {
  const { id } = await createWorkflow({
    name: "stop",
    tasks: [{ name: "sleep", timeoutMs: 30_000 }],
  });
  const shutdown = new AbortController();

  const loop = runWorkerLoop({
    workerId: "worker-1",
    signal: shutdown.signal,
    leaseSeconds: 30,
  });

  await waitFor(async () => {
    const row = await pool.query<{ status: string }>(
      `SELECT status FROM task WHERE workflow_id = $1`,
      [id],
    );
    return row.rows[0]?.status === "running";
  });

  shutdown.abort();
  await loop;

  const row = await pool.query<{ status: string; locked_by: string | null }>(
    `SELECT status, locked_by FROM task WHERE workflow_id = $1`,
    [id],
  );
  expect(row.rows[0]).toMatchObject({ status: "pending", locked_by: null });

  const attempt = await pool.query<{ outcome: string }>(
    `SELECT outcome FROM task_attempts WHERE task_id = (SELECT id FROM task WHERE workflow_id = $1)`,
    [id],
  );
  expect(attempt.rows[0]?.outcome).toBe("released");
});

test("a custom handler registered before the embed loop runs to completion", async () => {
  registerHandler("ping", async () => {});
  const { id } = await createWorkflow({
    name: "custom",
    tasks: [{ name: "ping" }],
  });

  await runWorkerLoop({ workerId: "worker-1", exitWhenIdle: true, maxTasks: 1, leaseSeconds: 30 });

  const row = await pool.query<{ status: string }>(
    `SELECT status FROM task WHERE workflow_id = $1`,
    [id],
  );
  expect(row.rows[0]?.status).toBe("done");
});

test("a registered handler receives key, input, and attempts", async () => {
  let seen: { key: string; input: unknown; attempts: number } | undefined;
  registerHandler("capture", async (ctx) => {
    seen = { key: ctx.key, input: ctx.input, attempts: ctx.attempts };
  });
  await createWorkflow({
    name: "ctx",
    tasks: [{ key: "deliver", name: "capture", input: { url: "https://example.test" } }],
  });

  await runWorkerLoop({ workerId: "worker-1", exitWhenIdle: true, maxTasks: 1, leaseSeconds: 30 });

  expect(seen).toEqual({
    key: "deliver",
    input: { url: "https://example.test" },
    attempts: 1,
  });
});

test("runAt delays a claim until that time", async () => {
  const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const earlier = new Date(Date.now() - 60 * 1000).toISOString();
  const { id } = await createWorkflow({
    name: "later",
    runAt: later,
    tasks: [
      { key: "soon", name: "echo", runAt: earlier },
      { key: "later", name: "echo" },
    ],
  });

  const times = await pool.query<{ key: string; run_at: Date }>(
    `SELECT key, run_at FROM task WHERE workflow_id = $1`,
    [id],
  );
  const byKey = new Map(times.rows.map((row) => [row.key, row.run_at.toISOString()]));
  expect(byKey.get("later")).toBe(later);
  expect(byKey.get("soon")).toBe(earlier);

  const claimed = await claimTask("worker-1", 30);
  expect(claimed?.key).toBe("soon");
  expect(await claimTask("worker-2", 30)).toBeNull();
});

test("a failed completeTask leaves the task running", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { id } = await createWorkflow({
    name: "complete-down",
    tasks: [{ name: "echo" }],
  });
  vi.spyOn(taskQueries, "completeTask").mockRejectedValueOnce(new Error("db down"));

  await runWorkerLoop({
    workerId: "worker-1",
    exitWhenIdle: true,
    maxTasks: 1,
    leaseSeconds: 30,
  });

  const row = await pool.query<{ status: string }>(
    `SELECT status FROM task WHERE workflow_id = $1`,
    [id],
  );
  expect(row.rows[0]?.status).toBe("running");
});
