# Ferry work remaining for EventRelay

EventRelay is a webhook delivery product: ingest an event, sign it, POST it to a subscriber, retry on failure, and replay from dead letter. Ferry is the execution plane for that loop. This document is the remaining **Ferry** work so EventRelay can treat Ferry as a real runtime instead of a demo queue.

Read [ARCHITECTURE.md](ARCHITECTURE.md) and [REVIEW.md](REVIEW.md) before implementing any item. Claim, lease, fencing, and at-least-once delivery stay as they are. Do not move HMAC, endpoint registries, or the EventRelay console into this repo.

This plan is Ferry-only. EventRelay is not done when these items ship. Signing, 2xx rules, SSRF checks, and endpoint disable stay in EventRelay (see Out of scope).

## Boundary

| Owner | Responsibility |
| ----- | -------------- |
| **Ferry** | Durable tasks, DAG order, leases, retries, dead letter, handler execution, attempt history |
| **EventRelay** | Apps, API keys, endpoints, ingest, HMAC, routing, console, subscriber docs |

Ferry stays a generic workflow engine. EventRelay is a client of the HTTP API and an embedding program that calls `registerHandler` before the claim loop.

A delivery handler may still load EventRelay rows by `workflowId`. Task `input` removes the need to encode that lookup in `workflow.name`. Either pattern is valid. Prefer `input` for URL, event id, and payload. Prefer EventRelay's own store for signing secrets so Ferry's task table is not the secret vault.

Idempotency keys on Ferry create are global. EventRelay must namespace them, for example `appId:eventId:endpointId`.

## What Ferry already covers

These pieces are enough for a one-endpoint demo. They are not enough for a full EventRelay.

- `POST /workflows` creates a DAG (max 100 tasks, cycle checks, optional `runAt` and `timeoutMs`)
- Workers claim with `FOR UPDATE SKIP LOCKED`, hold a lease, heartbeat, and fence completion with `locked_by` + `attempts`
- Failures retry with full-jitter backoff, then become `failed`
- `GET /dead-letter` and `POST /dead-letter/:id/retry` (`max_attempts = attempts + 3`)
- `registerHandler` for a custom `deliver-webhook`
- `GET /workflows/:id` returns workflow and task status (`max_attempts` is stored, not returned)
- `ctx.signal` aborts on timeout, lost lease, and shutdown
- Completion writes `task_effects` in the same transaction as `status = 'done'`
- `{ kind: "none" }` and `void` already complete a task without writing `sent_emails`

Default lease and default task timeout are both 30 seconds ([ARCHITECTURE.md](ARCHITECTURE.md), [src/core/states.ts](../src/core/states.ts)). A 30 second webhook POST needs `LEASE_SECONDS` greater than that task's `timeoutMs`, or heartbeats must keep extending the lease during `fetch`.

## Gaps that block a full product

| Gap | Why EventRelay needs it |
| --- | ----------------------- |
| No task `input` | Delivery needs URL, event id, payload, and metadata on the task |
| Handler context has no `key`, `input`, or `attempts` | The worker cannot tell which endpoint task it claimed, or which try this is |
| `express.json()` has no explicit limit | Large creates with `input` will fail or truncate at the default body cap |
| `max_attempts` cannot be set on create | Webhook retries last hours, not three tries |
| Backoff caps at 60 seconds and full jitter can be 0 | Subscriber outages last longer than a minute; a 10 hour cap must not retry immediately |
| Handler cannot set delay or fail permanently | `Retry-After` and abort-delivery responses need a Ferry path |
| Attempt rows exist, API does not return them | Console timeline needs outcome, error, and timestamps |
| No handler result JSON | HTTP status and latency have nowhere to live in Ferry |
| Dead letter is one global list | Operators need failures for one workflow or name prefix |
| No workflow list | EventRelay can store Ferry ids; list is still useful for operators |
| Create is not idempotent | A retried EventRelay ingest can enqueue two workflows |
| No cancel | Disabling an endpoint cannot stop pending deliveries |
| Worker `index.ts` starts the loop on import | EventRelay cannot embed by importing the default process entry |
| Docker worker runs builtins only | EventRelay needs its own worker image |
| JSON ids are numbers | `bigserial` stops being exact in JS past 2^53 |
| 100-task cap | Fan-out to more than 100 endpoints fails create |
| Reaper sets `run_at = now()` | Crash recovery retries immediately, with no backoff |

