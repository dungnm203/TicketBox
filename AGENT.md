# AGENT RULES — Ticketbox (PostgreSQL Concurrency, Scaling & CAP)

## 1. Mission & Non-Negotiable System Invariants

This repository is a standalone backend- and database-focused **Ticketbox** project engineered to implement, benchmark, and verify correctness under **race conditions**, **horizontal scaling**, and **CAP theorem trade-offs**, accompanied by a minimal web UI for booking demos and chaos/load diagnostics.

Every design and code change MUST uphold these invariants:

1. **Zero Overselling (Hard Consistency):** For any numbered seat (`event_seat`), at most **1** active hold OR **1** confirmed booking may exist at any moment. For any general-admission tier (`ticket_tier`), `ticket_tier_sold_qty + ticket_tier_held_qty <= ticket_tier_capacity` MUST always hold — enforced at the **PostgreSQL database layer**, never in application memory alone.
2. **Strict Idempotency on Mutations:** Hold creation, checkout confirmation, payment webhook ingestion, and cancellation MUST require and persist an `Idempotency-Key` (uniquely constrained in PostgreSQL). Duplicate requests MUST return the original result and NEVER double-allocate or double-charge.
3. **Atomic State Machines:** Seat (`available -> held -> sold`, `held -> available`) and Order (`pending -> confirmed | expired | cancelled`, `confirmed -> refunded`) transitions MUST be enforced atomically in SQL (`WHERE current_status = $expected`) and recorded in audit logs.
4. **Explicit CP vs AP Boundaries:**
   - **CP paths** (seat hold, hold release, checkout/confirm, payment webhook, ticket issuance, read-your-writes order lookup) MUST hit **PostgreSQL Primary (`prismaPrimary()`)**, use strict concurrency control, and **fail closed** (`503` / `409`) during partition or primary outage.
   - **AP paths** (event catalog, event detail, approximate seat-map availability, waiting-room status, dashboard aggregates) MAY read from **Read Replicas** or **Redis cache** with bounded staleness, and MUST **degrade gracefully** when Redis or replicas lag/disconnect.
5. **Stateless API Instances:** No business lock, hold timer, rate-limit counter, or user session state may live exclusively in Node.js process memory. All API nodes behind the load balancer MUST be interchangeable.

---

## 2. General Engineering Rules

1. Follow the monorepo and bounded-context architecture; do not cross module boundaries directly (communicate through exported application services, `@ticketbox/contracts`, or outbox events).
2. Use TypeScript `strict` mode; do not use `any` unless explicitly justified with an inline comment.
3. Do not introduce new dependencies without documenting the reason and trade-offs.
4. Keep HTTP controllers thin; concurrency orchestration, lock ordering, retry policies, and business rules belong in `application` and `domain` layers.
5. Treat SQL files in `database/migrations/` as the single source of truth for schema changes; keep Prisma schema strictly synchronized.
6. Use descriptive, domain-specific field names (e.g. `booking_order_status`, `seat_hold_expires_at` — not bare `status` or `expires_at`).
7. Validate all external inputs (body, params, query, headers including `Idempotency-Key`) at the API boundary; enforce authentication and authorization on backend.
8. Never hardcode secrets, tokens, passwords, or infrastructure IPs.
9. Write or update unit, database integrity, concurrency race, and load/chaos tests for every change affecting inventory, booking, payment, replication, or caching flows.
10. Update OpenAPI contracts (`docs/api/openapi.json`) and ADRs (`docs/adr/`) for locking strategy, CAP behavior, schema, or breaking API changes.
11. Run `lint`, `typecheck`, and relevant test suites; always report exact commands and observed outcomes.
12. Never claim a concurrency, scaling, or CAP feature is complete without reproducible verification evidence (race test, k6 summary, or Toxiproxy chaos test).
13. Log structured errors with `requestId` and `instanceId` without exposing PII, payment secrets, or credentials.
14. Prefer simple, SQL-verifiable mechanisms over premature abstraction.
15. **Ask before running any command affecting a database except read-only `SELECT`, `EXPLAIN`, or `SHOW` commands.**

---

## 3. Repository Layout

