# DATABASE DESIGN — Ticketbox

> PostgreSQL 17 · 1 Primary + 1–2 Streaming Replicas (**sync replication**, xem [ADR-0001](adr/0001-synchronous-replication.md)) · PgBouncer `transaction` mode.
> Nguồn sự thật của schema: `database/migrations/*.sql`. Prisma chỉ map lại (không dùng `prisma migrate`).

---

## 1. Quy ước

| Quy ước | Ví dụ |
|---|---|
| Tên bảng: số ít, `snake_case` | `event_seat`, `booking_order` |
| PK: `<table>_id`, `BIGINT GENERATED ALWAYS AS IDENTITY` | `event_seat_id` |
| Cột nghiệp vụ có tiền tố là tên bảng | `event_seat_status`, `seat_hold_expires_at` |
| FK giữ nguyên tên PK được tham chiếu | `booking_order.user_id` → `app_user.user_id` |
| Cột audit không có tiền tố | `created_at`, `updated_at` |
| Thời gian | `TIMESTAMPTZ` (UTC), luôn lấy `NOW()` của DB |
| Tiền | `BIGINT` đơn vị nhỏ nhất (VND) + cột `*_currency` |
| Enum | `TEXT` + `CHECK (... IN (...))` (dễ migrate hơn kiểu `ENUM` native) |
| Mã công khai trả ra ngoài API | `UUID` v7 (`*_public_id`) để không lộ ID tuần tự |

---

## 2. ERD

```mermaid
erDiagram
    app_user ||--o{ booking_order : "đặt"
    app_user ||--o{ user_event_quota : "giới hạn vé"
    venue ||--o{ event : "tổ chức"
    event ||--o{ event_area : "chia khu"
    event ||--o{ user_event_quota : ""
    event_area ||--o{ event_seat : "khu ngồi có ghế"
    event_area ||--o| ticket_tier : "khu đứng có tồn kho"
    event ||--o{ booking_order : ""
    booking_order ||--o{ seat_hold : "giữ ghế"
    booking_order ||--o{ tier_hold : "giữ vé đứng"
    event_seat ||--o{ seat_hold : "lịch sử giữ"
    ticket_tier ||--o{ tier_hold : ""
    booking_order ||--o{ payment : "thanh toán"
    payment ||--o{ payment_webhook_event : "nhận webhook"
    booking_order ||--o{ ticket : "phát hành"
    event_seat |o--o{ ticket : ""
    ticket_tier |o--o{ ticket : ""

    app_user {
        bigint user_id PK
        uuid app_user_public_id UK
        text app_user_email UK
        text app_user_display_name
        text app_user_role "customer | admin | ops"
        timestamptz created_at
    }
    venue {
        bigint venue_id PK
        text venue_name
        text venue_address
    }
    event {
        bigint event_id PK
        uuid event_public_id UK
        bigint venue_id FK
        text event_name
        timestamptz event_starts_at
        timestamptz event_sale_starts_at
        text event_status "draft | on_sale | closed | cancelled"
        int event_max_tickets_per_user
        int event_hold_ttl_seconds
    }
    event_area {
        bigint event_area_id PK
        bigint event_id FK
        text event_area_name
        text event_area_type "seated | standing"
        bigint event_area_price_amount
        text event_area_currency
    }
    event_seat {
        bigint event_seat_id PK
        bigint event_area_id FK
        bigint event_id FK "denormalized cho index"
        text event_seat_row
        int event_seat_number
        text event_seat_status "available | held | sold | blocked"
        int event_seat_version "optimistic CAS"
    }
    ticket_tier {
        bigint ticket_tier_id PK
        bigint event_area_id FK,UK
        bigint event_id FK
        int ticket_tier_capacity
        int ticket_tier_sold_qty
        int ticket_tier_held_qty
        int ticket_tier_version
    }
    booking_order {
        bigint booking_order_id PK
        uuid booking_order_public_id UK
        bigint user_id FK
        bigint event_id FK
        text booking_order_status
        bigint booking_order_total_amount
        text booking_order_currency
        timestamptz booking_order_expires_at
        timestamptz booking_order_payment_deadline_at "hạn cứng khi payment_pending"
        int booking_order_version
    }
    seat_hold {
        bigint seat_hold_id PK
        bigint booking_order_id FK
        bigint event_seat_id FK
        bigint user_id FK
        text seat_hold_status "active | payment_pending | confirmed | released | expired"
        bigint seat_hold_price_amount "snapshot giá"
        timestamptz seat_hold_expires_at
    }
    tier_hold {
        bigint tier_hold_id PK
        bigint booking_order_id FK
        bigint ticket_tier_id FK
        int tier_hold_qty
        text tier_hold_status "active | payment_pending | confirmed | released | expired"
        bigint tier_hold_unit_price_amount
        timestamptz tier_hold_expires_at
    }
    user_event_quota {
        bigint user_id PK,FK
        bigint event_id PK,FK
        int user_event_quota_used_qty
        int user_event_quota_limit_qty
    }
    payment {
        bigint payment_id PK
        bigint booking_order_id FK
        text payment_provider "mock | vnpay | momo"
        text payment_provider_ref UK
        text payment_status "initiated | succeeded | failed | refunded"
        bigint payment_amount
        text payment_currency
    }
    payment_webhook_event {
        bigint payment_webhook_event_id PK
        text payment_webhook_event_provider
        text payment_webhook_event_provider_event_id UK
        bigint payment_id FK
        jsonb payment_webhook_event_payload
        text payment_webhook_event_status "received | processed | ignored | failed"
        int payment_webhook_event_attempt_count "số lần worker xử lý"
        boolean payment_webhook_event_durability_verified "đã qua sync barrier"
        timestamptz payment_webhook_event_processed_at
        timestamptz created_at
        timestamptz updated_at
    }
    ticket {
        bigint ticket_id PK
        text ticket_code UK
        bigint booking_order_id FK
        bigint event_seat_id FK "null nếu khu đứng"
        bigint ticket_tier_id FK "null nếu khu ngồi"
        text ticket_status "valid | void | used"
        timestamptz ticket_issued_at
    }
```

