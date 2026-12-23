import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { createApp } from "../../src/api/app.js";
import { MAX_TASK_INPUT_BYTES, MAX_TASKS_PER_WORKFLOW } from "../../src/core/states.js";
import { pool } from "../../src/db/pool.js";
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

test("POST /workflows creates workflow and tasks in one transaction", async () => {
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "demo",
      tasks: [{ name: "a" }, { name: "b" }],
    }),
  });

  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: number };
  expect(id).toBeGreaterThan(0);

  const tasks = await pool.query<{ name: string; workflow_id: number; status: string }>(
    `SELECT name, workflow_id, status FROM task WHERE workflow_id = $1 ORDER BY id`,
    [id],
  );
  expect(tasks.rows).toHaveLength(2);
  expect(tasks.rows.map((r) => r.name)).toEqual(["a", "b"]);
  expect(tasks.rows.every((r) => r.status === "pending")).toBe(true);
});

test("POST /workflows returns 400 for invalid body", async () => {
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({ name: "demo", tasks: [] }),
  });
  expect(res.status).toBe(400);
});

test("POST /workflows returns 400 when tasks form a cycle", async () => {
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "cycle",
      tasks: [
        { key: "A", name: "echo", dependsOn: ["B"] },
        { key: "B", name: "echo", dependsOn: ["A"] },
      ],
    }),
  });
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string };
  expect(body.error).toBe("invalid_workflow");
});

test("POST /workflows returns 400 when the task list is over the cap", async () => {
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "too-big",
      tasks: Array.from({ length: MAX_TASKS_PER_WORKFLOW + 1 }, (_, i) => ({ name: `t${i}` })),
    }),
  });
  expect(res.status).toBe(400);
});

test("POST /workflows stores runAt and rejects a timestamp without an offset", async () => {
  const runAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "later",
      runAt,
      tasks: [{ name: "a" }],
    }),
  });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: number };

  const stored = await pool.query<{ run_at: Date }>(
    `SELECT run_at FROM task WHERE workflow_id = $1`,
    [id],
  );
  expect(stored.rows[0]?.run_at.toISOString()).toBe(runAt);

  const bad = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "later",
      runAt: "2026-12-22T03:00:00",
      tasks: [{ name: "a" }],
    }),
  });
  expect(bad.status).toBe(400);
});

test("POST /workflows stores task input and omitted input as {}", async () => {
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "payload",
      tasks: [
        { key: "with", name: "echo", input: { url: "https://example.test", n: 1 } },
        { key: "without", name: "echo" },
      ],
    }),
  });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: number };

  const stored = await pool.query<{ key: string; input: unknown }>(
    `SELECT key, input FROM task WHERE workflow_id = $1 ORDER BY key`,
    [id],
  );
  expect(stored.rows).toEqual([
    { key: "with", input: { url: "https://example.test", n: 1 } },
    { key: "without", input: {} },
  ]);
});

test("POST /workflows rejects non-object and oversized input", async () => {
  const notObject = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "bad-input",
      tasks: [{ name: "echo", input: ["nope"] }],
    }),
  });
  expect(notObject.status).toBe(400);

  const oversized = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "big-input",
      tasks: [{ name: "echo", input: { blob: "x".repeat(MAX_TASK_INPUT_BYTES) } }],
    }),
  });
  expect(oversized.status).toBe(400);
});

test("POST /workflows stores maxAttempts and omitted maxAttempts as 3", async () => {
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "retries",
      tasks: [
        { key: "eight", name: "fail", maxAttempts: 8 },
        { key: "default", name: "fail" },
      ],
    }),
  });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: number };

  const stored = await pool.query<{ key: string; max_attempts: number }>(
    `SELECT key, max_attempts FROM task WHERE workflow_id = $1 ORDER BY key`,
    [id],
  );
  expect(stored.rows).toEqual([
    { key: "default", max_attempts: 3 },
    { key: "eight", max_attempts: 8 },
  ]);
});

test("POST /workflows accepts maxAttempts bounds 1 and 50", async () => {
  for (const maxAttempts of [1, 50]) {
    const res = await fetch(`${baseUrl}/workflows`, {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify({
        name: "bound-retries",
        tasks: [{ name: "fail", maxAttempts }],
      }),
    });
    expect(res.status).toBe(201);
  }
});

test("POST /workflows returns 400 for invalid maxAttempts", async () => {
  for (const maxAttempts of [0, 51, 1.5, "8", -1, null]) {
    const res = await fetch(`${baseUrl}/workflows`, {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify({
        name: "bad-retries",
        tasks: [{ name: "fail", maxAttempts }],
      }),
    });
    expect(res.status).toBe(400);
  }
});

test("POST /workflows rejects a body over the JSON limit", async () => {
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: `{"name":"huge","pad":"${"x".repeat(8 * 1024 * 1024)}"}`,
  });
  expect(res.status).toBe(413);
});

test("POST /workflows returns 401 without a token", async () => {
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "demo", tasks: [{ name: "a" }] }),
  });
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ error: "unauthorized" });
});