| Path | Responsibility |
|---|---|
| `apps/api` | NestJS 11 + Fastify 5 stateless HTTP API. One module per bounded context under `src/modules/<context>/{api,application,domain}`. Prefix `/api/v1`, Swagger/Scalar at `/api/docs`, Prometheus at `/metrics`, probes at `/health/live` & `/health/ready`. |
| `apps/worker` | Background workers: hold-expiration sweeper, transactional outbox relay, idempotent payment webhook/reconciliation processor. Safe to run multiple worker replicas concurrently. |
| `apps/web` | Minimal Next.js 15 App Router UI: event list, seat grid with hold TTL countdown, checkout & idempotency retry simulator, and an **Ops & CAP Lab** view (`x-upstream-instance`, `x-data-source`, lock strategy selector, oversell invariant indicator). |
| `packages/contracts` | Shared Zod v4 schemas, DTO types, error codes, lock strategy enums, and **pure domain rules** (seat/order state-machine validators). |
| `packages/database` | Prisma 7 client (`@prisma/adapter-pg` + `@prisma/extension-read-replicas`), `prismaPrimary()` / `prismaReplica()` helpers, `pg`-based transactional SQL migration runner, seed scripts, test-DB helpers, schema/dictionary generators. |
| `database/migrations` | Versioned SQL migrations (`NNNN_<name>.up.sql` & `.down.sql`), partial unique indexes, CHECK constraints, triggers, and performance indexes (source of truth). |
| `infrastructure/compose` | Docker Compose topologies: PostgreSQL 17 Primary + Streaming Read Replica, PgBouncer, Redis/Valkey, Nginx LB, Toxiproxy (chaos/CAP), optional Prometheus + Grafana. |
| `tests/load` | k6 flash-sale & hot-seat contention scripts + Node multi-instance race verification scripts. |
| `docs/adr`, `docs/api` | Architecture Decision Records (locking benchmarks, CAP trade-offs, connection pooling) and exported OpenAPI spec. |

---

## 4. PostgreSQL 17 & Concurrency Rules

### 4.1 Schema & Naming Conventions
- Tables are singular `snake_case`; PK is `<table>_id` (`BIGINT GENERATED ALWAYS AS IDENTITY`, or `UUID` v7 where globally unique/sharded IDs are required).
- Every business column is prefixed with the table name (`booking_order_status`, `seat_hold_expires_at`). Foreign keys preserve the referenced PK name (`event_seat_id`). Only audit columns (`created_at`, `updated_at`, `deleted_at`, `created_by`, `updated_by`) are unprefixed.
- Use `TIMESTAMPTZ` stored in UTC and `JSONB` for structured metadata/snapshots.
- **Schema change workflow:** create `database/migrations/NNNN_<desc>.up.sql` + `.down.sql` (executed inside a transaction via `pg`) → mirror exact table/column/index/FK names in `packages/database/prisma/schema.prisma` → run `pnpm db:generate` and `pnpm db:schema`. **Never run `prisma migrate`.**

### 4.2 DB-Level Safety Nets (Defense in Depth)
- **Active Hold / Confirmed Seat Uniqueness (Partial Unique Index):**
  ```sql
  CREATE UNIQUE INDEX uq_seat_hold__active_seat
    ON seat_hold (event_seat_id)
    WHERE seat_hold_status IN ('active', 'payment_pending', 'confirmed');
  ```
- **Non-Negative & Bounded Tier Inventory:**
  ```sql
  ALTER TABLE ticket_tier
    ADD CONSTRAINT ck_ticket_tier__non_negative
      CHECK (ticket_tier_sold_qty >= 0 AND ticket_tier_held_qty >= 0),
    ADD CONSTRAINT ck_ticket_tier__within_capacity
      CHECK (ticket_tier_sold_qty + ticket_tier_held_qty <= ticket_tier_capacity);
  ```
- **Atomic Idempotency Record (Lease, Fencing & Sync Durability):** Table `idempotency_record` with `UNIQUE (idempotency_record_scope, user_id, idempotency_record_key)` storing `request_hash`, `status` (`in_progress | completed | failed`), fencing `lock_token` (`UUID`), `locked_by`, lease `locked_until` (`NOW() + 30s`), `attempt_count`, `durability_verified` (`BOOLEAN`), HTTP status, and `JSONB` response snapshot. Acquire atomically with `INSERT ... ON CONFLICT DO NOTHING RETURNING ...`; mark `completed` **inside the same business transaction** fenced by `WHERE idempotency_record_lock_token = $token`; reject key reuse with a different payload hash (`422 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`). Run CP commit transactions on raw `pg` with `client.on('notice')` to catch `canceling wait for synchronous replication` — on notice warning or commit-time timeout, return `503 COMMIT_STATUS_UNKNOWN` (`Retry-After: 2`) without deleting/failing the record; on replay when `durability_verified = false`, run a sync barrier `UPDATE` before replaying the response.
- **Transactional Outbox:** Any post-commit side effect (ticket email, queue dispatch, seat-map delta broadcast, payment reconciliation trigger) MUST be inserted into `outbox_event` **inside the same PostgreSQL transaction** as the domain state change.