### Bảng hạ tầng (không quan hệ FK với nghiệp vụ)

```mermaid
erDiagram
    idempotency_record {
        bigint idempotency_record_id PK
        text idempotency_record_scope "order.create | order.checkout | order.cancel | order.refund"
        text idempotency_record_key
        bigint user_id
        text idempotency_record_request_hash "sha256 của body"
        text idempotency_record_status "in_progress | completed | failed"
        uuid idempotency_record_lock_token "fencing token mỗi lần chạy"
        text idempotency_record_locked_by "instanceId:requestId đang giữ lease"
        timestamptz idempotency_record_locked_until "hạn lease cho in_progress (mặc định +30s)"
        int idempotency_record_attempt_count "số lần thử / tiếp quản lease"
        boolean idempotency_record_durability_verified "đã xác nhận sync tới standby"
        int idempotency_record_http_status
        jsonb idempotency_record_response
        timestamptz idempotency_record_expires_at
        timestamptz created_at
        timestamptz updated_at
    }
    outbox_event {
        bigint outbox_event_id PK
        text outbox_event_aggregate_type "booking_order | event_seat | payment"
        bigint outbox_event_aggregate_id
        text outbox_event_type "order.confirmed | seat.changed | ..."
        jsonb outbox_event_payload
        text outbox_event_status "pending | dispatched | failed"
        int outbox_event_attempt_count
        timestamptz outbox_event_available_at
        timestamptz outbox_event_dispatched_at
    }
    processed_event {
        text processed_event_consumer PK
        bigint outbox_event_id PK
        timestamptz processed_at
    }
    audit_log {
        bigint audit_log_id PK
        text audit_log_entity_type
        bigint audit_log_entity_id
        text audit_log_from_status
        text audit_log_to_status
        text audit_log_actor "user:12 | worker:sweeper | webhook:mock"
        text audit_log_request_id
        jsonb audit_log_metadata
        timestamptz created_at
    }
```

### Mô hình khu vực

