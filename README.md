# Ticketbox — Concurrency, Scaling & CAP Lab

Dự án Backend & Database mô phỏng hệ thống bán vé (Ticketbox), tập trung giải quyết và kiểm chứng thực tế 3 bài toán cốt lõi:
- **Race Condition:** chống bán lố (`oversell == 0`), double-booking, deadlock, idempotency và `503 COMMIT_STATUS_UNKNOWN`.
- **Horizontal Scaling:** API stateless đa instance, PgBouncer (`transaction` pooling), Read Replicas, Redis pre-gate / rate limit, BullMQ + Transactional Outbox.
- **CAP Theorem:** tách luồng CP (Primary + synchronous replication) và AP (Read Replica / Redis cache), mô phỏng lag & đứt mạng thật bằng Toxiproxy.

---

## 1. Yêu cầu hệ thống

- **Node.js** `>= 24.x` (LTS)
- **pnpm** `>= 10.x` (khuyến nghị `11.x`)
- **Docker Desktop** (Docker Compose v2)

Kiểm tra nhanh trong PowerShell:
```powershell
node -v
pnpm -v
docker --version
```

---

## 2. Hướng dẫn setup nhanh (Windows PowerShell)

### Bước 1 — Tạo file môi trường `.env`
```powershell
Copy-Item .env.example .env
```
*(Mặc định `.env` đã cấu hình sẵn cho stack Docker local, với Primary map ra port `5435` để không trùng PostgreSQL cài sẵn trên Windows `5432`.)*

### Bước 2 — Cài đặt dependencies
```powershell
pnpm install
```

### Bước 3 — Dựng hạ tầng DB, Redis, PgBouncer & Toxiproxy trong Docker
```powershell
pnpm infra:up
```
Kiểm tra trạng thái các container (chờ `ticketbox-pg-primary` và `ticketbox-pg-replica` chuyển `healthy`):
```powershell
docker compose -f infrastructure/compose/docker-compose.yml ps
```

### Bước 4 — Sinh Prisma Client, chạy SQL migration & seed dữ liệu mẫu
```powershell
pnpm db:generate
pnpm db:migrate
pnpm db:seed
```
> Không dùng `prisma migrate`. Mọi thay đổi schema đi từ file SQL trong `database/migrations/` (chạy qua `pnpm db:migrate` trong transaction).

### Bước 5 — Kiểm tra hạ tầng đã sẵn sàng
```powershell
# Kiểm tra sync replication trên Primary (kỳ vọng: state = streaming, sync_state = sync)
docker exec ticketbox-pg-primary psql -U ticketbox -d ticketbox -c "SELECT application_name, state, sync_state, replay_lag FROM pg_stat_replication;"

# Kiểm tra Replica đang ở chế độ read-only standby (kỳ vọng: t)
docker exec ticketbox-pg-replica psql -U ticketbox -d ticketbox -c "SELECT pg_is_in_recovery();"

# Kiểm tra Redis (kỳ vọng: PONG)
docker exec ticketbox-redis redis-cli ping

# Kiểm tra Toxiproxy proxies (lưu ý cần -UserAgent trên PowerShell 5.1)
Invoke-RestMethod -UserAgent "ticketbox-lab" http://localhost:8474/proxies | ConvertTo-Json -Depth 4
```

### Bước 6 — Chạy ứng dụng & kiểm tra code
```powershell
# Build packages nội bộ
pnpm --filter @ticketbox/contracts build
pnpm --filter @ticketbox/database build

# Kiểm tra typecheck, lint, unit test
pnpm -r typecheck
pnpm -r lint
pnpm -r test

# Chạy môi trường dev (API :4101, Worker, Web :3100)
pnpm dev
```

---

## 3. Cấu trúc thư mục

```text
.
├── apps/
│   ├── api/                 # NestJS 11 + Fastify 5 stateless HTTP API
│   ├── worker/              # Hold sweeper, outbox relay, payment/webhook processor
│   └── web/                 # Next.js 15 App Router UI tối giản & Ops/CAP Lab
├── packages/
│   ├── contracts/           # Zod v4 schemas, error codes, state-machine validators
│   └── database/            # Prisma 7 (Primary/Replica), pg CP transaction helper, migrate & seed
├── database/
│   └── migrations/          # Nguồn sự thật schema (.up.sql & .down.sql)
├── infrastructure/
│   └── compose/             # Docker Compose: PG Primary + Sync Replica, PgBouncer, Redis, Toxiproxy
└── docs/                    # Thiết kế DB, API, Docker Compose và ADR
```