## Implementation rules

- One numbered migration per schema change. Do not edit applied files under `migrations/`.
- Claim, complete, fail, and lease extend stay fenced with `locked_by` and `attempts`.
- Time still comes from Postgres `now()`.
- New behavior gets a real-Postgres test under `tests/`.
- Keep `src/core` free of I/O. SQL stays in `src/db/queries`. HTTP stays in `src/api`.
- Existing clients keep working: omitted new fields use today's defaults (`max_attempts = 3`, backoff 500ms / 60s cap, full jitter, no input).
- Do not accept handler source over HTTP.
- Do not add `deliver-webhook`, HMAC, or webhook tables to Ferry.
- Update unit tests that construct `TaskContext` when the context gains fields ([tests/unit/handlers.test.ts](../tests/unit/handlers.test.ts)).

Suggested migration numbers start at `011_`. Use the next free number if the tree has moved.

### Locked decisions

These were open in the first draft. Implement them this way unless a later decision replaces them.

| Topic | Choice |
| ----- | ------ |
| Dead-letter replay grant | Keep `max_attempts = attempts + 3`. Do not reset `attempts`. |
| Default jitter | Keep **full** jitter for omitted fields so current tests stay valid. |
| EventRelay jitter | Create may set `backoffJitter: "equal"` so delay is uniform between half the exponential and the exponential. EventRelay should use equal jitter. |
| Failure result | Handler throws `TaskError` with optional `result`, `retryAfterMs`, and `permanent`. A plain `Error` still fails with message only. |
| Success result | Handler may return `{ kind }` as today, or `{ effect?, result? }`. If the value has `kind`, treat it as today's effect. |
| Idempotency | Header `Idempotency-Key` only. Store SHA-256 of the canonical create body. Same key + same hash returns the original id. Same key + different hash returns 409. |
| Name lookup | `GET /workflows?name=` is a list. Names are not unique. Do not add `/workflows/by-name/:name`. |
| Workflow GET payload | `GET /workflows/:id` stays a status summary and does **not** include `input`. `GET /tasks/:id` returns one task including `input`. |
| Cancel of a running task | Heartbeat (or the same lease query) reads cancel state and aborts `ctx.signal`. |
| Permanent fail | `TaskError.permanent` sets `failed` even if attempts remain. Dead letter lists it. |
| Retry delay override | `TaskError.retryAfterMs` sets `run_at` if the task is still retryable. Cap at the task `backoff_cap_ms` or 7 days, whichever the decision record names; start with 7 days. |

---

## Phase 1 — Make a delivery task runnable

These items unblock `deliver-webhook` without EventRelay encoding job data in the workflow name.

### 1.1 Task input and handler context

**Goal:** Create can attach a JSON object to each task. The worker passes `key`, `input`, and `attempts` to the handler.

**Schema:** `migrations/011_task_input.sql`

```sql
ALTER TABLE task
  ADD COLUMN input jsonb NOT NULL DEFAULT '{}'::jsonb;
```

**Create body:** optional `input` on each task. Reject non-objects. Cap serialized size at 64 KiB per task. Empty or omitted means `{}`.

**HTTP body limit:** set `express.json({ limit })` in [src/api/app.ts](../src/api/app.ts) high enough for 100 tasks × 64 KiB plus envelope (start at 8 MiB). Reject oversize with 413 or 400. The current `express.json()` default is too small for this plan.

**Claim:** `RETURNING` includes `input` and `attempts` (attempts already returned). `ClaimedTask` carries `input`.

**Handler context:**

```ts
export type TaskContext = {
  taskId: number;
  workflowId: number;
  workerId: string;
  key: string;
  input: unknown;
  attempts: number;
  idempotencyKey: string;
  signal: AbortSignal;
};
```

Claim already returns `key`; [src/worker/worker.ts](../src/worker/worker.ts) currently drops it.

**API read:**

- `GET /workflows/:id` adds `maxAttempts` on each task when 2.1 lands; it does not add `input`
- Add `GET /tasks/:id` for one task, including `input`, status, attempts, and later result fields
- Mount `/tasks` on the app; validate ids like dead-letter retry

**Files:** `src/api/app.ts`, `src/core/schemas.ts`, `src/core/dag.ts`, `src/db/queries/workflows.ts`, `src/db/queries/tasks.ts`, `src/worker/handlers.ts`, `src/worker/worker.ts`, new `src/api/routes/tasks.ts`.