| `event_area_type` | Tồn kho nằm ở | Cách giữ chỗ | Lưới an toàn ở DB |
|---|---|---|---|
| `seated` | `event_seat` (1 dòng = 1 ghế) | `seat_hold` (1 dòng/ghế) | Partial unique index trên `seat_hold(event_seat_id)` |
| `standing` | `ticket_tier` (1 dòng/khu, đếm số lượng) | `tier_hold` (số lượng) | `CHECK sold + held <= capacity` |

Một `booking_order` gom tất cả hold của một lần đặt (có thể vừa có ghế ngồi vừa có vé đứng, nhưng chỉ thuộc 1 event).

---

## 3. State machines

### 3.1 `booking_order_status`

```mermaid
stateDiagram-v2
    [*] --> pending: POST /orders (TX1 hold)
    pending --> payment_pending: POST /orders/:id/checkout
    pending --> expired: sweeper (hết TTL)
    pending --> cancelled: user hủy
    payment_pending --> confirmed: webhook succeeded (TX2)
    payment_pending --> pending: webhook failed (còn TTL)
    payment_pending --> expired: sweeper (quá payment_deadline)
    payment_pending --> payment_received_seat_lost: webhook succeeded nhưng hold đã mất
    payment_received_seat_lost --> refunded: worker hoàn tiền
    confirmed --> refunded: admin hoàn vé
    expired --> [*]
    cancelled --> [*]
    refunded --> [*]
```

### 3.2 `event_seat_status` / `seat_hold_status` (đổi cùng nhau trong 1 transaction)

| Hành động | `seat_hold_status` | `event_seat_status` | Điều kiện trong `WHERE` |
|---|---|---|---|
| Giữ ghế | (INSERT) `active` | `available → held` | `event_seat_status = 'available'` |
| Bắt đầu thanh toán | `active → payment_pending` | `held` | `seat_hold_expires_at > NOW()` |
| Thanh toán thành công | `→ confirmed` | `held → sold` | `seat_hold_status IN ('active','payment_pending')` |
| Hủy / hết hạn | `→ released / expired` | `held → available` | `seat_hold_status IN ('active','payment_pending')` |
| Hoàn vé | (`confirmed` giữ nguyên làm lịch sử, ticket → `void`) | `sold → available` | `event_seat_status = 'sold'` |

> Khi hoàn vé, `seat_hold` cũ cần chuyển sang `released`, nếu không partial unique index sẽ chặn ghế bị bán lại. Thứ tự đúng: `seat_hold → released`, `ticket → void`, `event_seat → available`, tất cả trong 1 TX.

---

## 4. Ràng buộc chống race condition (DDL trích)

