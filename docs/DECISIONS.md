# Design decisions

Short record of choices already in the code. Known gaps are in [REVIEW.md](REVIEW.md), not here.

### 001: Postgres is the queue

- **Decision:** Workers claim with one `UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1)`. There is no Redis, SQS, or in-process queue.
- **Alternatives:** A broker, or `SELECT` then `UPDATE` in two statements.
- **Why:** The row lock is the claim. A second statement would let two workers take the same task. The partial index `task_pending_run_at_idx` keeps that select on pending rows.

### 002: `bigserial` ids, text statuses

- **Decision:** Primary keys are `bigserial`. Status columns are `text` with a `CHECK`. The driver returns bigints as strings; query code turns them into numbers.
- **Alternatives:** UUIDs. A Postgres enum for status.
- **Why:** Serial keys are enough for one database and stay ordered for the claim index. A `CHECK` constraint can grow in a later migration without an enum rewrite.

### 003: Dependencies are an edge table

- **Decision:** A task has a client `key`, unique per workflow. Edges live in `task_dependencies`. A task can be claimed only when every parent is `done`.
- **Alternatives:** A `depends_on text[]` column. Claiming any child whose parent is merely not `failed`.
- **Why:** Edges can be indexed from both sides. "Parent is done" is the rule that makes a DAG a workflow instead of a bag of jobs.

### 004: Fencing is `locked_by` plus `attempts`

- **Decision:** `completeTask`, `failTask`, and `extendLease` update a row only when it is `running`, `locked_by` is this worker, and `attempts` is the attempt that worker claimed. The lease duration defaults to 30 seconds. The default worker process reads `LEASE_SECONDS`. `runWorkerLoop` uses the `leaseSeconds` option. The heartbeat runs at about one third of that and extends `locked_until` while the handler runs. Set the lease greater than the longest task `timeoutMs`, or rely on that heartbeat. EventRelay delivery tasks set `timeoutMs` to the HTTP timeout. A failed heartbeat aborts the handler, and that worker does not complete or fail the row. `SIGINT` / `SIGTERM` abort the current handler and, if this worker still owns the attempt, set the task back to `pending` with outcome `released`. A handler that ignores abort and returns is still released, not completed. Task completion, attempt outcome, descendant failure, and workflow status commit in one transaction.
- **Alternatives:** A lease timestamp alone. A generation token in a separate column.
- **Why:** `attempts` already increments on claim, so it is a fence. A worker whose lease expired cannot complete a task that someone else has reclaimed.

### 005: Time comes from the database

- **Decision:** `locked_until` and attempt timestamps use `now()` in SQL. The initial `run_at` does too, unless create sets it. Eligibility still compares `run_at` to `now()`.
- **Alternatives:** The worker's clock.
- **Why:** Workers can disagree about the time. Eligibility and expiry have to use one clock.

### 006: Retries use full jitter, then dead-letter as a status

- **Decision:** Backoff is uniform between 0 and `min(60s, 500ms * 2^(attempt-1))`. When `attempts` reaches `max_attempts` (default 3), the task becomes `failed`. There is no dead-letter table. `GET /dead-letter` lists `failed` tasks, 50 per page by default. A manual retry of a task that used up its budget sets `max_attempts = attempts + 3` and does not reset `attempts`. That grant stays three more attempts even when create set a different `maxAttempts`. A descendant that failed only because its parent failed keeps its `max_attempts`.
- **Alternatives:** Equal jitter or decorrelated jitter. A separate dead-letter table. Resetting `attempts` to 0 on retry.
- **Why:** Full jitter spreads retries after a shared outage. `task_attempts` is unique on `(task_id, attempt)`, so the attempt counter cannot go backwards.

### 007: Delivery is at-least-once

- **Decision:** A crash after the handler returns and before `completeTask` runs the handler again. Completion writes one `task_effects` row keyed by `workflowId:taskKey` in the same transaction as `status = 'done'`. `send-email` and `chaos-email` return the email; `completeTask` inserts `sent_emails` on that transaction too. A handler may return `void` or `{ kind: "none" }`; that still writes `task_effects` and writes no `sent_emails` row. A successful webhook POST uses that path. Ferry does not add a `sent_webhooks` table. The subscriber must treat `eventId` as the idempotency key. A conflicting insert rolls the completion back. Failure and lease release write no effect row.
- **Alternatives:** Exactly-once execution. Handlers writing their own side effect before completion. `ON CONFLICT DO NOTHING` that still marks the task done. A webhook-specific effect kind.
- **Why:** The scheduler can guarantee a single owner of a row, not a single execution of user code. Recording the effect with completion is what makes a retry safe for the database write. An external call still needs its own idempotency.

