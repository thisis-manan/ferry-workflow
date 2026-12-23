import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { createApp } from "../../src/api/app.js";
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

test("GET /tasks/:id returns the task including input", async () => {
  const post = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({
      name: "demo",
      tasks: [{ key: "deliver", name: "echo", input: { eventId: "evt_1" }, maxAttempts: 8 }],
    }),
  });
  const { id: workflowId } = (await post.json()) as { id: number };
  const stored = await pool.query<{ id: string }>(
    `SELECT id FROM task WHERE workflow_id = $1`,
    [workflowId],
  );
  const taskId = Number(stored.rows[0]?.id);

  const res = await fetch(`${baseUrl}/tasks/${taskId}`, { headers: authHeaders() });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    id: taskId,
    workflow_id: workflowId,
    key: "deliver",
    name: "echo",
    status: "pending",
    attempts: 0,
    max_attempts: 8,
    input: { eventId: "evt_1" },
  });
});

test("GET /tasks/:id returns omitted input as {}", async () => {
  const post = await fetch(`${baseUrl}/workflows`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify({ name: "demo", tasks: [{ name: "echo" }] }),
  });
  const { id: workflowId } = (await post.json()) as { id: number };
  const stored = await pool.query<{ id: string }>(
    `SELECT id FROM task WHERE workflow_id = $1`,
    [workflowId],
  );

  const res = await fetch(`${baseUrl}/tasks/${stored.rows[0]?.id}`, { headers: authHeaders() });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ input: {}, max_attempts: 3 });
});

test("GET /tasks/:id returns 404 for unknown id", async () => {
  const res = await fetch(`${baseUrl}/tasks/99999`, { headers: authHeaders() });
  expect(res.status).toBe(404);
});

test("GET /tasks/:id returns 400 for a non-numeric id", async () => {
  const res = await fetch(`${baseUrl}/tasks/abc`, { headers: authHeaders() });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "invalid_id" });
});