```sql
-- 4.1 Mỗi ghế tối đa 1 hold còn hiệu lực hoặc 1 vé đã bán
CREATE UNIQUE INDEX uq_seat_hold__active_seat
  ON seat_hold (event_seat_id)
  WHERE seat_hold_status IN ('active', 'payment_pending', 'confirmed');

-- 4.2 Mỗi ghế tối đa 1 vé hợp lệ (lưới an toàn thứ 2)
CREATE UNIQUE INDEX uq_ticket__valid_seat
  ON ticket (event_seat_id)
  WHERE event_seat_id IS NOT NULL AND ticket_status IN ('valid', 'used');

-- 4.3 Tồn kho khu đứng không âm, không vượt sức chứa
ALTER TABLE ticket_tier
  ADD CONSTRAINT ck_ticket_tier__non_negative
    CHECK (ticket_tier_sold_qty >= 0 AND ticket_tier_held_qty >= 0),
  ADD CONSTRAINT ck_ticket_tier__within_capacity
    CHECK (ticket_tier_sold_qty + ticket_tier_held_qty <= ticket_tier_capacity);

-- 4.4 Giới hạn vé mỗi user / event (chống write skew)
ALTER TABLE user_event_quota
  ADD CONSTRAINT ck_user_event_quota__within_limit
    CHECK (user_event_quota_used_qty BETWEEN 0 AND user_event_quota_limit_qty);

-- 4.5 Ghế thuộc đúng 1 vị trí trong khu
ALTER TABLE event_seat
  ADD CONSTRAINT uq_event_seat__position UNIQUE (event_area_id, event_seat_row, event_seat_number);

-- 4.6 Vé: hoặc ghế hoặc khu đứng
ALTER TABLE ticket
  ADD CONSTRAINT ck_ticket__seat_xor_tier
    CHECK ((event_seat_id IS NULL) <> (ticket_tier_id IS NULL));

-- 4.7 Idempotency (unique + lease/fencing + toàn vẹn response)
ALTER TABLE idempotency_record
  ADD CONSTRAINT uq_idempotency_record__scope_key
    UNIQUE (idempotency_record_scope, user_id, idempotency_record_key),
  ADD CONSTRAINT ck_idempotency_record__status
    CHECK (idempotency_record_status IN ('in_progress', 'completed', 'failed')),
  ADD CONSTRAINT ck_idempotency_record__attempt_count
    CHECK (idempotency_record_attempt_count >= 1),
  ADD CONSTRAINT ck_idempotency_record__response_when_done
    CHECK (
      idempotency_record_status = 'in_progress'
      OR (idempotency_record_http_status IS NOT NULL AND idempotency_record_response IS NOT NULL)
    );

-- 4.8 Webhook không xử lý trùng
ALTER TABLE payment_webhook_event
  ADD CONSTRAINT uq_payment_webhook_event__provider_event
    UNIQUE (payment_webhook_event_provider, payment_webhook_event_provider_event_id);
```

---

## 5. Index hiệu năng

| Index | Phục vụ |
|---|---|
| `event_seat (event_id, event_area_id, event_seat_row, event_seat_number) INCLUDE (event_seat_status)` | Seat map: Index-Only Scan theo event/khu |
| `event (event_status, event_starts_at)` | Danh sách event đang bán |
| `seat_hold (seat_hold_expires_at) WHERE seat_hold_status IN ('active','payment_pending')` | Sweeper quét hold hết hạn |
| `tier_hold (tier_hold_expires_at) WHERE tier_hold_status IN ('active','payment_pending')` | Sweeper (khu đứng) |
| `booking_order (user_id, created_at DESC)` | "Đơn của tôi" |
| `outbox_event (outbox_event_available_at) WHERE outbox_event_status = 'pending'` | Outbox relay `SKIP LOCKED` |
| `idempotency_record (idempotency_record_expires_at)` | Job dọn dẹp |
| `idempotency_record (idempotency_record_locked_until) WHERE idempotency_record_status = 'in_progress'` | Theo dõi lease bị treo / kẹt |
| `ticket (booking_order_id)` | Vé theo đơn |

> Không đặt index riêng trên `event_seat_status` để giữ **HOT update** (cột này đổi liên tục). Benchmark lại nếu seat map chậm.
> `event_seat`: `fillfactor = 85`, autovacuum riêng (`autovacuum_vacuum_scale_factor = 0.02`).

---

## 6. Các truy vấn cốt lõi

### 6.0 Idempotency lease, fencing & `503 COMMIT_STATUS_UNKNOWN`

Mọi mutation CP (và worker TX2) chạy trên `pg` trực tiếp (gắn `client.on('notice', ...)`) để bắt được cảnh báo `canceling wait for synchronous replication` của PostgreSQL.

**Bước 1 — Giành lease hoặc đọc kết quả cũ (trước TX nghiệp vụ):**
```sql
-- 1a. Thử tạo mới (synchronous_commit = on -> nếu standby đã chết từ trước thì fail sớm 503 PRIMARY_UNAVAILABLE)
INSERT INTO idempotency_record (
  idempotency_record_scope, user_id, idempotency_record_key,
  idempotency_record_request_hash, idempotency_record_status,
  idempotency_record_lock_token, idempotency_record_locked_by,
  idempotency_record_locked_until, idempotency_record_expires_at
)
VALUES (
  $scope, $userId, $key,
  $requestHash, 'in_progress',
  $lockToken, $instanceAndReqId,
  NOW() + INTERVAL '30 seconds', NOW() + INTERVAL '24 hours'
)
ON CONFLICT (idempotency_record_scope, user_id, idempotency_record_key) DO NOTHING
RETURNING idempotency_record_id, idempotency_record_lock_token;
```
Nếu không insert được dòng nào (key đã tồn tại), chạy `SELECT` kiểm tra:
- `request_hash <> $requestHash` → trả `422 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`.
- `status = 'completed'`:
  - `durability_verified = true` → trả ngay `http_status` + `response` kèm `Idempotent-Replayed: true`.
  - `durability_verified = false` → chạy **sync barrier** (bước 3 bên dưới) trước khi trả lại kết quả.
