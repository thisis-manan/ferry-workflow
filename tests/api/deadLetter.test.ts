import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { createApp } from "../../src/api/app.js";
import { pool } from "../../src/db/pool.js";
import { claimTask, failTask } from "../../src/db/queries/tasks.js";
import { authHeaders } from "../helpers/api.js";
import { resetDatabase } from "../helpers/db.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must be set (vitest uses TEST_DATABASE_URL)");
  }
  server = createApp().listen(0);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://localhost:${port}`;
});

afterEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  server.close();
  await pool.end();
});

async function exhaust(taskKey: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const task = await claimTask("worker", 30);
    expect(task?.key).toBe(taskKey);
    await failTask(task!.id, "worker", task!.attempts, "fail handler");
    await pool.query(`UPDATE task SET run_at = now() WHERE id = $1`, [task!.id]);
  }
}

test("GET /dead-letter lists failed tasks and retry puts them back", async () => {
  const created = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "blocked",
      tasks: [
        { key: "A", name: "fail" },
        { key: "B", name: "echo", dependsOn: ["A"] },
      ],
    }),
  });
  const { id: workflowId } = (await created.json()) as { id: number };

  await exhaust("A");

  const listed = await fetch(`${baseUrl}/dead-letter`, { headers: authHeaders() });
  expect(listed.status).toBe(200);
  const body = (await listed.json()) as {
    tasks: { id: number; key: string; lastError: string | null }[];
  };
  expect(body.tasks.map((task) => task.key).sort()).toEqual(["A", "B"]);
  expect(body.tasks.find((task) => task.key === "A")?.lastError).toBe("fail handler");

  const parent = body.tasks.find((task) => task.key === "A");
  const retried = await fetch(`${baseUrl}/dead-letter/${parent?.id}/retry`, {
    method: "POST",
    headers: authHeaders(),
  });
  expect(retried.status).toBe(200);

  const tasks = await pool.query<{ key: string; status: string; attempts: number }>(
    `SELECT key, status, attempts FROM task WHERE workflow_id = $1 ORDER BY key`,
    [workflowId],
  );
  expect(tasks.rows).toEqual([
    { key: "A", status: "pending", attempts: 3 },
    { key: "B", status: "pending", attempts: 0 },
  ]);

  const workflow = await pool.query<{ status: string }>(
    `SELECT status FROM workflows WHERE id = $1`,
    [workflowId],
  );
  expect(workflow.rows[0]?.status).toBe("pending");

  const granted = await pool.query<{ key: string; attempts: number; max_attempts: number }>(
    `SELECT key, attempts, max_attempts FROM task WHERE workflow_id = $1 ORDER BY key`,
    [workflowId],
  );
  expect(granted.rows).toEqual([
    { key: "A", attempts: 3, max_attempts: 6 },
    { key: "B", attempts: 0, max_attempts: 3 },
  ]);
});

test("dead-letter retry grants three more attempts after a custom budget", async () => {
  const created = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "custom-budget",
      tasks: [{ key: "A", name: "fail", maxAttempts: 8 }],
    }),
  });
  expect(created.status).toBe(201);
  const { id: workflowId } = (await created.json()) as { id: number };

  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const task = await claimTask("worker", 30);
    expect(task?.key).toBe("A");
    await failTask(task!.id, "worker", task!.attempts, "fail handler");
    await pool.query(`UPDATE task SET run_at = now() WHERE id = $1`, [task!.id]);
  }

  const listed = await fetch(`${baseUrl}/dead-letter`, { headers: authHeaders() });
  const body = (await listed.json()) as { tasks: { id: number; key: string }[] };
  const parent = body.tasks.find((task) => task.key === "A");
  const retried = await fetch(`${baseUrl}/dead-letter/${parent?.id}/retry`, {
    method: "POST",
    headers: authHeaders(),
  });
  expect(retried.status).toBe(200);

  const afterRetry = await pool.query<{ status: string; attempts: number; max_attempts: number }>(
    `SELECT status, attempts, max_attempts FROM task WHERE workflow_id = $1`,
    [workflowId],
  );
  expect(afterRetry.rows[0]).toEqual({ status: "pending", attempts: 8, max_attempts: 11 });

  for (let attempt = 9; attempt <= 11; attempt += 1) {
    const task = await claimTask("worker", 30);
    expect(task?.attempts).toBe(attempt);
    await failTask(task!.id, "worker", task!.attempts, "fail handler");
    await pool.query(`UPDATE task SET run_at = now() WHERE id = $1`, [task!.id]);
  }

  const exhausted = await pool.query<{ status: string; attempts: number; max_attempts: number }>(
    `SELECT status, attempts, max_attempts FROM task WHERE workflow_id = $1`,
    [workflowId],
  );
  expect(exhausted.rows[0]).toEqual({ status: "failed", attempts: 11, max_attempts: 11 });
});