---

## 4. Các lệnh thường dùng

| Lệnh | Mô tả |
|---|---|
| `pnpm infra:up` | Khởi chạy PostgreSQL Primary + Sync Replica, PgBouncer, Redis, Toxiproxy |
| `pnpm infra:up:obs` | Khởi chạy kèm Prometheus (`:9090`) & Grafana (`:3001`) |
| `pnpm infra:down` | Dừng container Docker (giữ dữ liệu volume) |
| `pnpm db:migrate` | Áp dụng các SQL migration mới vào Primary |
| `pnpm db:rollback` | Rollback migration gần nhất (`.down.sql`) |
| `pnpm db:status` | Xem trạng thái các migration (`APPLIED` / `PENDING`) |
| `pnpm db:seed` | Nạp dữ liệu mẫu (4 user, 1 venue, 1 event gồm 100 ghế VIP + 500 vé GA) |
| `pnpm db:generate` | Đồng bộ Prisma 7 client sau khi sửa `schema.prisma` |
| `pnpm dev` | Chạy API, Worker và Web ở chế độ dev |
| `pnpm -r typecheck` / `pnpm -r lint` / `pnpm -r test` | Kiểm tra type, lint và test trên toàn monorepo |

### Reset sạch DB từ đầu
```powershell
docker compose -f infrastructure/compose/docker-compose.yml --profile ha --profile observability down -v
pnpm infra:up
pnpm db:migrate
pnpm db:seed
```

---

## 5. Quy hoạch port mặc định

| Service | Port host | Ghi chú |
|---|---|---|
| `apps/web` (Next.js) | `3100` | Giao diện đặt vé & Lab |
| `apps/api` | `4101`..`4103` | API stateless (nhiều instance) |
| `postgres-primary` | `5435` | DB chính (nội bộ Docker là `5432`, tránh trùng PG local) |
| `postgres-replica` | `5433` | Streaming Sync Standby (`replica_1`) |
| `pgbouncer` | `6432` | Connection pooler `transaction` mode |
| `redis` | `6379` | Cache, Rate Limit, Lua Gate, BullMQ |
| `toxiproxy` | `8474`, `15432`, `15433`, `15434`, `16379` | Control API + 4 proxy chaos |
| `prometheus` / `grafana` | `9090` / `3001` | Profile `observability` |

---

## 6. Tài liệu chi tiết

- [Tech_stacks.md](Tech_stacks.md) — Bộ công nghệ và ánh xạ bài toán ↔ công nghệ
- [Problems_and_solutions.txt](Problems_and_solutions.txt) — 42 bài toán Race Condition, Scaling, CAP và cách giải quyết
- [docs/DATABASE_DESIGN.md](docs/DATABASE_DESIGN.md) — ERD, ràng buộc chống bán lố, index và SQL mẫu (`COMMIT_STATUS_UNKNOWN`)
- [docs/API_DESIGN.md](docs/API_DESIGN.md) — Thiết kế 32 route, phân loại CP/AP, mã lỗi và luồng đặt vé
- [docs/DOCKER_COMPOSE.md](docs/DOCKER_COMPOSE.md) — Chi tiết Docker Compose, Toxiproxy chaos và kiểm tra replication
- [docs/adr/0001-synchronous-replication.md](docs/adr/0001-synchronous-replication.md) — Quyết định dùng synchronous replication & giao thức retry cùng `Idempotency-Key`
- [AGENTS.md](AGENTS.md) — Quy tắc hệ thống và tiêu chuẩn kiểm chứng

---

## 7. Lưu ý nhanh trên Windows

- **Toxiproxy `User agent not allowed`:** PowerShell 5.1 `Invoke-RestMethod` gửi `User-Agent: Mozilla/5.0...` bị Toxiproxy 2.9 chặn — luôn truyền `-UserAgent "ticketbox-lab"` hoặc dùng `curl.exe`.
- **Line ending cho `.sh`:** Các script trong `infrastructure/compose/postgres/` bắt buộc giữ `LF` (đã cấu hình trong `.gitattributes`).
- **Biến môi trường phiên PowerShell:** Nếu trước đó bạn từng set thủ công `$env:DATABASE_DIRECT_URL`, hãy xóa bằng `Remove-Item Env:\DATABASE_DIRECT_URL -ErrorAction SilentlyContinue` để script tự đọc giá trị từ file `.env`.