- `status = 'failed'` → trả lại `http_status` + `response` (lỗi nghiệp vụ xác định như `409`) kèm `Idempotent-Replayed: true`.
- `status = 'in_progress'`:
  - `locked_until > NOW()` → trả `409 IDEMPOTENCY_REQUEST_IN_PROGRESS` (`Retry-After: 1`).
  - `locked_until <= NOW()` → thử **tiếp quản lease** (lease takeover):
    ```sql
    BEGIN;
    SELECT idempotency_record_id, idempotency_record_status, idempotency_record_locked_until
    FROM idempotency_record
    WHERE idempotency_record_scope = $scope AND user_id = $userId AND idempotency_record_key = $key
    FOR UPDATE NOWAIT;   -- 55P03: TX cũ vẫn đang giữ row lock (vd đang chờ sync COMMIT) -> 409 IN_PROGRESS
    -- nếu status đã chuyển sang 'completed' trong lúc chờ -> chuyển sang luồng replay
    UPDATE idempotency_record
    SET idempotency_record_lock_token = $newLockToken,
        idempotency_record_locked_by = $instanceAndReqId,
        idempotency_record_locked_until = NOW() + INTERVAL '30 seconds',
        idempotency_record_attempt_count = idempotency_record_attempt_count + 1,
        updated_at = NOW()
    WHERE idempotency_record_id = $id
      AND idempotency_record_status = 'in_progress'
      AND idempotency_record_locked_until <= NOW();
    COMMIT;
    ```

**Bước 2 — Đóng dấu `completed` TRONG CÙNG TX nghiệp vụ (fencing bằng `lock_token`):**
```sql
UPDATE idempotency_record
SET idempotency_record_status = 'completed',
    idempotency_record_http_status = $httpStatus,
    idempotency_record_response = $responseJson,
    idempotency_record_durability_verified = false,
    updated_at = NOW()
WHERE idempotency_record_id = $id
  AND idempotency_record_lock_token = $lockToken
  AND idempotency_record_status = 'in_progress'
RETURNING idempotency_record_id;   -- 0 dòng: lease đã bị tiếp quản -> ROLLBACK toàn bộ TX!
```
- **COMMIT OK không có warning:** trả thẳng `201/200` (không tốn thêm round-trip trên happy path).
- **COMMIT có `WARNING: canceling wait for synchronous replication` (Cách A) hoặc timeout / đứt kết nối sau khi gửi COMMIT (Cách B):** **KHÔNG** xóa record, **KHÔNG** đánh dấu `failed` → trả `503 COMMIT_STATUS_UNKNOWN` + `Retry-After: 2`.
- **Lỗi tạm thời chắc chắn xảy ra TRƯỚC COMMIT** (VD hết lượt retry `40P01`/`40001`, timeout ở `SELECT`): `DELETE FROM idempotency_record WHERE idempotency_record_id = $id AND idempotency_record_lock_token = $lockToken AND idempotency_record_status = 'in_progress'` để lần retry tiếp theo chạy ngay không cần đợi 30s.

