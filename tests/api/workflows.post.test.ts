import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { createApp } from "../../src/api/app.js";
import { MAX_TASKS_PER_WORKFLOW } from "../../src/core/states.js";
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

test("POST /workflows returns 401 without a token", async () => {
  const res = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "demo", tasks: [{ name: "a" }] }),
  });
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ error: "unauthorized" });
});