### 4.3 Locking, Isolation, Timeouts & Deadlock Prevention
- **Isolation Level:** Default to PostgreSQL `READ COMMITTED` for high-throughput row-locked / CAS booking flows. Support `SERIALIZABLE` (SSI) only as an explicit benchmarkable strategy (`serializable_ssi`) with mandatory retry handling.
- **Per-Transaction Timeouts:** Every booking/inventory transaction MUST begin with bounded local timeouts to prevent connection starvation under contention or network partition:
  ```sql
  SET LOCAL lock_timeout = '2s';
  SET LOCAL statement_timeout = '5s';
  ```
- **Canonical Lock Ordering:** When locking multiple seats (`event_seat_id[]`) or multiple tiers, **always sort IDs in strictly ascending order (`ORDER BY event_seat_id ASC`) before issuing `SELECT ... FOR UPDATE`** to prevent circular deadlocks.
- **Short Transactions Only:** NEVER hold a PostgreSQL transaction open across external HTTP calls (payment gateway, email), Redis blocking waits, or sleeps. Split into: `TX1 (hold)` → external payment call → `TX2 (confirm idempotently)`.
- **Pluggable Concurrency Strategies (for controlled A/B benchmarking):**
  1. `pessimistic_nowait`: `SELECT ... FROM event_seat WHERE event_seat_id = ANY($1) ORDER BY event_seat_id ASC FOR UPDATE NOWAIT` inside `prismaPrimary().$transaction(...)` (fast fail on hot seat).
  2. `pessimistic_skip_locked`: `SELECT ... FOR UPDATE SKIP LOCKED LIMIT $qty` for auto-assigned/best-available seats and worker queue polling.
  3. `optimistic_cas`: Single atomic `UPDATE event_seat SET event_seat_status = 'held', event_seat_version = event_seat_version + 1 WHERE event_seat_id = $1 AND event_seat_status = 'available' AND event_seat_version = $2 RETURNING ...` and verify updated row count.
  4. `redis_gate_db_commit`: Atomic Redis Lua script (`EVALSHA`) for flash-sale admission / pre-hold shedding, followed by authoritative PostgreSQL commit + reconciliation. Redis alone is NEVER authoritative for confirmed tickets.
  5. `serializable_ssi` *(benchmark mode)*: `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE` with `40001` retry loop.
- **PostgreSQL SQLSTATE Retry & Error Mapping:**
  - Retry up to `3` times with bounded exponential backoff + full jitter on transient concurrency errors, incrementing `db_tx_retry_total{sqlstate}`:
    - `40P01` (`deadlock_detected`)
    - `40001` (`serialization_failure`)
    - `55P03` (`lock_not_available` — retry only if strategy allows; `pessimistic_nowait` maps directly to `409 SEAT_CONFLICT`)
  - Map `23505` (`unique_violation`) → `409 SEAT_ALREADY_HELD` (or idempotency replay).
  - Map `23514` (`check_violation`) → `409 SOLD_OUT`.
- **Hold Expiry vs Confirm Race:** Confirmation (`TX2`) MUST lock `seat_hold` + `event_seat`, verifying `seat_hold_status = 'active'` AND `seat_hold_expires_at > NOW()` inside the same transaction. The expiration sweeper in `apps/worker` MUST claim expired rows via `SELECT ... FROM seat_hold WHERE seat_hold_status = 'active' AND seat_hold_expires_at <= NOW() ORDER BY seat_hold_id ASC FOR UPDATE SKIP LOCKED LIMIT 100`.

### 4.4 PgBouncer (`transaction` Pooling Mode) Rules
- When connecting API/Worker through PgBouncer in `transaction` mode:
  - NEVER use session-level `SET` (always use `SET LOCAL` inside a transaction).
  - NEVER use session advisory locks (`pg_advisory_lock`) or `LISTEN/NOTIFY` through PgBouncer; use transaction-scoped `pg_advisory_xact_lock` or a dedicated direct connection pool for workers requiring session features.
  - Keep prepared statement settings compatible with PgBouncer configuration (`max_prepared_statements` or unnamed statements).

---

## 5. Scaling & CAP Theorem Rules

### 5.1 Primary vs Read-Replica Routing
- Use **`prismaPrimary()`** (bypassing `@prisma/extension-read-replicas`) for:
  - All writes and transactions.
  - All CP reads: pre-hold checks, checkout confirmation, user's own order/ticket reads (**Read-Your-Writes**), and payment reconciliation.
