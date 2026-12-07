---
name: tdd-booking-feature
description: >-
  Use this skill when implementing or modifying Ticketbox booking, inventory,
  idempotency, checkout, cancel, or payment webhook flows using Test-Driven
  Development (Red -> Green -> Refactor) with zero-oversell verification.
---

# TDD Workflow for Booking & Concurrency Features

## Reference Specs
- API contract & error codes: `docs/API_DESIGN.md`
- Schema, SQL queries & `503 COMMIT_STATUS_UNKNOWN` protocol: `docs/DATABASE_DESIGN.md` (§6.0–§6.6)
- Synchronous replication decision: `docs/adr/0001-synchronous-replication.md`

## Steps
1. **Red Phase (Write/Inspect Failing Tests First):**
   - Put pure schema/domain rules in `packages/contracts/src/*.test.ts`.
   - Put HTTP contract, IDOR, state machine tests in `apps/api/test/booking-api.contract.test.ts`.
   - Put idempotency lease/fencing/sync-barrier tests in `apps/api/test/booking-idempotency.test.ts`.
   - Put multi-user contention, deadlock (`[A,B]` vs `[B,A]`), GA capacity, and quota write-skew tests in `apps/api/test/booking-concurrency.test.ts`.
   - Ensure every DB test calls `assertZeroOversellInvariants(client, eventId)`.

2. **Green Phase (Implement Minimal Correct Code):**
   - Keep HTTP controllers thin; place concurrency orchestration, ascending lock sorting (`sortLockIdsAscending`), retry loop (`computeRetryDelayMs` for `40P01`/`40001`), and idempotency handling in `application` / `domain`.
   - Execute all CP booking/confirm/cancel/refund transactions through `runCpTransaction()` from `@ticketbox/database` (never hold transactions open across external HTTP calls or sleeps).
   - Map `CommitStatusUnknownError` to `503 COMMIT_STATUS_UNKNOWN` + `Retry-After: 2` without deleting or marking `failed` on `idempotency_record`.
   - Attach headers `x-request-id`, `x-upstream-instance`, `x-data-source`, `x-lock-strategy`.

3. **Refactor & Static Verification (Always Run):**
   ```powershell
   pnpm --filter @ticketbox/contracts build
   pnpm --filter @ticketbox/database build
   pnpm -r typecheck
   pnpm -r lint
   pnpm -r test
   ```

4. **Live DB Verification (Ask User Before Running):**
   ```powershell
   pnpm test:db
   pnpm test:booking
   pnpm test:race
   ```
   Report exact commands, pass/fail counts, and confirm `oversell == 0`.
