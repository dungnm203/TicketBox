# DOCKER COMPOSE — Chạy DB & Hạ tầng cục bộ (Ticketbox)

Tài liệu hướng dẫn dựng toàn bộ hạ tầng dữ liệu bằng **1 lệnh Docker Compose** mà không cần cài đặt hay cấu hình PostgreSQL/replication thủ công:
- **PostgreSQL 17 Primary** (RW / CP, mặc định `synchronous_commit = on`, xem [ADR-0001](adr/0001-synchronous-replication.md))
- **PostgreSQL 17 Streaming Sync Replica** (`replica_1`, tự động `pg_basebackup` và stream WAL qua Toxiproxy)
- **PgBouncer** (`transaction` pooling mode, trỏ qua Toxiproxy → Primary)
- **Redis 7** (`noeviction` cho BullMQ, cache AP, rate limit, Lua gate, Pub/Sub)
- **Toxiproxy** (điều khiển latency / network partition phục vụ test CAP)
- Tùy chọn: **Replica thứ 2** (profile `ha`) và **Prometheus + Grafana** (profile `observability`)

---

## 1. Kiến trúc kết nối trong Docker

```mermaid
flowchart LR
    App["apps/api & apps/worker"]
    PGB["PgBouncer :6432\n(transaction mode)"]
    TP_P["Toxiproxy :15432\n(pg_primary)"]
    TP_R["Toxiproxy :15433\n(pg_replica)"]
    TP_W["Toxiproxy :15434\n(pg_replication)"]
    TP_RD["Toxiproxy :16379\n(redis)"]
    PGP[("PG 17 Primary :5435\nsynchronous_commit = on")]
    PGR[("PG 17 Replica :5433\napplication_name = replica_1")]
    RD[("Redis 7 :6379\nnoeviction")]

    App -- "CP (ghi / đọc chính xác)" --> PGB
    PGB --> TP_P --> PGP
    App -- "AP (đọc replica)" --> TP_R --> PGR
    App -- "Cache / Queue / RateLimit" --> TP_RD --> RD
    PGR -. "WAL streaming (sync)" .-> TP_W --> PGP
```

### Bảng port mặc định

| Service | Container | Port host | Ghi chú |
|---|---|---|---|
| `postgres-primary` | `ticketbox-pg-primary` | `5435` | DB chính (dùng trực tiếp cho `db:migrate` / `psql`, tránh trùng port `5432` local) |
| `postgres-replica` | `ticketbox-pg-replica` | `5433` | Streaming Sync Standby (`replica_1`) |
| `postgres-replica-2` *(profile `ha`)* | `ticketbox-pg-replica-2` | `5434` | Standby thứ 2 (`replica_2`) |
| `pgbouncer` | `ticketbox-pgbouncer` | `6432` | Connection pooler `transaction` mode cho API/Worker |
| `redis` | `ticketbox-redis` | `6379` | Redis 7 (`appendonly yes`, `noeviction`) |
| `toxiproxy` | `ticketbox-toxiproxy` | `8474`, `15432`, `15433`, `15434`, `16379` | Control API (`8474`) + 4 proxy chaos |
| `prometheus` / `grafana` *(profile `observability`)* | `ticketbox-prometheus` / `ticketbox-grafana` | `9090` / `3001` | Giám sát metrics khi chạy k6 |

---

## 2. Cấu trúc file hạ tầng

```text
infrastructure/compose/
├── docker-compose.yml              # Toàn bộ topology DB + Redis + PgBouncer + Toxiproxy
├── .env.example                    # Biến môi trường mẫu (credentials, ports, pool size)
├── postgres/
│   ├── init-primary.sh             # Tự động tạo user replicator, replication slot, bật sync replication
│   └── entrypoint-replica.sh       # Tự động pg_basebackup qua Toxiproxy và gắn application_name
├── toxiproxy/
│   └── toxiproxy.json              # Khai báo sẵn 4 proxy (pg_primary, pg_replica, pg_replication, redis)
└── prometheus/
    └── prometheus.yml              # Scrape /metrics từ các API instance
```

> **Cơ chế tránh treo lúc khởi tạo lần đầu:** `init-primary.sh` chỉ ghi `synchronous_standby_names` vào `postgresql.conf` **sau khi** chạy xong các lệnh SQL `initdb.d`. Khi Primary khởi động thật, Replica tự chạy `pg_basebackup` qua `toxiproxy:15434` rồi nối vào với `application_name=replica_1` → Primary chuyển ngay sang `sync_state = sync`.