- Use default **`prisma`** (routed to PostgreSQL Read Replicas when `DATABASE_REPLICA_URL` is configured) ONLY for AP/eventually-consistent reads: public event catalog, search, aggregate stats, and cached seat-map views.
- Attach diagnostic response headers (`x-upstream-instance`, `x-data-source: primary | replica | cache`, `x-replica-lag-ms` in dev/lab) so CAP behavior is directly observable.

### 5.2 Streaming Replication & CAP Modes
- **Current decision ([ADR-0001](docs/adr/0001-synchronous-replication.md)):** synchronous replication (`synchronous_commit = on` by default, `SET LOCAL synchronous_commit = 'remote_apply'` for confirm/webhook/cancel/refund transactions). Async mode remains a benchmark-only configuration.
- Support testing both replication consistency modes via configuration/ADR:
  - **Async / AP-leaning (`synchronous_commit = off` or `local`):** Low write latency, higher throughput, measurable replica lag (`pg_stat_replication`) and RPO > 0 during primary crash.
  - **Sync / CP-leaning (`synchronous_commit = on` or `remote_apply`):** Stronger read consistency and zero data loss across standby, at the cost of write latency and blocking/failing when the standby partition occurs.

### 5.3 Partition Tolerance & Degraded-Mode Policies
- **On Redis Partition / Timeout:**
  - **CP booking/confirm paths:** NEVER skip PostgreSQL guarantees; bypass Redis rate-limiter/gate and fall back to Primary DB protected by a strict local concurrency cap + fast-fail (`503 SERVICE_BUSY` + `Retry-After`) so PostgreSQL is never overwhelmed.
  - **AP catalog/seat-map reads:** Bypass Redis and read from Read Replica with short timeout, or serve last-known stale snapshot with `Warning: 110 - "Response is Stale"`.
- **On PostgreSQL Primary Partition / Outage:**
  - All CP write endpoints MUST fail fast (`503 PRIMARY_UNAVAILABLE`) within configured connect/statement timeouts — NEVER return fake success or silently queue unvalidated seat confirmations.
  - AP read endpoints MAY continue serving from Read Replica or Redis cache (demonstrating AP availability during primary partition).
- **On Read Replica Partition / Excessive Lag:**
  - Health probe detects disconnect or lag `> REPLICA_MAX_LAG_MS`; circuit breaker routes AP reads to Redis cache or strictly rate-limited Primary.

### 5.4 Pool Sizing & Graceful Shutdown
- Enforce connection budget across all instances: `(api_instances * api_pool + worker_instances * worker_pool) <= pgbouncer_max_client_conn` and PgBouncer `default_pool_size < postgres_max_connections * 0.8`.
- Handle `SIGINT` and `SIGTERM` cleanly: stop accepting new connections, drain in-flight requests/transactions within grace period, stop worker loops, and close Prisma, `pg`, and Redis pools cleanly.

---

## 6. API, Auth, Error & Observability Rules

- **Validation & Docs:** Validate all payloads with `ZodPipe(<schema from @ticketbox/contracts>)` and keep Swagger/Scalar (`/api/docs`) and `docs/api/openapi.json` up to date.
- **Errors:** Throw `DomainError(code, message, status, details)`; global filter returns `{ code, message, requestId, instanceId, details }`. Never leak raw SQL, Prisma errors, or stack traces. Use `UPPER_SNAKE_CASE` error codes (`SEAT_ALREADY_HELD`, `SOLD_OUT`, `HOLD_EXPIRED`, `CONCURRENCY_CONFLICT`, `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`, `IDEMPOTENCY_REQUEST_IN_PROGRESS`, `PRIMARY_UNAVAILABLE`, `COMMIT_STATUS_UNKNOWN`, `SERVICE_BUSY`).
- **Auth & Chaos Guard:** Protect admin/ops endpoints with `@RequirePermission(...)`. In `AUTH_MODE=dev`, allow `x-dev-user` header for rapid multi-user concurrency testing. Chaos/fault-control endpoints MUST be disabled whenever `NODE_ENV=production` (require explicit `ENABLE_CHAOS_ENDPOINTS=true` in dev/lab only).
- **Structured Logging (`pino`):** Always include `requestId`, `instanceId`, `route`, `durationMs`, `strategy`; redact `authorization`, `cookie`, `x-api-key`, `x-webhook-secret`.
- **Prometheus Metrics (`prom-client` at `/metrics`):** Expose at minimum:
  - `http_request_duration_seconds` (histogram: `method`, `route`, `status_code`, `instance`)
  - `booking_attempts_total` (counter: `strategy`, `outcome`: `held|conflict|expired|confirmed|error`)
  - `booking_oversell_detected_total` (counter — **MUST ALWAYS BE 0**)
  - `db_tx_duration_seconds`, `db_tx_retry_total` (`sqlstate`: `40P01|40001|55P03`), & `db_commit_status_unknown_total` (`scope`, `reason`: `sync_wait_canceled|timeout`)
  - `db_replica_lag_seconds` (gauge)
  - `redis_fallback_total` (`path`: `cp|ap`, `reason`)
  - `hold_expired_released_total` & `outbox_events_dispatched_total` (worker counters)
