import type pg from "pg";

export type TaskEffect =
  | { kind: "none" }
  | { kind: "email"; recipient: string };

export class EffectConflictError extends Error {
  constructor(key: string) {
    super(`effect already recorded for ${key}`);
    this.name = "EffectConflictError";
  }
}

// The key stays the same across retries and re-claims of one task.
export function idempotencyKey(workflowId: number, taskKey: string): string {
  return `${workflowId}:${taskKey}`;
}

export function normalizeEffect(effect: TaskEffect | void): TaskEffect {
  return effect ?? { kind: "none" };
}

export async function recordTaskEffect(
  client: pg.PoolClient,
  key: string,
  taskId: number,
  attempt: number,
  handler: string,
): Promise<void> {
  try {
    await client.query(
      `INSERT INTO task_effects (idempotency_key, task_id, attempt, handler)
       VALUES ($1, $2, $3, $4)`,
      [key, taskId, attempt, handler],
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new EffectConflictError(key);
    throw err;
  }
}

export async function recordSentEmail(
  client: pg.PoolClient,
  key: string,
  taskId: number,
  recipient: string,
): Promise<void> {
  try {
    await client.query(
      `INSERT INTO sent_emails (idempotency_key, task_id, recipient)
       VALUES ($1, $2, $3)`,
      [key, taskId, recipient],
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw new EffectConflictError(key);
    throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "23505";
}
