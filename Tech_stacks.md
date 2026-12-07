# TECH_STACK — Ticketbox (Concurrency, Scaling & CAP Lab)

Tài liệu đặc tả bộ công nghệ cho dự án **Ticketbox** (tập trung Backend + Database: giải quyết **Race Condition**, **Horizontal Scaling**, và thực nghiệm **CAP Theorem**, kèm giao diện tối giản để kiểm chứng).

---

## 1. Tổng quan kiến trúc

- **Mô hình:** Monorepo (`pnpm workspaces` + `Turborepo`), tách rõ `apps/api` (stateless), `apps/worker` (background/outbox), `apps/web` (UI tối giản), `packages/contracts`, `packages/database`.
- **Database:** **PostgreSQL 17** theo mô hình **1 Primary + 1–2 Streaming Read Replicas** (kèm **PgBouncer** cho connection pooling).
- **Distributed Coordination:** **Redis 7 / Valkey 8** cho distributed rate limit, caching tầng AP, Lua atomic pre-gate, Pub/Sub realtime và BullMQ queue.
- **Load & Chaos Testing:** **Nginx** (multi-instance LB), **k6** (flash-sale stress test), **Toxiproxy** (network partition & latency injection cho CAP).

---

## 2. Danh sách công nghệ chi tiết

### 2.1 Runtime, Language & Monorepo
| Công nghệ | Phiên bản đề xuất | Vai trò |
|---|---|---|
| **Node.js** | `>= 24.x` (LTS) | Runtime thống nhất cho API, Worker, Scripts |
| **TypeScript** | `~5.9` (`strict: true`) | Ngôn ngữ chính toàn monorepo |
| **pnpm** | `10.x` | Package manager & workspace linking |
| **Turborepo** | `^2.5` | Orchestrate `build`, `dev`, `typecheck`, `lint`, `test` |
| **tsx** | `^4.20` | Chạy script migration, seed, concurrency/chaos scripts |

### 2.2 Backend API (`apps/api`)
| Công nghệ | Phiên bản đề xuất | Vai trò |
|---|---|---|
| **NestJS** | `^11.1` (`@nestjs/core`, `@nestjs/common`, `@nestjs/platform-fastify`) | Cấu trúc module theo bounded context (`api / application / domain`) |
| **Fastify** | `^5.x` | HTTP adapter hiệu năng cao, chịu tải flash-sale tốt |
| **@fastify/helmet** | `^13.x` | Security headers |
| **@fastify/cors** | `^11.x` | Cấu hình CORS |
| **@fastify/rate-limit** | `^10.x` (kết hợp Redis store) | Distributed rate limiting dùng chung giữa nhiều API instance |
| **@nestjs/swagger** + **@scalar/fastify-api-reference** | `^11.2` / `^1.44` | Xuất OpenAPI spec và UI tài liệu API tại `/api/docs` |
| **jose** | `^6.x` | Ký & xác thực JWT gọn nhẹ |
| **zod** | `^4.1` (qua `@ticketbox/contracts`) | Validate input/output & chia sẻ domain rules |

> **Tùy chọn tối giản:** Nếu muốn giảm boilerplate DI của NestJS, có thể dùng **Fastify 5 thuần** + `fastify-plugin` cho `apps/api`; toàn bộ stack còn lại giữ nguyên.

### 2.3 Background Worker & Async Processing (`apps/worker`)
| Công nghệ | Phiên bản đề xuất | Vai trò |
|---|---|---|
| **BullMQ** | `^5.x` | Queue job trên Redis (gửi vé, xử lý payment webhook, retry với backoff) |
| **PostgreSQL Polling Worker** (`pg` / Prisma) | Built-in | Quét nhả ghế hết hạn (`SELECT ... FOR UPDATE SKIP LOCKED`) và **Transactional Outbox Relay** (đảm bảo không mất sự kiện khi DB commit mà Redis/Broker lỗi) |

### 2.4 Database & Data Layer (`packages/database`, `database/migrations`)
| Công nghệ | Phiên bản đề xuất | Vai trò |
|---|---|---|
| **PostgreSQL** | `17` (`postgres:17-alpine`) | RDBMS chính: Primary + Streaming Read Replicas, Partial Unique Index, MVCC, `SKIP LOCKED`, `NOWAIT`, `SERIALIZABLE` (SSI), `synchronous_commit` |
| **PgBouncer** | `1.23+` (`transaction` pooling mode) | Connection pooling khi scale nhiều API/Worker instance |
| **Prisma** | `^7.3` (`prisma`, `@prisma/client`) | Type-safe query client (chỉ map schema, **không dùng `prisma migrate`**) |
| **@prisma/adapter-pg** | `^7.3` | Driver adapter kết nối Prisma 7 trực tiếp qua `pg` |
| **@prisma/extension-read-replicas** | `^0.5` | Tự động định tuyến read sang Replica, kết hợp helper `prismaPrimary()` ép đọc/ghi qua Primary cho luồng CP |
| **pg** (`node-postgres`) | `^8.13` (`@types/pg`) | Chạy SQL migrations (`up`/`down` có Transactional DDL), raw SQL concurrency & pool tuning |

### 2.5 Distributed Cache, Lock & Messaging
| Công nghệ | Phiên bản đề xuất | Vai trò |
|---|---|---|
| **Redis** (hoặc **Valkey**) | `Redis 7-alpine` / `Valkey 8-alpine` | Cache tầng AP (event catalog, seat map snapshot), distributed rate limit, Lua atomic gate / virtual waiting room, Pub/Sub đồng bộ SSE đa instance |
| **ioredis** | `^5.4` | Redis client hỗ trợ `EVALSHA` (Lua script), cluster/sentinel, timeout cấu hình chặt |