**Tests:**

- POST with `input` round-trips on `GET /tasks/:id`
- Omitted `input` stores `{}`
- Non-object `input` returns 400
- Oversized `input` returns 400
- Create body over the JSON limit is rejected
- A registered handler receives `ctx.key`, `ctx.input`, and `ctx.attempts`
- Existing handler unit tests still pass after context fields are added

**Decision to record:** Ferry stores opaque JSON. It does not validate EventRelay's delivery schema.

### 1.2 Worker embed path

**Goal:** An EventRelay worker process can register handlers and start the same loop Ferry uses.

**Today:** [src/worker/index.ts](../src/worker/index.ts) starts the loop on import. [docker-compose.yml](../docker-compose.yml) runs that file. [package.json](../package.json) has no `exports`.

**Work:**

- Export `registerHandler`, `getHandler`, `runWorkerLoop`, and handler types from a stable module path that does **not** start the loop
- Document: import handlers and the loop; call `registerHandler("deliver-webhook", handler)` before `runWorkerLoop`
- Do **not** import `src/worker/index.ts` from EventRelay
- Keep builtins registered so existing demos still run
- Add a README snippet and, when EventRelay exists, a Compose service with its own worker command
- Do not add a second queue

**Tests:** existing `tests/unit/handlers.test.ts` plus one integration test that a custom handler runs when registered before the loop.

**Out of scope:** loading handler code from the database or from the create body.

### 1.3 Delivery-shaped completion effect

**Goal:** Document that a successful webhook POST completes without pretending to be email.

**Today:** `TaskEffect` is `{ kind: "none" } | { kind: "email"; recipient: string }`. Completion always writes `task_effects`. Email also writes `sent_emails`. `void` becomes `{ kind: "none" }`.

**Work:**

- Keep `task_effects` as the unique completion record (`workflowId:taskKey`)
- Document that `{ kind: "none" }` after a successful POST is already valid
- Do not add a `sent_webhooks` table to Ferry
- Document that the subscriber must treat `eventId` as the idempotency key; Ferry cannot make HTTP exactly-once
- Attempt `result` JSON is item 2.4, not a new effect kind

**Tests:** custom handler returns `void` or `{ kind: "none" }`, task becomes `done`, one `task_effects` row exists, no `sent_emails` row.

This item is documentation plus a regression test. It is not a schema change.

### 1.4 Lease and timeout guidance

**Goal:** A delivery POST is not killed by lease expiry while it is still inside `timeoutMs`.

**Work:**

- Document in ARCHITECTURE.md: set `LEASE_SECONDS` greater than the longest task `timeoutMs`, or rely on heartbeat to extend during the handler
- EventRelay delivery tasks should set `timeoutMs` to the HTTP timeout (Svix uses 30 seconds)
- Add a Ferry test or doc check that heartbeat still extends during a handler that lasts longer than one heartbeat interval

No schema change.

---

## Phase 2 — Webhook-grade retries and visibility

### 2.1 Per-task retry budget

**Goal:** Create can set `maxAttempts`. Default stays 3.

**Schema:** column already exists (`migrations/008_task_max_attempts.sql`). GET workflow does not return it today.

**Create body:** optional `maxAttempts`, integer, minimum 1, maximum 50. Omitted uses 3.

**Read path:** `GET /workflows/:id` and `GET /tasks/:id` include `maxAttempts`.

**Dead-letter retry:** keep `attempts` monotonic. Keep `max_attempts = attempts + 3`. Record that in DECISIONS.md. Do not invent a separate grant column.

**Tests:**

- Create with `maxAttempts: 8` stores 8 and GET returns 8
- Task fails until attempts reach 8, then `failed`
- Invalid `maxAttempts` returns 400
- Dead-letter retry still grants three more attempts

### 2.2 Configurable backoff and jitter

**Goal:** EventRelay can wait minutes or hours between tries. Defaults stay 500ms base, 60s cap, and full jitter.

**Schema:** `migrations/012_task_backoff.sql` (number as available)

```sql
ALTER TABLE task
  ADD COLUMN backoff_base_ms integer NOT NULL DEFAULT 500
    CHECK (backoff_base_ms > 0),
  ADD COLUMN backoff_cap_ms integer NOT NULL DEFAULT 60000
    CHECK (backoff_cap_ms >= backoff_base_ms),
  ADD COLUMN backoff_jitter text NOT NULL DEFAULT 'full'
    CHECK (backoff_jitter IN ('full', 'equal'));
```

