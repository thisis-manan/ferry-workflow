import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { createWorkflow } from "../../src/db/queries/workflows.js";
import { pool } from "../../src/db/pool.js";
import { resetDatabase } from "../helpers/db.js";

vi.mock("../../src/worker/handlers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/worker/handlers.js")>();
  return {
    ...actual,
    getHandler(taskName: string) {
      if (taskName === "ignore-abort") {
        return async () => {
          await new Promise((resolve) => setTimeout(resolve, 400));
        };
      }
      return actual.getHandler(taskName);
    },
  };
});

const { runWorkerLoop } = await import("../../src/worker/worker.js");

beforeAll(() => {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must be set (vitest uses TEST_DATABASE_URL)");
  }
});

afterEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await pool.end();
});

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 5_000) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

test("shutdown releases a handler that ignores abort and returns", async () => {
  const { id } = await createWorkflow({
    name: "ignore",
    tasks: [{ name: "ignore-abort", timeoutMs: 30_000 }],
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

  const effects = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM task_effects`,
  );
  expect(effects.rows[0]?.count).toBe("0");
});