### 008: One database, three processes

- **Decision:** API, worker, and reaper are separate processes and share `src/db/queries`. Compose can run many workers. One reaper is enough.
- **Alternatives:** Claim logic inside the API process. A leader election for the reaper.
- **Why:** Workers scale by adding processes. The API does not need to be up for tasks to finish. Requeue of an expired lease is safe to repeat.

### 009: One bearer token for the API

- **Decision:** Admin routes require `Authorization: Bearer $API_TOKEN`. `GET /health` does not. A workflow may contain at most 100 tasks. Dead-letter listing is paged.
- **Alternatives:** No auth. Reverse-proxy-only auth. Per-user accounts.
- **Why:** The process should not start as an open admin port. One shared secret is enough until Ferry is embedded in another program.

### 010: A failed query does not exit the worker or reaper

- **Decision:** `claimTask` and `requeueExpired` errors are logged and the loop polls again. `completeTask`, `failTask`, and `releaseLease` errors after the handler settles are logged and that worker keeps claiming. A failed `completeTask` does not call `failTask`; the lease stays until the reaper requeues it. `SIGINT` / `SIGTERM` abort the reaper sleep. Both processes call `pool.end()` when the loop ends.
- **Alternatives:** Let the query rejection crash the process and rely on a supervisor to restart it. Leave the reaper blocked in `setTimeout` until `REAPER_POLL_MS` elapses.
- **Why:** A Postgres blip should not drop a worker that can claim on the next poll. Shutdown should not sit through the rest of the reaper interval. The row stays leased until it expires, and the reaper can requeue it.

### 011: The application registers handlers

- **Decision:** `registerHandler(name, handler)` adds or replaces a name on the worker map. Built-ins (`echo`, `fail`, `sleep`, `send-email`, `chaos-email`) are registered when the worker module loads. An unknown name fails the attempt.
- **Alternatives:** A fixed map. Loading handler code from the database or from an HTTP body.
- **Why:** An embedding program needs its own task functions without editing Ferry. The function still runs in the worker process. The API does not accept handler code.

### 012: Create can set the first `run_at`

- **Decision:** Create accepts an optional `runAt`, an ISO-8601 timestamp with an offset. A task may set its own, and that value wins. Otherwise every task uses the workflow time. Omitted means `now()` in SQL.
- **Alternatives:** Always `now()`. A delay in seconds added on the API clock.
- **Why:** `run_at` already gates the claim. The caller names an absolute instant. The database clock decides when that instant has passed.

### 013: Task input is opaque JSON

- **Decision:** Create may attach a JSON object to each task. Omitted or empty stores `{}`. Non-objects and serialized input over 64 KiB are rejected. The worker passes `key`, `input`, and `attempts` on the handler context. `GET /tasks/:id` returns that input. `GET /workflows/:id` does not. Ferry does not validate EventRelay's delivery schema.
- **Alternatives:** Encode job data in `workflow.name`. Validate a delivery schema in Ferry.
- **Why:** A delivery handler needs URL, event id, and payload on the claimed task. Ferry stays a generic engine; EventRelay owns the payload shape.

### 014: Embed from a module that does not start the loop

- **Decision:** Embedding programs import `registerHandler`, `getHandler`, `runWorkerLoop`, handler types, and `pool` from `src/worker/embed.ts` (`ferry/worker` after build). `src/worker/index.ts` remains the default process entry and still starts the loop on import. Built-in handlers stay registered when the embed module loads.
- **Alternatives:** Import `worker/index.ts` and hope it does not claim. A second package for the library surface.
- **Why:** EventRelay needs its own worker process with its own handlers. Starting the default loop on import would claim tasks before those handlers were registered.

### 015: Create can set the retry budget

- **Decision:** Create accepts optional `maxAttempts` on each task: an integer from 1 to 50. Omitted uses 3. `GET /workflows/:id` and `GET /tasks/:id` return `max_attempts`. Dead-letter retry of a task that used up its budget still sets `max_attempts = attempts + 3` and does not reset `attempts`. A descendant that failed only because its parent failed keeps the `max_attempts` it was created with. There is no separate grant column.
- **Alternatives:** A workflow-level budget only. Resetting `attempts` on retry. Applying `attempts + 3` to every retried descendant, including one that never ran.
- **Why:** Some tasks need more than three tries. `task_attempts` stays unique on `(task_id, attempt)`, so the attempt counter cannot go backwards. A never-run child still has its create budget; rewriting that budget to 3 would discard `maxAttempts`.
