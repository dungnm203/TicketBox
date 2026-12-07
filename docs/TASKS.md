# TICKETBOX — Task Board & Milestones

> Bảng theo dõi tiến độ cho Agentic Engineering (được hook `SessionStart` tự động đọc khi mở phiên chat mới).
> Nhánh làm việc chính hiện tại: `develope`.

---

## Chặng 0 — Kiến trúc, Hạ tầng Docker & Monorepo Foundation [DONE]
- [x] Chốt 42 bài toán Race Condition / Scaling / CAP ([Problems_and_solutions.txt](../Problems_and_solutions.txt))
- [x] Thiết kế ERD, ràng buộc DB, SQL mẫu và giao thức `503 COMMIT_STATUS_UNKNOWN` ([DATABASE_DESIGN.md](DATABASE_DESIGN.md), [ADR-0001](adr/0001-synchronous-replication.md))
- [x] Thiết kế 32 Backend API routes phân loại CP/AP ([API_DESIGN.md](API_DESIGN.md))
- [x] Dựng Docker Compose: PG 17 Primary (`:5435`) + Sync Replica (`:5433`) + PgBouncer (`:6432`) + Redis (`:6379`) + Toxiproxy (`:8474`) ([DOCKER_COMPOSE.md](DOCKER_COMPOSE.md))
- [x] Dựng khung Monorepo (`pnpm workspaces`, `Turborepo`, `contracts`, `database`, `api`, `worker`, `web`), migration `0001_initial_schema` & `seed.ts`
- [x] Viết bộ test TDD Red Phase: 19 unit tests, 5 DB integrity tests (`pnpm test:db`), 21 Core Booking API tests (`pnpm test:booking`, `pnpm test:race`)

---

## Chặng 1 — Agentic Engineering Harness [DONE]
- [x] Đổi `AGENT.md` → `AGENTS.md` (auto-discovered ở root) + tách rules theo ngữ cảnh vào `apps/api/AGENTS.md`, `apps/worker/AGENTS.md`, `packages/database/AGENTS.md`, `apps/web/AGENTS.md`
- [x] Tạo 4 Project Skills trong `.agents/skills/`: `new-migration`, `tdd-booking-feature`, `cap-chaos-lab`, `benchmark-adr`
- [x] Tạo deterministic hooks trong `.agents/hooks.json`: `ticketbox-safety-guard` (chặn `prisma migrate`, `push --force`, hỏi xác nhận lệnh chạm DB) & `ticketbox-session-context` (`SessionStart` nạp nhánh git + milestone đang làm)
- [x] Tạo Task Board `docs/TASKS.md`
- [ ] *(Tùy chọn)* Cài thêm Husky + `lint-staged` + Commitlint và cấu hình PostgreSQL MCP read-only

---

## Chặng 2 — Core Booking API (TDD Green Phase) [NEXT]
**Tiêu chí hoàn thành:** `pnpm -r typecheck`, `pnpm -r lint`, `pnpm -r test`, `pnpm test:db`, `pnpm test:booking`, `pnpm test:race` đều **GREEN 100%** và `oversell == 0`.
- [ ] Global `DomainError` exception filter, `ZodPipe`, `RequestContext` interceptor (`x-request-id`, `x-upstream-instance`, `x-data-source`, `x-lock-strategy`)
- [ ] Auth guard hỗ trợ `AUTH_MODE=dev` (`x-dev-user`) và JWT (`jose`)
- [ ] `IdempotencyService`: atomic lease (`INSERT ... ON CONFLICT`), `422` payload mismatch, `409 IN_PROGRESS`, lease takeover (`locked_until <= NOW()` + `FOR UPDATE NOWAIT`), fencing token (`lock_token`), `503 COMMIT_STATUS_UNKNOWN` + sync barrier (`durability_verified`)
- [ ] `InventoryService`: `sortLockIdsAscending`, `pessimistic_nowait`, `optimistic_cas`, `serializable_ssi`, `pessimistic_skip_locked`, atomic GA tier update & `user_event_quota` upsert/check, retry `40P01`/`40001` bằng `computeRetryDelayMs`
- [ ] `BookingModule`: `POST /api/v1/orders`, `GET /api/v1/orders/:orderId` (chống IDOR), `GET /api/v1/me/orders`, `GET /api/v1/me/tickets`, `POST /api/v1/orders/:orderId/checkout`, `POST /api/v1/orders/:orderId/cancel`

---

## Chặng 3 — Background Worker, Payment Webhook, Catalog AP & Waiting Room [PENDING]
- [ ] `apps/worker`: `hold-sweeper` (`SKIP LOCKED`), `outbox-relay` (BullMQ + Redis Pub/Sub), `payment-processor` (TX2 `remote_apply` + `CommitStatusUnknownError` retry), `ticket-issuer`, `refund-processor`, `reconciliation`
- [ ] `apps/api`: `payment` module (`POST /webhooks/payments/:provider` HMAC + `/mock-payments/:ref/complete`), `catalog` module (AP Redis + Replica + SSE `/seat-map/stream`), `waiting-room` (Redis Sorted Set + JWT admission token), `admin` & `lab` modules (`/lab/invariants`, `/lab/replication`, `/lab/chaos/*`)
- [ ] Swagger/Scalar `/api/docs` + xuất `docs/api/openapi.json`, Prometheus `/metrics` (`prom-client`)

---

## Chặng 4 — Scaling (Multi-Instance Nginx), CAP Chaos & k6 Load Benchmarks [PENDING]
- [ ] Thêm Nginx Load Balancer (`:4000`) + script `pnpm dev:cluster` (`api-1..3`)
- [ ] Viết `tests/chaos/` (`pnpm test:chaos`): tự động hóa kiểm chứng Toxiproxy cho Redis partition, Primary partition, `pg_replication` lag 2000ms & `503 COMMIT_STATUS_UNKNOWN` recovery
- [ ] Viết `tests/load/` (`pnpm test:load` — k6 flash-sale 500–5.000 VUs) & xuất ADR benchmark 5 lock strategies + sync vs async

---

## Chặng 5 — Minimal Web UI & Ops/CAP Lab (`apps/web`) [PENDING]
- [ ] Cài Tailwind v4, TanStack Query, Zustand, React Hook Form + Radix primitives
- [ ] Màn hình danh sách event, sơ đồ ghế (hold TTL countdown, nút test retry cùng `Idempotency-Key`)
- [ ] Tab Ops & CAP Lab: hiển thị `x-upstream-instance`, `x-data-source`, `x-replica-lag-ms`, chọn lock strategy, bật/tắt Toxiproxy chaos và chỉ báo bất biến `oversell == 0`