---

## 3. Khởi chạy (Windows PowerShell)

### 3.1 Dựng stack chuẩn (1 Primary + 1 Sync Replica + PgBouncer + Redis + Toxiproxy)

```powershell
# (Tùy chọn) Tạo file .env riêng nếu muốn đổi port/mật khẩu
Copy-Item infrastructure/compose/.env.example infrastructure/compose/.env

# Khởi chạy toàn bộ hạ tầng DB
docker compose -f infrastructure/compose/docker-compose.yml up -d

# Xem trạng thái healthcheck (chờ tất cả chuyển sang healthy)
docker compose -f infrastructure/compose/docker-compose.yml ps
```

### 3.2 Dựng kèm Prometheus + Grafana (`observability`)

```powershell
docker compose -f infrastructure/compose/docker-compose.yml --profile observability up -d
```

### 3.3 Dựng 2 Replica để test quorum `ANY 1 (replica_1, replica_2)` (`ha`)

Trong `infrastructure/compose/.env`, đổi:
```env
PG_SYNCHRONOUS_STANDBY_NAMES=ANY 1 (replica_1, replica_2)
```
Sau đó reset volume cũ (nếu đã từng chạy với cấu hình 1 replica) và dựng lại:
```powershell
docker compose -f infrastructure/compose/docker-compose.yml --profile ha down -v
docker compose -f infrastructure/compose/docker-compose.yml --profile ha up -d
```

---

## 4. Kiểm tra DB đã chạy đúng

### 4.1 Kiểm tra sync replication trên Primary

```powershell
docker exec ticketbox-pg-primary psql -U ticketbox -d ticketbox -c "SHOW synchronous_commit; SHOW synchronous_standby_names;"
docker exec ticketbox-pg-primary psql -U ticketbox -d ticketbox -c "SELECT application_name, state, sync_state, write_lag, flush_lag, replay_lag FROM pg_stat_replication;"
```
Kết quả kỳ vọng:
- `synchronous_commit = on`, `synchronous_standby_names = FIRST 1 (replica_1)`
- `application_name = replica_1`, `state = streaming`, `sync_state = sync` (hoặc `quorum` khi dùng `ANY 1`).

### 4.2 Kiểm tra Replica đang ở chế độ read-only standby

```powershell
docker exec ticketbox-pg-replica psql -U ticketbox -d ticketbox -c "SELECT pg_is_in_recovery();"
```
Kết quả kỳ vọng: `t`.

### 4.3 Kiểm tra PgBouncer connection pools

```powershell
docker exec ticketbox-pg-primary psql "postgresql://ticketbox:ticketbox_dev_pass@pgbouncer:6432/pgbouncer" -c "SHOW POOLS;"
```

### 4.4 Kiểm tra Toxiproxy proxies

> Lưu ý: Toxiproxy 2.9 chặn `User-Agent` bắt đầu bằng `Mozilla/5.0` (mặc định của PowerShell 5.1 `Invoke-RestMethod`), nên luôn truyền `-UserAgent "ticketbox-lab"` (hoặc dùng `curl.exe`).

```powershell
Invoke-RestMethod -UserAgent "ticketbox-lab" http://localhost:8474/proxies | ConvertTo-Json -Depth 4
```
Phải thấy đủ 4 proxy: `pg_primary`, `pg_replica`, `pg_replication`, `redis`.

### 4.5 Kiểm tra Redis

```powershell
docker exec ticketbox-redis redis-cli ping
```
Kết quả kỳ vọng: `PONG`.

---

## 5. Chuỗi kết nối cho `apps/api` và `apps/worker`

```env
# Ghi & đọc CP qua PgBouncer (đi qua toxiproxy:15432 -> Primary)
DATABASE_URL=postgresql://ticketbox:ticketbox_dev_pass@localhost:6432/ticketbox?pgbouncer=true

# Kết nối trực tiếp Primary (chỉ dùng cho migration, LISTEN/NOTIFY hoặc debug)
DATABASE_DIRECT_URL=postgresql://ticketbox:ticketbox_dev_pass@localhost:5435/ticketbox

# Đọc AP qua Toxiproxy -> Replica (có thể bơm lag / cắt mạng để test CAP)
DATABASE_REPLICA_URL=postgresql://ticketbox:ticketbox_dev_pass@localhost:15433/ticketbox

# Redis qua Toxiproxy (có thể cắt mạng để test fallback CP/AP)
REDIS_URL=redis://localhost:16379

# Toxiproxy Control API (cho /api/v1/lab/chaos/*)
TOXIPROXY_URL=http://localhost:8474
```