**Bước 3 — Sync barrier khi replay (`durability_verified = false`):**
```sql
-- Chạy dưới mức synchronous_commit của route ('on' hoặc 'remote_apply')
UPDATE idempotency_record
SET idempotency_record_durability_verified = true,
    updated_at = NOW()
WHERE idempotency_record_id = $id
  AND idempotency_record_status = 'completed';
```
Do LSN của WAL tăng đơn điệu, khi câu `UPDATE` này commit xong với xác nhận từ standby (không có warning), WAL của giao dịch nghiệp vụ trước đó **chắc chắn** cũng đã tới/áp dụng trên standby → an toàn trả `201/200` + `Idempotent-Replayed: true`. Nếu standby vẫn đứt mạng → tiếp tục trả `503 COMMIT_STATUS_UNKNOWN`.

### 6.1 Giữ ghế: `pessimistic_nowait`
```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';

SELECT event_seat_id, event_seat_status
FROM event_seat
WHERE event_seat_id = ANY($1::bigint[])     -- đã sort tăng dần
ORDER BY event_seat_id
FOR UPDATE NOWAIT;                          -- 55P03 -> 409 SEAT_CONFLICT
-- app kiểm tra tất cả = 'available', nếu không -> ROLLBACK, 409 SEAT_ALREADY_HELD

UPDATE user_event_quota SET user_event_quota_used_qty = user_event_quota_used_qty + $n
WHERE user_id = $u AND event_id = $e;       -- 23514 -> 409 TICKET_LIMIT_EXCEEDED

INSERT INTO booking_order (...) VALUES (...) RETURNING booking_order_id;
UPDATE event_seat SET event_seat_status = 'held', event_seat_version = event_seat_version + 1
WHERE event_seat_id = ANY($1);
INSERT INTO seat_hold (...) SELECT ...;     -- 23505 -> 409 (lưới an toàn)
INSERT INTO outbox_event (... 'seat.changed' ...);
INSERT INTO audit_log (...);
-- Chốt idempotency_record trong CÙNG TX (bước 2 mục 6.0)
UPDATE idempotency_record
SET idempotency_record_status = 'completed',
    idempotency_record_http_status = 201,
    idempotency_record_response = $responseJson,
    updated_at = NOW()
WHERE idempotency_record_id = $idemId
  AND idempotency_record_lock_token = $lockToken
  AND idempotency_record_status = 'in_progress'
RETURNING idempotency_record_id;            -- 0 dòng -> ROLLBACK
COMMIT;                                     -- synchronous_commit = on (mặc định), lắng nghe notice warning
```

### 6.2 Giữ ghế: `optimistic_cas`
```sql
UPDATE event_seat
SET event_seat_status = 'held', event_seat_version = event_seat_version + 1
WHERE event_seat_id = $1 AND event_seat_status = 'available' AND event_seat_version = $2
RETURNING event_seat_id;                    -- 0 dòng -> 409 CONCURRENCY_CONFLICT
```

### 6.3 Giữ vé đứng
```sql
UPDATE ticket_tier
SET ticket_tier_held_qty = ticket_tier_held_qty + $qty
WHERE ticket_tier_id = $1
  AND ticket_tier_sold_qty + ticket_tier_held_qty + $qty <= ticket_tier_capacity
RETURNING ticket_tier_id;                   -- 0 dòng -> 409 SOLD_OUT
```