**Create body:** optional `backoffBaseMs`, `backoffCapMs`, and `backoffJitter` on the workflow or on each task. Task value wins. Cap the cap at 24 hours so a typo cannot park a task for years. The retry **window** is attempt count times delays, not the cap alone.

**Core:** `backoffMs` takes base, cap, jitter, and `random`. Full jitter stays `0 .. exp`. Equal jitter is `exp/2 .. exp`.

**failTask:** load the task's base, cap, and jitter when computing `run_at`. Today delay is computed from module constants before the update.

**Reaper:** `requeueExpired` currently sets `run_at = now()`. After this item, a requeued pending task should use the same backoff as `failTask`, so crash recovery does not stampede a subscriber. If attempts are exhausted, keep `failed`.

**Tests:**

- Unit: custom cap is respected; equal jitter is never below half the exponential; full jitter can still be zero
- Integration: a failed task with `backoffCapMs: 1000` becomes claimable within that window
- Omitted fields keep 500 / 60000 / full
- Reaper requeue of a retryable task does not set `run_at` to now when backoff applies

**Decision to record:** Default remains full jitter. Equal jitter is opt-in. EventRelay uses equal jitter. A 24 hour cap is a single-delay limit, not a match for Stripe's multi-day window.

### 2.3 Handler-controlled delay and permanent failure

**Goal:** A delivery handler can honor `Retry-After` and can stop retrying a hopeless endpoint.

**Work:**

```ts
export class TaskError extends Error {
  result?: unknown;
  retryAfterMs?: number;
  permanent?: boolean;
}
```

- Plain `Error` keeps today's path: backoff, retry until `max_attempts`
- `retryAfterMs` sets the next `run_at` when the task is still retryable; ignore it when `permanent` is true or attempts are exhausted
- `permanent: true` sets `failed` immediately
- Cap `retryAfterMs` at 7 days
- Still fence with `locked_by` and `attempts`

**Tests:**

- `retryAfterMs: 200` delays the next claim
- `permanent: true` dead-letters on the first failure
- A plain throw still retries with backoff

**Decision to record:** Ferry does not parse HTTP. The handler decides delay and permanence.

### 2.4 Attempt history API

**Goal:** EventRelay can render a delivery timeline from Ferry.

**Today:** `task_attempts` stores `attempt`, `worker_id`, `started_at`, `finished_at`, `outcome`, `error`. Outcomes include `succeeded`, `failed`, `expired`, `released`.

**API:** `GET /tasks/:id/attempts` returns the attempt list in order. Validate `:id` the same way as dead-letter retry (`invalid_id`, `not_found`).

**Tests:** after a fail-then-succeed run, GET attempts returns both rows with outcomes and error text.

### 2.5 Handler result on the attempt

**Goal:** Store HTTP status, duration, and a truncated response on the attempt that ran.

**Schema:** `migrations/013_attempt_result.sql`

```sql
ALTER TABLE task_attempts
  ADD COLUMN result jsonb;
```

**Success:** handler returns today's effect, or `{ effect?, result? }`. Compatibility: a value with `kind` is today's effect.

**Failure:** `TaskError.result` is stored with `error`. A plain `Error` stores message only.

**Write path:** `completeTask` / `failTask` persist `result` on the open attempt row, still fenced.

**Size:** cap stored result at 8 KiB. Truncate response bodies in the handler before return; Ferry enforces the cap.

**Tests:** success stores result; `TaskError` stores error and result; fence miss writes nothing; oversized result is rejected or truncated as the decision record says (prefer reject on complete so the bug is visible).

EventRelay may still write its own `attempts` table. Ferry result storage is the execution log.

---

## Phase 3 — Operator APIs EventRelay will call

### 3.1 Dead-letter filters

**Goal:** List failed tasks for one workflow or name prefix.

**API:** `GET /dead-letter?workflowId=&namePrefix=&limit=&offset=`

- Keep current paging rules
- `workflowId` must be a positive integer
- `namePrefix` matches `workflows.name` with a bound prefix, not string-concatenated SQL
- Cancelled tasks are not `failed` and must not appear here

**Tests:** two workflows, one failed task each; filter returns only the matching row.

### 3.2 Workflow list

**Goal:** Operators can find work without treating EventRelay as the only index.

**API:** `GET /workflows?name=&namePrefix=&status=&limit=&offset=`