> Nếu muốn kết nối trực tiếp bỏ qua Toxiproxy khi dev bình thường: đổi `15433` → `5433` (Replica) và `16379` → `6379` (Redis).

---

## 6. Thử nghiệm nhanh CAP & `COMMIT_STATUS_UNKNOWN` bằng Toxiproxy

### Bơm độ trễ 2000ms vào đường replication (`pg_replication`)
Quan sát thời gian `COMMIT` tăng thêm ~2 giây do sync replication:
```powershell
$body = @{ name = "rep_lag"; type = "latency"; stream = "downstream"; attributes = @{ latency = 2000; jitter = 100 } } | ConvertTo-Json
Invoke-RestMethod -UserAgent "ticketbox-lab" -Method Post -Uri http://localhost:8474/proxies/pg_replication/toxics -ContentType "application/json" -Body $body
```

### Cắt hoàn toàn mạng replication (`pg_replication`)
Quan sát `POST /orders` trả `503 PRIMARY_UNAVAILABLE` / `503 COMMIT_STATUS_UNKNOWN` trong khi catalog AP vẫn trả `200`:
```powershell
$body = @{ name = "rep_cut"; type = "timeout"; stream = "downstream"; attributes = @{ timeout = 0 } } | ConvertTo-Json
Invoke-RestMethod -UserAgent "ticketbox-lab" -Method Post -Uri http://localhost:8474/proxies/pg_replication/toxics -ContentType "application/json" -Body $body
```

### Gỡ toxic (khôi phục mạng bình thường)
```powershell
Invoke-RestMethod -UserAgent "ticketbox-lab" -Method Delete -Uri http://localhost:8474/proxies/pg_replication/toxics/rep_lag
Invoke-RestMethod -UserAgent "ticketbox-lab" -Method Delete -Uri http://localhost:8474/proxies/pg_replication/toxics/rep_cut
```

---

## 7. Dừng, xem log & reset sạch DB

```powershell
# Xem log Primary & Replica
docker compose -f infrastructure/compose/docker-compose.yml logs -f postgres-primary postgres-replica

# Dừng container (giữ lại dữ liệu trong volume)
docker compose -f infrastructure/compose/docker-compose.yml down

# Xóa toàn bộ container + volume để dựng lại DB trắng từ đầu
docker compose -f infrastructure/compose/docker-compose.yml --profile ha --profile observability down -v
```

---

## 8. Lưu ý quan trọng khi vận hành

1. **Line ending trên Windows:** Hai file `infrastructure/compose/postgres/*.sh` bắt buộc dùng **LF (`\n`)**, không đổi sang CRLF (`\r\n`) để tránh lỗi `\r: not found` trong container Alpine.
2. **PgBouncer `transaction` mode:** Không chạy `SET` ở cấp session (luôn dùng `SET LOCAL` trong transaction), không dùng `pg_advisory_lock` (dùng `pg_advisory_xact_lock`), và chạy SQL migration qua `DATABASE_DIRECT_URL` (`:5435`).
3. **Redis `noeviction`:** Bắt buộc giữ nguyên để BullMQ không bị mất job thanh toán/outbox khi đầy RAM.
4. **Học tập failover thủ công:** Để mô phỏng Primary chết, chạy `docker stop ticketbox-pg-primary` (fencing Primary cũ) rồi promote Replica bằng `docker exec -u postgres ticketbox-pg-replica pg_ctl promote -D /var/lib/postgresql/data`. Sau bài test chạy `down -v` để dựng lại topology sạch.
5. **Trùng port `5432` với PostgreSQL cài sẵn trên Windows:** Mặc định `postgres-primary` đã map ra port host **`5435`** (bên trong mạng Docker vẫn là `5432`) để không xung đột với PostgreSQL local trên máy. Nếu muốn đổi port khác, chỉnh `PG_PRIMARY_PORT` trong `infrastructure/compose/.env`.