### 6.4 Xác nhận (TX2, webhook succeeded): sync `remote_apply`
```sql
BEGIN;
SET LOCAL synchronous_commit = 'remote_apply';
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';

SELECT payment_webhook_event_status, payment_webhook_event_durability_verified
FROM payment_webhook_event
WHERE payment_webhook_event_id = $webhookEventId
FOR UPDATE;
-- Nếu đã 'processed':
--   - durability_verified = true -> COMMIT và kết thúc job (idempotent)
--   - durability_verified = false -> UPDATE durability_verified = true, COMMIT (sync barrier)

SELECT * FROM booking_order WHERE booking_order_id = $1 FOR UPDATE;
SELECT * FROM seat_hold WHERE booking_order_id = $1 ORDER BY event_seat_id FOR UPDATE;
-- kiểm tra: order 'payment_pending' và NOW() <= booking_order_payment_deadline_at
--   sai -> order 'payment_received_seat_lost' + outbox 'payment.refund_requested'

UPDATE seat_hold SET seat_hold_status = 'confirmed' WHERE booking_order_id = $1
  AND seat_hold_status IN ('active','payment_pending');
UPDATE event_seat SET event_seat_status = 'sold' WHERE event_seat_id = ANY($seats) AND event_seat_status = 'held';
UPDATE ticket_tier SET ticket_tier_held_qty = ticket_tier_held_qty - $q,
                       ticket_tier_sold_qty = ticket_tier_sold_qty + $q WHERE ticket_tier_id = $t;
UPDATE booking_order SET booking_order_status = 'confirmed', booking_order_version = booking_order_version + 1
  WHERE booking_order_id = $1 AND booking_order_status = 'payment_pending';
INSERT INTO ticket (...);
INSERT INTO outbox_event (... 'order.confirmed' ...);
UPDATE payment_webhook_event
SET payment_webhook_event_status = 'processed',
    payment_webhook_event_attempt_count = payment_webhook_event_attempt_count + 1,
    payment_webhook_event_durability_verified = false,
    payment_webhook_event_processed_at = NOW(),
    updated_at = NOW()
WHERE payment_webhook_event_id = $webhookEventId;
COMMIT;   -- chỉ trả về khi sync standby đã áp dụng WAL; nếu timeout/warning -> BullMQ retry, KHÔNG refund!
```

### 6.5 Sweeper (worker)
```sql
BEGIN;
SELECT booking_order_id FROM booking_order
WHERE (booking_order_status = 'pending' AND booking_order_expires_at <= NOW())
   OR (booking_order_status = 'payment_pending' AND booking_order_payment_deadline_at <= NOW())
ORDER BY booking_order_id
FOR UPDATE SKIP LOCKED
LIMIT 100;
-- với mỗi order: hold -> expired, seat -> available, tier held_qty -= qty,
-- quota used_qty -= qty, order -> expired, outbox 'seat.changed'
COMMIT;
```

### 6.6 Kiểm tra bất biến (dùng trong test và `/lab/invariants`)
```sql
-- Phải trả về 0 dòng
SELECT event_seat_id, COUNT(*) FROM seat_hold
WHERE seat_hold_status IN ('active','payment_pending','confirmed')
GROUP BY event_seat_id HAVING COUNT(*) > 1;

SELECT ticket_tier_id FROM ticket_tier
WHERE ticket_tier_sold_qty + ticket_tier_held_qty > ticket_tier_capacity;

-- event_seat và seat_hold phải khớp nhau
SELECT s.event_seat_id FROM event_seat s
LEFT JOIN seat_hold h ON h.event_seat_id = s.event_seat_id
  AND h.seat_hold_status IN ('active','payment_pending','confirmed')
WHERE (s.event_seat_status IN ('held','sold')) <> (h.seat_hold_id IS NOT NULL);
```

---

## 7. Replication & dữ liệu trên Redis (ngoài PostgreSQL)

| Thành phần | Cấu hình |
|---|---|
| Primary | `wal_level = replica`, `synchronous_standby_names = 'ANY 1 (replica_1, replica_2)'`, `synchronous_commit = on` |
| TX xác nhận / webhook / hủy / hoàn tiền | `SET LOCAL synchronous_commit = 'remote_apply'` |
| Replica | `hot_standby = on`, `primary_conninfo` đi **qua Toxiproxy** để giả lập đứt mạng replication |

| Redis key | Kiểu | Vai trò | Có quyền quyết định cuối cùng? |
|---|---|---|---|
| `wr:{eventId}:queue` | Sorted Set | Hàng đợi waiting room | Không |
| `gate:{eventId}:tier:{tierId}` | String counter | Lua pre-gate cho vé đứng | Không, đối soát lại từ DB |
| `seatmap:{eventId}:v{n}` | String JSON | Snapshot seat map (AP) | Không |
| `rl:{route}:{userId}` | Lua bucket | Rate limit | n/a |
| `bull:*` | BullMQ | Hàng đợi job | n/a |
| Kênh `seat-changes:{eventId}` | Pub/Sub | Đẩy delta xuống SSE | n/a |