- Register `GET /` on the workflows router **before** `GET /:id`
- `name` is an exact match and may return many rows; names are not unique
- Return id, name, status, created_at
- Do not return tasks or `input` on the list route
- Do not add `/workflows/by-name/:name`

**Index:** `CREATE INDEX workflows_name_idx ON workflows (name);` Prefix search may need `text_pattern_ops`.

**Tests:** create two names; list returns the right ids; `GET /workflows/:id` still works.

EventRelay should still store `ferryWorkflowId` on its delivery row. List is for operators, not the hot path.

### 3.3 Idempotent workflow create

**Goal:** EventRelay can retry `POST /workflows` after a timeout without enqueueing a second delivery.

**Schema:** `migrations/014_workflow_idempotency.sql`

```sql
ALTER TABLE workflows
  ADD COLUMN idempotency_key text,
  ADD COLUMN create_body_sha256 text;

CREATE UNIQUE INDEX workflows_idempotency_key_uidx
  ON workflows (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
```

**API:** optional header `Idempotency-Key`. Hash the canonical JSON body (stable key order). First insert returns 201 `{ id }`. Same key and same hash returns 200 `{ id }`. Same key and different hash returns 409. Omitted header keeps today's create.

**Tests:** two POSTs with the same key and body create one workflow; conflicting body returns 409; omitted key still allows duplicate names.

### 3.4 Cancel a workflow

**Goal:** Pending and running deliveries can be stopped when an endpoint is disabled or an event is voided.

**Semantics:**

- `POST /workflows/:id/cancel`
- Add status `cancelled` on `task` and `workflows` CHECK constraints
- Pending tasks become `cancelled`
- Running tasks: persist cancel; heartbeat sees it and aborts `ctx.signal`; if the handler returns anyway, do not mark `done`
- Already `done` tasks stay `done`
- Workflow status becomes `cancelled` when no task is still `pending` or `running` and at least one task was cancelled
- Claim stays `status = 'pending'` only
- `refreshWorkflowStatus` must treat `cancelled` as terminal and must not rewrite cancelled tasks to `failed`
- Reaper must not requeue `cancelled` rows
- Dead letter lists only `failed`
- Dead-letter retry of a cancelled task returns 409

**Files that change:** task/workflow CHECKs, `claimTask`, `completeTask`, `failTask`, `releaseLease`, `requeueExpired`, `refreshWorkflowStatus`, `retryDeadTask`, heartbeat, worker stop reasons, GET workflow.

**Tests:** cancel before claim leaves no runnable task; cancel during a `sleep` handler aborts and does not complete; GET shows `cancelled`; dead letter does not list it.

This is the largest Phase 3 item. Do it after input, retries, and attempts.

---

## Phase 4 — Scale and identity

### 4.1 String ids in JSON

**Goal:** API responses use decimal strings for workflow and task ids.

**Work:** stop `Number(row.id)` at the HTTP boundary. Accept both string and number on input during a transition if needed. Update API tests in the same PR.

**Risk:** every API test asserts numeric ids today.

### 4.2 Task cap

**Goal:** Fan-out can exceed 100 endpoints.

**Work:** raise `MAX_TASKS_PER_WORKFLOW` or make it configurable. Keep a hard ceiling (for example 1000). Revisit create transaction size, JSON body limit, and GET payload size.

**Tests:** create at the new cap succeeds; cap + 1 returns 400.

### 4.3 Fan-out shape (documentation, not a schema change)

EventRelay should enqueue **independent** `deliver-webhook` tasks, one per endpoint, with no shared parent that can fail. A failed parent currently fails pending descendants. Document that in ARCHITECTURE.md when input lands.

---

## Phase 5 — Later, not required to deliver webhooks

| Item | Notes |
| ---- | ----- |
| Completion callback | Ferry POSTs EventRelay when a workflow reaches a terminal status. Polling is enough until then. |
| Prometheus metrics | Queue depth, claim latency, fail rate. REVIEW.md already lists this. |
| Priority | Claim order is `run_at, id`. Webhooks can live without priority. |
| Pause | Cancel covers the EventRelay disable path. |
| OpenTelemetry | Useful after the operator APIs exist. |

Do not start Phase 5 before Phases 1–3.

---

## Out of scope for Ferry

Leave these in EventRelay:

- Application and API key management
- Endpoint CRUD and secret rotation
- `POST /v1/events` ingest
- HMAC signing; fresh signature timestamp on each attempt; stable event id across retries
- Treat only HTTP 2xx as success; treat 3xx as failure; do not follow redirects blindly
- SSRF checks and URL allowlists for subscriber endpoints
- Sign the exact raw body that is sent
- Event type routing
- Per-endpoint rate limits and auto-disable
- React console
- Redis, Nginx, Grafana
- Namespace Ferry `Idempotency-Key` values per app

Leave these as known Ferry limits (REVIEW.md). Do not "fix" them as part of this plan unless a later task names them:

- A handler that ignores abort can overlap a reclaim
- Handler execution is at-least-once
- Shared `API_TOKEN` on the Ferry admin API

`deliver-webhook` must pass `ctx.signal` into `fetch` and set a timeout. That is EventRelay handler work, plus a Ferry test that a custom handler sees abort.

---

## Order of work

Implement in this order. Each step is one focused change.

1. Task `input` + `ctx.key` + `ctx.input` + `ctx.attempts` + JSON body limit + `GET /tasks/:id`
2. Document and test the embed path (do not import `worker/index.ts`)
3. Document lease vs `timeoutMs`
4. Document `{ kind: "none" }` completion
5. Per-task `maxAttempts` on create and GET
6. Per-task backoff base, cap, equal jitter, and reaper backoff
7. `TaskError` delay and permanent fail
8. `GET /tasks/:id/attempts`
9. Attempt `result` JSON
10. Dead-letter filters
11. Workflow list
12. Idempotent create
13. Cancel + `cancelled` status
14. String ids
15. Higher task cap

Phase 1 (steps 1–4) is the minimum for a clean EventRelay handler. Phase 2 (steps 5–9) is the minimum for a believable retry console. Phase 3 (steps 10–13) is the minimum for operators. Phase 4 is scale hygiene.

## Definition of done

Ferry is ready for a full EventRelay **runtime** when all of the following hold. EventRelay itself still needs ingest, signing, and a console.

1. Create accepts `input`, `maxAttempts`, and backoff fields; task GET returns them.
2. A registered `deliver-webhook` handler receives `key`, `input`, `attempts`, and `signal`.
3. Create bodies with task input fit in the configured JSON limit.
4. A forced handler failure retries with the task's backoff and lands in dead letter after `maxAttempts`.
5. Equal jitter never schedules a near-zero delay at a long cap; default full jitter is unchanged.
6. A handler can request a retry delay or a permanent failure.
7. Attempt history is readable over HTTP, including error text and result JSON.
8. Dead letter can be filtered to one workflow.
9. A repeated create with the same idempotency key and body does not enqueue a second workflow.
10. Cancel stops pending work and does not mark a cancelled run `done`.
11. `LEASE_SECONDS` and delivery `timeoutMs` are documented so a 30s POST is not lost to lease expiry.
12. `pnpm test`, `pnpm typecheck`, and `pnpm lint` pass.
13. DECISIONS.md records each new choice. REVIEW.md still lists the at-least-once and abort-overlap limits.
14. README or ARCHITECTURE.md shows the EventRelay embed sequence: create workflow with input → custom worker runs `deliver-webhook` → poll workflow and attempts → retry dead letter.

## Suggested EventRelay handler contract

This is the consumer shape Ferry should support after Phase 1 and 2.3. It is not Ferry code.

```ts
registerHandler("deliver-webhook", async (ctx) => {
  const input = ctx.input as {
    url: string;
    eventId: string;
    body: unknown;
    headers?: Record<string, string>;
  };
  const res = await fetch(input.url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      "x-eventrelay-id": input.eventId,
      ...input.headers,
    },
    body: JSON.stringify(input.body),
    signal: ctx.signal,
  });
  if (res.status < 200 || res.status > 299) {
    const retryAfter = res.headers.get("retry-after");
    throw new TaskError(`HTTP ${res.status} for ${input.url}`, {
      result: { status: res.status },
      retryAfterMs: retryAfter && /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : undefined,
    });
  }
  return { result: { status: res.status } };
});
```

Signing stays in EventRelay: load the secret from EventRelay's database inside the handler and sign `eventId`, a fresh timestamp, and the raw body. Do not put the secret in `task.input`.

`TaskError` is a Ferry export after item 2.3. Until then the handler throws a plain `Error`.

## Checks for each implementing change

```bash
pnpm db:up
pnpm migrate:test
pnpm test
pnpm typecheck
pnpm lint
```
