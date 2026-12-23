# Architecture and scaling

Ferry is a **Postgres-backed workflow scheduler**. The database is the source of truth for what is runnable; worker processes are stateless apart from the lease they hold.

## Components

| Process | Role |
| -------- | ----- |
| **API** | Create workflows, read workflow and task status, dead-letter admin |
| **Worker** | Claim one task, run handler, complete or fail |
| **Reaper** | Re-queue tasks whose `locked_until` expired |
| **Postgres** | Queues rows, stores DAG edges, attempt history |

```text
Clients ──▶ API ──▶ PostgreSQL
                    ▲
     Worker 1..N ───┤  FOR UPDATE SKIP LOCKED
                    │
              Reaper├── expires leases
```

## Claim path (why it scales read/write)

Workers do not poll with blind `SELECT`. They run a single `UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1)` so:

- Many workers can claim in parallel without blocking each other on unrelated rows.
- A task is claimed only when `pending`, `run_at <= now()`, and every parent is `done`.

Partial index `task_pending_run_at_idx` on `(run_at, id) WHERE status = 'pending'` keeps the inner select cheap as the table grows.

## Horizontal scaling

| Knob | Guidance |
|------|----------|
| **Workers** | Add processes or Compose replicas (`--scale worker=N`). No shared in-memory queue. |
| **API** | Stateless; scale behind a load balancer when reads/writes warrant it. |
| **Postgres** | Primary bottleneck at high worker counts: connection count, row lock churn on hot queues, disk I/O on `task` and `task_attempts`. |
| **Reaper** | One per database is enough; multiple reapers are safe (idempotent requeue) but redundant. |

Rough expectation: tens of workers on a single small Postgres instance is fine for portfolio loads; hundreds needs connection pooling (PgBouncer), tuning `max_connections`, and measuring claim latency.

## Delivery semantics

- **At-least-once** task delivery: a crash after the handler returns but before `completeTask` can rerun the handler.
- **Fencing** on `locked_by` + `attempts` prevents a stale worker from committing completion.
- Completion records one `task_effects` row, and the email demo row when the handler returns one, in that same fenced transaction.
- A handler that returns `void` or `{ kind: "none" }` still writes that `task_effects` row (`workflowId:taskKey`) and does not write `sent_emails`. A successful webhook POST uses that path. Ferry does not keep a webhook table. The subscriber must treat `eventId` as the idempotency key, because HTTP delivery stays at-least-once.

A handler that ignores `AbortSignal` can still overlap the worker that reclaims the row. After abort, a return from that handler is not treated as success. The database effect is written only by the worker that still owns the lease. That limit is in [REVIEW.md](REVIEW.md).

A failed claim, completion write, or requeue is logged and that process keeps polling. `SIGINT` and `SIGTERM` stop both loops. The reaper sleep ends on that signal instead of waiting out `REAPER_POLL_MS`.

Create accepts an optional `runAt`. A task `runAt` overrides it. Create also accepts optional task `maxAttempts` (1 to 50); omitted uses 3. `GET /workflows/:id` and `GET /tasks/:id` return `max_attempts`. The worker resolves a task name with `getHandler`. `registerHandler` adds a name before the claim loop starts. An embedding program imports `registerHandler`, `getHandler`, and `runWorkerLoop` from `src/worker/embed.ts`, not from `src/worker/index.ts`.

## Lease and task timeout

The lease is how long a claim stays owned without a successful heartbeat. The default lease and the default task `timeoutMs` are both 30 seconds. While the handler runs, the worker heartbeats at about one third of the lease and extends `locked_until`.

The default worker process reads `LEASE_SECONDS`. `runWorkerLoop` uses the `leaseSeconds` option and does not read that env var. Set the lease greater than the longest task `timeoutMs`, or rely on heartbeat to keep the lease alive for the whole handler. A 30 second webhook POST needs one of those two, or the reaper can reclaim the row while `fetch` is still in flight. EventRelay delivery tasks should set `timeoutMs` to the HTTP timeout (Svix uses 30 seconds). A failed heartbeat is treated as a lost lease: that worker does not complete or fail the row.

## Configuration

| Env | Default | Purpose |
| ----- | -------- | ------- |
| `DATABASE_URL` | required | Postgres connection |
| `API_TOKEN` | required (API process) | Bearer token for admin routes |
| `LEASE_SECONDS` | `30` | Lease for the default worker process. Set greater than the longest `timeoutMs`, or rely on heartbeat. Embedders pass `leaseSeconds`. |
| `REAPER_POLL_MS` | `1000` | Reaper loop interval |
| `WORKER_ID` | random UUID | Fencing identity |

## Layout (repository)

```text
src/
  api/       HTTP routes and app wiring
  core/      Pure logic (DAG, backoff, validation) — no I/O
  db/        Pool and SQL queries
  worker/    Claim loop, handlers, heartbeats
  reaper/    Expired lease recovery
migrations/  Schema, applied in order
tests/       Real-Postgres integration and API tests
```

This split keeps orchestration SQL in `db/queries` and business rules in `core/` so workers and API share one implementation.

## Related patterns (not forks)

Ferry implements the same **Postgres queue** ideas used in pg-boss, Graphile Worker, and many “SKIP LOCKED job queue” articles. It is not affiliated with other GitHub projects also named “Ferry”.