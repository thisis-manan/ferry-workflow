# Ferry: Engine review

What the engine does today, where it is wrong, and what would make it stronger. This replaces the build syllabus.

Delivery is at-least-once. The database can hand a task to a new worker after a crash. The process that was already running that task is not always stopped.

## What holds

The scheduler is the solid part.

- `claimTask` is one `UPDATE`. The row it locks is chosen with `FOR UPDATE OF t SKIP LOCKED`, so two workers do not take the same task. A task is eligible only when it is `pending`, `run_at` has passed, and every parent is `done`.
- `completeTask`, `failTask`, and `extendLease` all require `status = 'running'`, the same `locked_by`, and the same `attempts`. A worker that lost the lease cannot mark the task done.
- A failure either sets `run_at` forward with full-jitter backoff or sets the task to `failed` when `attempts` reaches `max_attempts`.
- The reaper sets an expired lease back to `pending`, or to `failed` when the attempts are used up, and records the attempt as `expired`.
- Creating a workflow rejects duplicate keys, self-loops, unknown dependencies, cycles, and more than 100 tasks. An optional `runAt` (ISO-8601 with an offset) is stored as `run_at`. A task `runAt` overrides the workflow time. Omitted means `now()`. Optional task `input` must be a JSON object of at most 64 KiB; omitted stores `{}`. Optional task `maxAttempts` is an integer from 1 to 50; omitted stores 3. A failed parent fails its pending descendants inside `refreshWorkflowStatus`, in the same transaction as the task write that caused it.
- `GET /workflows/:id` returns workflow and task status, including `max_attempts`, without `input`. `GET /tasks/:id` returns one task including `input` and `max_attempts`. The worker passes `key`, `input`, and `attempts` to the handler.
- A lost lease aborts the handler. That worker does not call `completeTask` or `failTask`, and it does not claim another task until the handler settles. A heartbeat query that throws is the same path.
- While a handler runs, the heartbeat extends `locked_until`. Set the lease greater than the longest task `timeoutMs`, or rely on that heartbeat so a handler still inside `timeoutMs` is not reclaimed when the original lease would have expired. The default worker reads `LEASE_SECONDS`. `runWorkerLoop` uses the `leaseSeconds` option.
- A timeout aborts the handler and fails the attempt only after the handler settles. If the handler returns after the deadline, the attempt is still failed.
- `SIGINT` and `SIGTERM` stop new claims, abort the current handler, and release the lease when this worker still owns the attempt (`outcome = 'released'`). A handler that ignores abort and returns is still released, not completed.
- `send-email` rejects when `ctx.signal` is already aborted.
- `registerHandler` adds or replaces a handler on the worker map. Built-in names stay registered. An unknown handler name fails the attempt. It does not run as `echo`. Embedding programs import `registerHandler` and `runWorkerLoop` from `src/worker/embed.ts`. Importing `src/worker/index.ts` starts the default worker process.
- Admin routes require `Authorization: Bearer $API_TOKEN`. `GET /health` does not. `GET /dead-letter` pages with `limit` (default 50, max 100) and `offset`. `POST /dead-letter/:id/retry` rejects with `parent_not_done` when a parent is not `done` and is not part of the same retry.
- Completing a task writes one `task_effects` row in the same transaction as `status = 'done'`, fenced by `locked_by` and `attempts`. The key is `workflowId:taskKey`. A fence miss writes nothing. A conflicting insert rolls the completion back.
- `send-email` and `chaos-email` return the email. `completeTask` inserts `sent_emails` in that same transaction. Handlers do not write the row themselves.
- A handler may return `void` or `{ kind: "none" }`. Completion still writes one `task_effects` row and writes no `sent_emails` row. That is the success path for a delivery POST. Ferry does not add a webhook effect table. The subscriber must treat `eventId` as the idempotency key.
- Claim, completion, failure, and expiry record `task_attempts` in the same statement as the task update.
- A failed `claimTask`, `completeTask`, `failTask`, `releaseLease`, or `requeueExpired` is logged and the loop continues. A failed `completeTask` leaves the lease in place for the reaper. The worker and the reaper close the pool when the loop ends. `SIGINT` and `SIGTERM` abort the reaper sleep, so shutdown does not wait out `REAPER_POLL_MS`.

## Limitations

### A handler that ignores abort can still overlap a reclaim

The worker waits for the handler promise and will not complete a row it no longer owns. The reaper does not. After `locked_until`, another worker can claim the task while the first handler is still running. `sleep`, `chaos-email`, and `send-email` observe abort. `echo` does not. After abort, a handler that returns anyway is not completed: timeout fails the attempt, shutdown releases the lease, and a lost lease writes nothing. The overlap can still run work the handler does outside that transaction. A handler that never settles still blocks that worker.

### Handler execution is still at-least-once

A crash after the handler returns and before `completeTask` runs the handler again. The effect row is what stays unique. A handler that calls an external API still needs its own idempotency for that call.

### The API is a shared admin token

`API_TOKEN` is one bearer secret for every admin route. There are no users, roles, or per-request audit. `GET /health` is open. The built-in handler map includes `fail`, `sleep`, and `chaos-email`.

### The product surface is smaller than the schema

There is no cancel, pause, or priority. Primary keys are `bigserial`, and the API turns them into JavaScript numbers, which stop being exact past 2^53.

### Throughput and chaos are local runs

`pnpm bench` creates 2000 one-task `echo` workflows and runs them with 1, 4, and 8 worker processes. On this machine (darwin arm64, 10 CPUs, Postgres in Docker on localhost) one run measured 245.7, 491.4, and 565.0 tasks/sec. Those numbers include worker process start. They are not a crash test.

`pnpm chaos` leaves `max_attempts` at the default of 3, kills workers, and treats `done` and `failed` as terminal. A passing run requires at least one workflow that retried and finished, and at least one task in dead letter with no email row. Four local runs passed, including seeds 1, 2, and 42.

Dead letter is `task.status = 'failed'` plus the two routes. There is no separate table. A manual retry does not reset `attempts`. A task that used up its budget gets `max_attempts = attempts + 3` so `UNIQUE (task_id, attempt)` still holds. Create may set a different `maxAttempts`; that exhausted task still gets three more attempts. A descendant that failed only because its parent failed keeps its `max_attempts`.

## Possible improvements

The stretch list is still open: task priorities, OpenTelemetry, Prometheus metrics, and autoscaling workers on queue depth. None of those fix the limitations above.
