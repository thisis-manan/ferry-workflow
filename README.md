# Ferry

[![CI](https://github.com/thisis-manan/ferry-workflow/actions/workflows/ci.yml/badge.svg)](https://github.com/thisis-manan/ferry-workflow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Postgres-backed workflow engine: DAG definitions, `FOR UPDATE SKIP LOCKED` claiming, leases, retries, and dead-letter admin.

Delivery is **at-least-once**. The scheduler fences completions with `locked_by` and `attempts`. See [docs/REVIEW.md](docs/REVIEW.md) for known limitations and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for scaling and layout.

> **Note:** Implements the common Postgres job-queue pattern (similar in spirit to pg-boss and SKIP LOCKED writeups). Not affiliated with other open-source projects named “Ferry” on GitHub.

## Quick start

Requires Node 22+, pnpm, and Docker.

```bash
cp .env.example .env
pnpm install
pnpm db:up        # Postgres on localhost:5433 (+ ferry_test)
pnpm migrate
pnpm migrate:test
pnpm dev:api      # http://localhost:3000 — GET /health (no token)
pnpm dev:worker   # second terminal
pnpm dev:reaper   # third terminal
pnpm test
```

Full stack in Docker:

```bash
docker compose up -d --build --scale worker=4
curl -s http://localhost:3000/health
```

## Embed a worker

Import the embed module. It registers the built-in handlers and leaves the claim loop stopped until `runWorkerLoop` is called. Register custom handlers first. `src/worker/index.ts` is the default process entry: importing it starts that loop. `DATABASE_URL` must be set before the embed module loads.

```ts
import { pool, registerHandler, runWorkerLoop } from "./src/worker/embed.js";

registerHandler("deliver", async (ctx) => {
  // ctx.key, ctx.input, ctx.attempts, ctx.signal
});

const shutdown = new AbortController();
process.on("SIGINT", () => shutdown.abort());
process.on("SIGTERM", () => shutdown.abort());

const leaseSeconds = Number(process.env.LEASE_SECONDS);

try {
  await runWorkerLoop({
    workerId: process.env.WORKER_ID ?? "embed-1",
    signal: shutdown.signal,
    leaseSeconds: Number.isFinite(leaseSeconds) && leaseSeconds > 0 ? leaseSeconds : undefined,
  });
} finally {
  await pool.end();
}
```

`runWorkerLoop` does not read `LEASE_SECONDS`. Pass `leaseSeconds` yourself. Set it greater than the longest task `timeoutMs`, or rely on heartbeat to extend the lease during the handler. Delivery tasks should set `timeoutMs` to the HTTP timeout.

Run that file with `tsx`. After `tsc`, the same exports are available as `ferry/worker`.

## Documentation

| Doc | Contents |
| ----- | ---------- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, scaling, repo layout |
| [docs/REVIEW.md](docs/REVIEW.md) | What holds, gaps, roadmap |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Choices already in the code |
| [docs/EVENTRELAY.md](docs/EVENTRELAY.md) | Remaining Ferry work for EventRelay |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Dev setup and PR expectations |

## Features

- Workflow DAG (create via API, cycle detection, 100-task cap, optional `runAt`)
- Handlers added with `registerHandler` (built-ins stay registered)
- Task claim with `SKIP LOCKED`, leases, heartbeats, reaper
- Retries with jittered backoff; paged dead-letter list and manual retry
- Bearer token on admin routes (`API_TOKEN`)
- Task attempt history; per-task timeouts
- Idempotency recorded with completion; demo email effect
- Docker Compose (API, workers, reaper, Postgres)

## Repository layout

```text
.github/           CI, issue and PR templates
src/
  api/             HTTP API
  core/            DAG, backoff, validation (no I/O)
  db/              Pool and SQL
  worker/          Claim loop and handlers
  reaper/          Expired lease recovery
migrations/        Numbered SQL migrations
tests/             API, unit, integration (real Postgres)
docs/              Architecture, review, decisions
scripts/           migrate, chaos, bench
```

## License

MIT — see [LICENSE](LICENSE).