- **Distributed Tracing:** Enable OpenTelemetry (`@opentelemetry/sdk-node`) across HTTP, `pg`/Prisma, and `ioredis` when `OTEL_ENABLED=true`.
- **Health Probes:**
  - `/health/live`: process liveness only (never calls DB/Redis).
  - `/health/ready`: verifies Primary DB connectivity and reports Replica + Redis status cleanly.

---

## 7. Minimal Web UI Rules (`apps/web`)

- Keep UI strictly minimal, functional, and diagnostic — clarity of concurrency/CAP state matters more than visual polish.
- Use Next.js 15 App Router, Tailwind CSS v4, Radix primitives (`dialog`, `tabs`), TanStack Query for server state, React Hook Form + `@ticketbox/contracts` Zod schemas for forms, and Zustand only for lightweight local UI state.
- Surface live diagnostic telemetry on screen: `x-upstream-instance`, `x-data-source`, hold TTL countdown, active lock strategy, and explicit controls to test duplicate `Idempotency-Key` retries and conflict responses.
- UI copy is Vietnamese; keep controls keyboard accessible.

---

## 8. Verification & Test Matrix (Required Before Claiming Done)

| Level | Tool | Mandatory Assertions |
|---|---|---|
| **Unit** | Vitest (`packages/contracts`, `apps/api`) | State machine rules, ascending lock-ID sorting, idempotency payload-hash check, retry backoff + jitter. |
| **DB Integrity** | Vitest (`packages/database`) | Partial unique index rejects concurrent/duplicate active holds (`23505`); `CHECK` rejects over-capacity/negative tier (`23514`); `.down.sql` cleanly reverts every migration. |
| **Concurrency Race** | Vitest + multi-instance script | (1) `N >= 50` concurrent requests through LB for **1 single seat** → exactly **1** `201`, `N - 1` `409`, **0** `500`, `oversell == 0`. (2) Overlapping multi-seat holds (`[A,B]` vs `[B,A]`) → **0** unhandled deadlocks. (3) Hold expiration racing with checkout confirm → strictly mutually exclusive (never both confirmed and released). (4) Same `Idempotency-Key` fired `20x` concurrently → single booking created, identical response returned. |
| **Load & Scaling** | k6 (`tests/load`) | Flash-sale scenario against `>= 2` API instances behind Nginx LB + PgBouncer; report RPS, p95/p99 latency, retry count, connection usage, and verify `oversell == 0` and zero leaked active holds after TTL sweep. |
| **CAP / Chaos** | Toxiproxy + Vitest/k6 | (1) Partition Redis → CP checkout stays consistent (`oversell == 0`), AP falls back cleanly. (2) Inject `2000ms` latency on Primary ↔ Replica → CP read-after-write sees fresh state via Primary while AP catalog reflects lag. (3) Partition DB Primary → CP fails closed (`503`), AP catalog remains available from Redis/Replica. |

---

## 9. Standard Commands (PowerShell)

```powershell
# Bootstrap & infrastructure
pnpm install
pnpm infra:up                         # PostgreSQL Primary + Replica, PgBouncer, Redis, Nginx LB, Toxiproxy
pnpm infra:up:obs                     # Optional: + Prometheus & Grafana
pnpm db:migrate; pnpm db:seed         # Apply SQL migrations to Primary & seed events/seats
pnpm db:generate                      # Sync Prisma 7 client

# Development
pnpm dev                              # Single API + Worker + minimal Web
pnpm dev:cluster                      # 3 API instances + Worker + Nginx LB for scaling/CAP tests

# Quality & contracts
pnpm lint
pnpm typecheck
pnpm --filter @ticketbox/api openapi  # Refresh docs/api/openapi.json

# Verification
pnpm test                             # Unit + DB integrity + API integration tests
pnpm test:race                        # Multi-instance seat contention & deadlock suite
pnpm test:load                        # k6 flash-sale load test
pnpm test:chaos                       # Toxiproxy CAP partition & replica-lag test suite
```