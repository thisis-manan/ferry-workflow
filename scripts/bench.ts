// Enqueue echo tasks, run them with 1, 4 and 8 workers, report tasks/sec.
import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pool } from "../src/db/pool.js";
import { createWorkflow } from "../src/db/queries/workflows.js";

const root = path.join(import.meta.dirname, "..");
const tsxDir = path.join(
  root,
  "node_modules/.pnpm",
  readdirSync(path.join(root, "node_modules/.pnpm")).find((name) => name.startsWith("tsx@")) ?? "",
  "node_modules/tsx",
);
const tsxLoader = path.join(tsxDir, "dist/loader.mjs");

const taskCount = positive("BENCH_TASKS", 2000);
const workerCounts = parseWorkerCounts(process.env.BENCH_WORKERS ?? "1,4,8");
const timeoutMs = positive("BENCH_TIMEOUT_MS", 60_000);
const runId = `${Date.now()}`;

const children = new Set<ChildProcess>();

function positive(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return value;
}

function parseWorkerCounts(raw: string): number[] {
  const counts = raw.split(",").map((part) => Number(part.trim()));
  if (counts.length === 0 || counts.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw new Error("BENCH_WORKERS must be a comma-separated list of positive integers");
  }
  return counts;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startProcess(script: string, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, ["--import", tsxLoader, path.join(root, script)], {
    cwd: root,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  children.add(child);
  child.stderr?.on("data", (chunk: Buffer) => {
    const line = chunk.toString().trim();
    if (line) console.error(line);
  });
  child.on("exit", () => {
    children.delete(child);
  });
  child.on("error", (err) => {
    console.error(`failed to start ${script}`, err);
  });
  return child;
}

async function stopChildren(): Promise<void> {
  for (const child of children) child.kill("SIGTERM");
  const deadline = Date.now() + 2_000;
  while (children.size > 0 && Date.now() < deadline) await sleep(50);
  for (const child of children) child.kill("SIGKILL");
  const killDeadline = Date.now() + 1_000;
  while (children.size > 0 && Date.now() < killDeadline) await sleep(50);
}

async function deleteBenchWorkflows(): Promise<void> {
  await pool.query(
    `DELETE FROM task
     WHERE workflow_id IN (SELECT id FROM workflows WHERE name LIKE 'bench-%')`,
  );
  await pool.query(`DELETE FROM workflows WHERE name LIKE 'bench-%'`);
}

async function busyOutsideBench(): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM task
     WHERE status IN ('pending', 'running')`,
  );
  return Number(rows[0]?.count ?? 0);
}

async function enqueue(batch: string): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < taskCount; i += 1) {
    const created = await createWorkflow({
      name: `bench-${runId}-${batch}-${i}`,
      tasks: [{ key: "echo", name: "echo" }],
    });
    ids.push(created.id);
  }
  return ids;
}

async function doneCount(ids: number[]): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM task
     WHERE workflow_id = ANY($1::bigint[]) AND status = 'done'`,
    [ids],
  );
  return Number(rows[0]?.count ?? 0);
}

async function statusCounts(ids: number[]): Promise<string> {
  const { rows } = await pool.query<{ status: string; count: string }>(
    `SELECT status, count(*)::text AS count
     FROM task
     WHERE workflow_id = ANY($1::bigint[])
     GROUP BY status
     ORDER BY status`,
    [ids],
  );
  return rows.map((row) => `${row.status}=${row.count}`).join(" ");
}

function tasksPerSecond(done: number, elapsedMs: number): number {
  if (elapsedMs <= 0) throw new Error("elapsed time must be positive");
  return (done * 1000) / elapsedMs;
}

async function runOnce(workers: number): Promise<{ done: number; elapsedMs: number; rate: number }> {
  const ids = await enqueue(String(workers));
  startProcess("src/reaper/index.ts", process.env);
  for (let i = 0; i < workers; i += 1) {
    startProcess("src/worker/index.ts", {
      ...process.env,
      WORKER_ID: `bench-${runId}-${workers}-${i}`,
    });
  }

  const started = Date.now();
  const deadline = started + timeoutMs;
  let done = 0;
  while (Date.now() < deadline) {
    done = await doneCount(ids);
    if (done === taskCount) break;
    await sleep(25);
  }
  const elapsedMs = Date.now() - started;
  await stopChildren();

  if (done !== taskCount) {
    throw new Error(
      `workers=${workers} finished ${done}/${taskCount} in ${elapsedMs}ms (${await statusCounts(ids)})`,
    );
  }

  return { done, elapsedMs, rate: tasksPerSecond(done, elapsedMs) };
}

async function main(): Promise<void> {
  await deleteBenchWorkflows();
  const busy = await busyOutsideBench();
  if (busy > 0) {
    throw new Error(
      `${busy} pending or running tasks are already in the database; finish or clear them before benching`,
    );
  }

  console.log(
    `bench echo tasks=${taskCount} workers=${workerCounts.join(",")} host=${os.platform()} ${os.arch()} cpus=${os.cpus().length}`,
  );

  for (const workers of workerCounts) {
    const result = await runOnce(workers);
    console.log(
      `workers ${workers}  done ${result.done}  ${(result.elapsedMs / 1000).toFixed(2)}s  ${result.rate.toFixed(1)} tasks/sec`,
    );
    await deleteBenchWorkflows();
  }
}

main()
  .catch(async (err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await stopChildren();
    await deleteBenchWorkflows().catch(() => undefined);
    await pool.end().catch(() => undefined);
  });