test("dead-letter retry keeps a never-run child maxAttempts", async () => {
  const created = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "child-budget",
      tasks: [
        { key: "A", name: "fail" },
        { key: "B", name: "echo", dependsOn: ["A"], maxAttempts: 8 },
      ],
    }),
  });
  expect(created.status).toBe(201);
  const { id: workflowId } = (await created.json()) as { id: number };
  await exhaust("A");

  const listed = await fetch(`${baseUrl}/dead-letter`, { headers: authHeaders() });
  const body = (await listed.json()) as { tasks: { id: number; key: string }[] };
  const parent = body.tasks.find((task) => task.key === "A");
  const retried = await fetch(`${baseUrl}/dead-letter/${parent?.id}/retry`, {
    method: "POST",
    headers: authHeaders(),
  });
  expect(retried.status).toBe(200);

  const tasks = await pool.query<{
    key: string;
    status: string;
    attempts: number;
    max_attempts: number;
  }>(
    `SELECT key, status, attempts, max_attempts FROM task WHERE workflow_id = $1 ORDER BY key`,
    [workflowId],
  );
  expect(tasks.rows).toEqual([
    { key: "A", status: "pending", attempts: 3, max_attempts: 6 },
    { key: "B", status: "pending", attempts: 0, max_attempts: 8 },
  ]);
});

test("retrying a failed child of a failed parent is rejected", async () => {
  const created = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "blocked",
      tasks: [
        { key: "A", name: "fail" },
        { key: "B", name: "echo", dependsOn: ["A"] },
      ],
    }),
  });
  const { id: workflowId } = (await created.json()) as { id: number };
  await exhaust("A");

  const listed = await fetch(`${baseUrl}/dead-letter`, { headers: authHeaders() });
  const body = (await listed.json()) as { tasks: { id: number; key: string }[] };
  const child = body.tasks.find((task) => task.key === "B");
  const retried = await fetch(`${baseUrl}/dead-letter/${child?.id}/retry`, {
    method: "POST",
    headers: authHeaders(),
  });
  expect(retried.status).toBe(409);
  expect(await retried.json()).toEqual({ error: "parent_not_done" });

  const tasks = await pool.query<{ key: string; status: string }>(
    `SELECT key, status FROM task WHERE workflow_id = $1 ORDER BY key`,
    [workflowId],
  );
  expect(tasks.rows).toEqual([
    { key: "A", status: "failed" },
    { key: "B", status: "failed" },
  ]);
});

test("retrying a missing or live task is rejected", async () => {
  const missing = await fetch(`${baseUrl}/dead-letter/99999/retry`, {
    method: "POST",
    headers: authHeaders(),
  });
  expect(missing.status).toBe(404);

  const created = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({ name: "live", tasks: [{ name: "echo" }] }),
  });
  const { id } = (await created.json()) as { id: number };
  const task = await pool.query<{ id: string }>(
    `SELECT id FROM task WHERE workflow_id = $1`,
    [id],
  );
  const live = await fetch(`${baseUrl}/dead-letter/${task.rows[0]?.id}/retry`, {
    method: "POST",
    headers: authHeaders(),
  });
  expect(live.status).toBe(409);
});

test("GET /dead-letter pages failed tasks", async () => {
  for (const name of ["one", "two", "three"]) {
    const created = await fetch(`${baseUrl}/workflows`, {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify({ name, tasks: [{ name: "fail" }] }),
    });
    expect(created.status).toBe(201);
  }
  await pool.query(`UPDATE task SET status = 'failed'`);

  const first = await fetch(`${baseUrl}/dead-letter?limit=2`, { headers: authHeaders() });
  expect(first.status).toBe(200);
  const page = (await first.json()) as { tasks: { key: string }[]; limit: number; offset: number };
  expect(page).toMatchObject({ limit: 2, offset: 0 });
  expect(page.tasks).toHaveLength(2);

  const second = await fetch(`${baseUrl}/dead-letter?limit=2&offset=2`, { headers: authHeaders() });
  const rest = (await second.json()) as { tasks: { key: string }[] };
  expect(rest.tasks).toHaveLength(1);

  const bad = await fetch(`${baseUrl}/dead-letter?limit=0`, { headers: authHeaders() });
  expect(bad.status).toBe(400);
});