### 2.6 Load Balancing, Scaling & Chaos (CAP)
| Công nghệ | Phiên bản đề xuất | Vai trò |
|---|---|---|
| **Docker & Docker Compose** | v2 | Dựng toàn bộ topology local (Primary, Replica, PgBouncer, Redis, Nginx, Toxiproxy, Monitoring) |
| **Nginx** | `1.27-alpine` | Load Balancer (`least_conn` / `round-robin`) trước `api-1`, `api-2`, `api-3`, gắn header `x-upstream-instance` |
| **Toxiproxy** | `ghcr.io/shopify/toxiproxy:2.9` | Inject network latency, timeout, packet drop và **network partition** giữa API ↔ Primary / Replica / Redis để test CAP thực tế |

### 2.7 Observability & Diagnostics
| Công nghệ | Phiên bản đề xuất | Vai trò |
|---|---|---|
| **pino** + **pino-pretty** + **pino-roll** | `^10.x` / `^13.x` / `^4.x` | Structured JSON logging kèm `requestId`, `instanceId`, auto-redact secrets |
| **prom-client** | `^15.1` | Expose `/metrics` (HTTP latency, booking conflict, deadlock retry, oversell counter, hold expiry) |
| **OpenTelemetry** | `@opentelemetry/sdk-node`, `@opentelemetry/api`, `@opentelemetry/auto-instrumentations-node` | Distributed tracing xuyên suốt LB → API → PostgreSQL / Redis |
| **Prometheus + Grafana** *(optional profile)* | Latest | Thu thập & trực quan hóa metrics khi chạy load test / chaos test |

### 2.8 Minimal Web UI (`apps/web`)
| Công nghệ | Phiên bản đề xuất | Vai trò |
|---|---|---|
| **Next.js** (App Router) + **React** | `~15.5` / `~19.1` | Web UI gọn nhẹ cho user booking & Ops/Chaos Lab |
| **Tailwind CSS** | `^4.1` | Styling nhanh, tối giản |
| **@tanstack/react-query** | `^5.85` | Server state, polling/refetch seat map, retry diagnostics |
| **zustand** | `^5.0` | Client UI state tối giản (ghế đang chọn, cấu hình Lab) |
| **react-hook-form** + **@hookform/resolvers** | `^7.62` / `^5.2` | Form checkout dùng chung Zod schema từ `@ticketbox/contracts` |
| **@radix-ui/react-dialog**, **@radix-ui/react-tabs**, **lucide-react** | Latest | Primitives cơ bản cho modal xác nhận & tab Lab |

### 2.9 Testing & Code Quality
| Công nghệ | Phiên bản đề xuất | Vai trò |
|---|---|---|
| **Vitest** | `^3.2` | Unit test, DB constraint/integrity test, multi-instance race test |
| **k6** (Grafana k6) | `0.54+` | Flash-sale load test (500–5.000 VUs), đo p95/p99 & verify `oversell == 0` |
| **Playwright** *(optional)* | `^1.52` | Smoke E2E luồng đặt vé cơ bản |
| **ESLint 9** + **Prettier** + **Husky** + **lint-staged** + **Commitlint** | Latest | Format, lint và chuẩn hóa commit |

---

## 3. Ánh xạ Bài toán ↔ Công nghệ

| Bài toán cốt lõi | Công nghệ & Cơ chế chịu trách nhiệm |
|---|---|
| **Race Condition (Chống bán lố, double-booking, deadlock)** | PostgreSQL Partial Unique Index + `CHECK` constraints, `SELECT ... FOR UPDATE [NOWAIT \| SKIP LOCKED]`, Optimistic CAS (`version`), `SERIALIZABLE` (SSI), Canonical Lock Ordering, Idempotency Key (`INSERT ... ON CONFLICT`), Redis Lua atomic pre-gate, Vitest race suite + k6 |
| **Scaling (Chịu tải đột biến flash-sale)** | Stateless Fastify API (nhiều instance sau Nginx LB), PgBouncer transaction pooling, PostgreSQL Read Replicas (`@prisma/extension-read-replicas`), Redis distributed rate limit & virtual waiting room, BullMQ + Transactional Outbox tách xử lý nặng ra `apps/worker` |
| **CAP Theorem (CP vs AP & Partition Tolerance)** | Tách rõ `prismaPrimary()` (CP — fail-closed `503`) và Replica/Redis (AP — stale/degraded mode), cấu hình `synchronous_commit` (`off/local` vs `remote_apply`), mô phỏng đứt mạng/lag thật bằng **Toxiproxy**, quan sát qua headers (`x-data-source`, `x-upstream-instance`) + Prometheus/Grafana |

---

## 4. Quy hoạch Port mặc định (Local & Docker)

| Service | Port | Ghi chú |
|---|---|---|
| `apps/web` (Next.js UI) | `3100` | Giao diện đặt vé & Lab |
| `nginx` (Load Balancer) | `4000` | Entry point cho cả UI & k6 |
| `apps/api` (Instances 1..3) | `4101`, `4102`, `4103` | Chạy nhiều instance test stateless |
| `postgres-primary` | `5435` (`:5432` nội bộ) | DB chính (RW / CP, tránh trùng PG local `5432`) |
| `postgres-replica` | `5433` | Streaming Standby (RO / AP) |
| `pgbouncer` | `6432` | Transaction connection pooler |
| `redis` | `6379` | Cache, Rate Limit, Lua, BullMQ |
| `toxiproxy` | `8474` (control), `15432`, `15433`, `16379` | Proxy chaos cho Primary / Replica / Redis |
| `prometheus` / `grafana` *(optional)* | `9090` / `3001` | Profile `observability` |