# BACKEND API DESIGN — Ticketbox

> NestJS 11 + Fastify 5 · stateless, chạy nhiều instance sau Nginx (`:4000`) · prefix `/api/v1` · OpenAPI tại `/api/docs`.
> Schema DB: [DATABASE_DESIGN.md](DATABASE_DESIGN.md).

---

## 1. Quy ước chung

### 1.1 Phân loại route theo CAP

| Nhãn | Ý nghĩa | Nguồn dữ liệu | Khi có sự cố |
|---|---|---|---|
| **CP** | Phải đúng tuyệt đối | `prismaPrimary()` | Từ chối an toàn: `503 PRIMARY_UNAVAILABLE` / `409` |
| **AP** | Cho phép dữ liệu hơi cũ | Redis cache → Replica → (Primary có rate limit) | Trả snapshot cũ + `Warning: 110 - "Response is Stale"` |

### 1.2 Request headers

| Header | Bắt buộc | Mô tả |
|---|---|---|
| `Authorization: Bearer <jwt>` | Route cần đăng nhập | JWT ký bằng `jose` |
| `x-dev-user: <userId>` | Chỉ khi `AUTH_MODE=dev` | Giả lập nhiều user khi test race |
| `Idempotency-Key: <uuid>` | Mọi mutation nghiệp vụ | Lưu trong `idempotency_record` |
| `x-admission-token: <jwt>` | `POST /orders` khi event bật waiting room | Token lấy từ waiting room |
| `x-lock-strategy` | Tùy chọn (chỉ lab) | `pessimistic_nowait` (mặc định) \| `pessimistic_skip_locked` \| `optimistic_cas` \| `redis_gate_db_commit` \| `serializable_ssi` |
| `x-request-id` | Tùy chọn | Nếu thiếu thì server tự sinh |

### 1.3 Response headers

| Header | Ví dụ |
|---|---|
| `x-request-id` | `01JF...` |
| `x-upstream-instance` | `api-2` |
| `x-data-source` | `primary` \| `replica` \| `cache` \| `stale-cache` |
| `x-replica-lag-ms` | `120` (chỉ dev/lab) |
| `x-lock-strategy` | strategy thực tế đã dùng |
| `Idempotent-Replayed: true` | Response được trả lại từ một request trước đó |
| `Retry-After` | Kèm `503`, `429` |

### 1.4 Format lỗi

```json
{
  "code": "SEAT_ALREADY_HELD",
  "message": "Ghế A-12 vừa được người khác giữ",
  "requestId": "01JF8Z...",
  "instanceId": "api-2",
  "details": { "eventSeatIds": [1012] }
}
```

| HTTP | `code` | Khi nào |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Body/params không hợp lệ (Zod) |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` | Thiếu `Idempotency-Key` |
| 401 | `UNAUTHENTICATED` | Thiếu hoặc sai token |
| 403 | `FORBIDDEN` / `ADMISSION_REQUIRED` | Không đủ quyền / chưa qua waiting room |
| 404 | `NOT_FOUND` | Không có hoặc không phải của user (không phân biệt, chống dò ID) |
| 409 | `SEAT_ALREADY_HELD` | `23505` hoặc ghế không còn `available` |
| 409 | `SEAT_CONFLICT` | `55P03` với `NOWAIT` |
| 409 | `CONCURRENCY_CONFLICT` | CAS thua / hết lượt retry `40001`, `40P01` |
| 409 | `SOLD_OUT` | `23514` hoặc Redis gate hết |
| 409 | `TICKET_LIMIT_EXCEEDED` | Vượt `event_max_tickets_per_user` |
| 409 | `INVALID_STATE_TRANSITION` | VD checkout một đơn đã `expired` |
| 409 | `IDEMPOTENCY_REQUEST_IN_PROGRESS` | Request cùng key đang xử lý (`Retry-After: 1`) |
| 410 | `HOLD_EXPIRED` | Hold hết hạn |
| 422 | `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH` | Cùng key nhưng body khác |
| 429 | `RATE_LIMITED` | Rate limit trên Redis |
| 503 | `SERVICE_BUSY` | Quá tải, `57014` statement timeout, đạt giới hạn đồng thời khi Redis down |
| 503 | `PRIMARY_UNAVAILABLE` | Mất kết nối Primary hoặc fail **trước** khi vào TX nghiệp vụ (chắc chắn chưa ghi) |
| 503 | `COMMIT_STATUS_UNKNOWN` | Timeout, đứt mạng hoặc `WARNING: canceling wait for synchronous replication` lúc đang `COMMIT`: TX **có thể** đã commit ở Primary — client **phải** retry cùng `Idempotency-Key` (`Retry-After: 2`) |

---

## 2. Tổng quan route

| # | Method | Path | Auth | CAP | Idem. | Mô tả |
|---|---|---|---|---|---|---|
| **Auth** |||||||
| 1 | POST | `/auth/login` | – | CP | – | Đăng nhập email/password → JWT |
| 2 | GET | `/auth/me` | user | CP | – | Thông tin user hiện tại |
| **Catalog** |||||||
| 3 | GET | `/events` | – | AP | – | Danh sách event (keyset pagination) |
| 4 | GET | `/events/:eventId` | – | AP | – | Chi tiết event + các khu + giá |
| 5 | GET | `/events/:eventId/seat-map` | – | AP | – | Trạng thái ghế/khu đứng (xấp xỉ) |
| 6 | GET | `/events/:eventId/seat-map/stream` | – | AP | – | SSE delta ghế realtime |
| **Waiting room** |||||||
| 7 | POST | `/events/:eventId/waiting-room/join` | user | AP | – | Vào hàng đợi |
| 8 | GET | `/events/:eventId/waiting-room/status` | user | AP | – | Vị trí trong hàng / nhận admission token |
| **Booking** |||||||
| 9 | POST | `/orders` | user | CP | ✅ | **Giữ ghế/vé** (TX1) → order `pending` |
| 10 | GET | `/orders/:orderId` | owner | CP | – | Chi tiết đơn (đọc Primary) |
| 11 | POST | `/orders/:orderId/checkout` | owner | CP | ✅ | Bắt đầu thanh toán → `payment_pending` |
| 12 | POST | `/orders/:orderId/cancel` | owner | CP | ✅ | Hủy đơn, nhả ghế |
| 13 | GET | `/me/orders` | user | CP | – | Đơn của tôi |
| 14 | GET | `/me/tickets` | user | CP | – | Vé của tôi |
| **Payment** |||||||
| 15 | POST | `/webhooks/payments/:provider` | HMAC | CP | provider event id | Nhận kết quả thanh toán |
| 16 | POST | `/mock-payments/:providerRef/complete` | dev | – | – | Giả lập cổng thanh toán (bắn webhook) |
| **Admin** |||||||
| 17 | POST | `/admin/events` | admin | CP | ✅ | Tạo event (`draft`) |
| 18 | POST | `/admin/events/:eventId/areas` | admin | CP | ✅ | Thêm khu + sinh ghế / tier |
| 19 | POST | `/admin/events/:eventId/publish` | admin | CP | – | `draft → on_sale`, warm cache + Redis gate |
| 20 | POST | `/admin/orders/:orderId/refund` | admin | CP | ✅ | Hoàn vé `confirmed → refunded` |
| 21 | GET | `/admin/events/:eventId/inventory` | admin | CP | – | Tồn kho chính xác từ Primary |
| 22 | POST | `/admin/reconciliation/run` | ops | CP | – | Đối soát Redis↔DB, payment↔order |
| **Lab (dev/lab, `ENABLE_CHAOS_ENDPOINTS=true`)** |||||||
| 23 | GET | `/lab/invariants` | ops | CP | – | Chạy các câu SQL kiểm tra bất biến |
| 24 | GET | `/lab/replication` | ops | CP | – | `pg_stat_replication`, lag, trạng thái sync |
| 25 | POST | `/lab/events/:eventId/reset` | ops | CP | – | Reset ghế/tier/hold của event để test lại |
| 26 | GET | `/lab/chaos/proxies` | ops | – | – | Liệt kê proxy Toxiproxy |
| 27 | POST | `/lab/chaos/proxies/:name/toxics` | ops | – | – | Thêm latency / timeout / cắt mạng |
| 28 | DELETE | `/lab/chaos/proxies/:name/toxics` | ops | – | – | Xóa mọi toxic (khôi phục) |
| **Ops (ngoài `/api/v1`)** |||||||
| 29 | GET | `/health/live` | – | – | – | Process còn sống (không gọi DB/Redis) |
| 30 | GET | `/health/ready` | – | – | – | Primary OK? + trạng thái Replica, Redis |
| 31 | GET | `/metrics` | internal | – | – | Prometheus |
| 32 | GET | `/api/docs` | – | – | – | Scalar / OpenAPI |

---

## 3. Chi tiết các route chính

### 3.1 `GET /events/:eventId/seat-map` (AP)

**Thứ tự đọc:** Redis `seatmap:{eventId}:v{n}` → (miss) single-flight rebuild từ **Replica** → (Replica lag quá `REPLICA_MAX_LAG_MS` hoặc mất kết nối) Primary có rate limit → (tất cả lỗi) snapshot cũ + `Warning`.

```json
// 200  x-data-source: cache
{
  "eventId": "0193...",
  "version": 1842,
  "generatedAt": "2026-12-06T06:30:00.120Z",
  "areas": [
    {
      "eventAreaId": 10, "name": "VIP", "type": "seated", "priceAmount": 2000000,
      "seats": [ { "eventSeatId": 1012, "row": "A", "number": 12, "status": "available" } ]
    },
    {
      "eventAreaId": 11, "name": "GA", "type": "standing", "priceAmount": 800000,
      "ticketTierId": 3, "remainingApprox": 412
    }
  ]
}
```

### 3.2 `GET /events/:eventId/seat-map/stream` (SSE)

```
event: seat.changed
data: {"version":1843,"changes":[{"eventSeatId":1012,"status":"held"}]}

event: tier.changed
data: {"version":1844,"ticketTierId":3,"remainingApprox":410}
```
Luồng: TX commit → `outbox_event` → worker relay → Redis Pub/Sub `seat-changes:{eventId}` → mọi API instance → SSE client. Client thấy `version` bị nhảy cóc thì gọi lại 3.1.

### 3.3 Waiting room

`POST /events/:eventId/waiting-room/join` → `ZADD NX wr:{eventId}:queue <now> <userId>`
```json
// 202
{ "position": 1532, "estimatedWaitSeconds": 90 }
```
`GET /events/:eventId/waiting-room/status`
```json
// 200: còn đợi
{ "status": "waiting", "position": 120 }
// 200: tới lượt
{ "status": "admitted", "admissionToken": "eyJ...", "expiresAt": "2026-12-06T06:35:00Z" }
```
Token: JWT `{ sub: userId, eventId, jti, exp: +5 phút }`. `jti` được đánh dấu đã dùng ở Redis (`SET NX`) khi `POST /orders` thành công.

### 3.4 `POST /orders`: giữ ghế (CP, TX1)

**Headers:** `Idempotency-Key`, `x-admission-token` (nếu bật waiting room), tùy chọn `x-lock-strategy`.

```json
// Request
{
  "eventId": "0193...",
  "seats": [1012, 1013],
  "tiers": [ { "ticketTierId": 3, "quantity": 2 } ]
}
```
Validate: `seats` ≤ 10 phần tử, không trùng; tổng số vé ≤ `event_max_tickets_per_user`; ít nhất 1 trong `seats` hoặc `tiers`.

**Các bước xử lý:**
1. Rate limit (Redis) → kiểm tra admission token.
2. Giành lease `idempotency_record` (chi tiết SQL xem [DATABASE_DESIGN §6.0](DATABASE_DESIGN.md#60-idempotency-lease-fencing--503-commit_status_unknown)):
   - key mới → `INSERT ... ON CONFLICT DO NOTHING` với `status = 'in_progress'`, `lock_token = uuid()`, `locked_until = NOW() + 30s`; nếu sync standby đã chết từ bước này → abort sớm trả `503 PRIMARY_UNAVAILABLE` (chưa đụng vào ghế);
   - đã `completed` → nếu `durability_verified = false` thì chạy sync barrier trước, rồi trả response cũ + `Idempotent-Replayed: true`;
   - đã `failed` → trả lại lỗi nghiệp vụ cũ + `Idempotent-Replayed: true`;
   - đang `in_progress` và `locked_until > NOW()` → `409 IDEMPOTENCY_REQUEST_IN_PROGRESS` (`Retry-After: 1`);
   - đang `in_progress` nhưng `locked_until <= NOW()` → tiếp quản lease bằng `FOR UPDATE NOWAIT` + `lock_token` mới (nếu TX cũ vẫn đang giữ row lock → `409 IDEMPOTENCY_REQUEST_IN_PROGRESS`);
   - hash body khác → `422 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`.
3. (Strategy `redis_gate_db_commit`) Lua giảm `gate:{eventId}:tier:{tierId}`, hết thì `409 SOLD_OUT` (không chạm DB).
4. TX trên Primary (chạy trên `pg` trực tiếp có `client.on('notice')`): sort `seats` tăng dần → lock/CAS theo strategy → cập nhật quota → INSERT `booking_order` + `seat_hold`/`tier_hold` → outbox `seat.changed` → audit → `UPDATE idempotency_record SET status = 'completed' WHERE id = $id AND lock_token = $token` → `COMMIT`.
5. Xử lý kết quả `COMMIT`:
   - `COMMIT` OK không có warning → trả `201`.
   - `WARNING: canceling wait for synchronous replication` hoặc timeout / đứt mạng lúc `COMMIT` → **giữ nguyên record**, trả `503 COMMIT_STATUS_UNKNOWN` + `Retry-After: 2`.
   - Lỗi tạm thời chắc chắn xảy ra **trước** `COMMIT` (retry tối đa 3 lần với `40P01`/`40001`, backoff + jitter) → xóa lease `in_progress` theo `lock_token` + bù Redis gate, trả lỗi để client retry ngay.

#### 3.4.1 Luồng `503 COMMIT_STATUS_UNKNOWN` & retry cùng `Idempotency-Key`

```mermaid
sequenceDiagram
    autonumber
    participant U as Client / Web UI
    participant API as API (pg + notice listener)
    participant P as PG Primary
    participant S as PG Sync Standby

    U->>API: POST /orders (Idempotency-Key: K1)
    API->>P: INSERT idempotency_record (in_progress, lock_token=T1, locked_until=+30s)
    API->>P: TX1: lock seats, insert order/holds, UPDATE idempotency=completed (WHERE token=T1) + COMMIT
    P--xS: WAL (mạng tới standby bị lag/đứt)
    Note over API,P: Timeout hoặc WARNING "canceling wait for synchronous replication"<br/>Order ĐÃ commit trên Primary, durability_verified = false
    API-->>U: 503 COMMIT_STATUS_UNKNOWN (Retry-After: 2)

    Note over U: Không đổi key, không coi là thất bại — retry sau 2s
    U->>API: POST /orders (CÙNG Idempotency-Key: K1)
    API->>P: SELECT idempotency_record (K1) -> status=completed, durability_verified=false
    API->>P: Sync barrier: UPDATE idempotency_record SET durability_verified=true (synchronous_commit=on)
    P->>S: WAL (standby đã hồi phục, nhận cả TX1 + barrier)
    S-->>P: flushed
    P-->>API: COMMIT OK
    API-->>U: 201 + Idempotent-Replayed: true (trả đúng đơn đã tạo)
```

> **Nếu TX1 cũ vẫn đang treo trong `COMMIT` khi client retry:** retry gặp `in_progress` (hoặc `FOR UPDATE NOWAIT` dính `55P03` sau khi hết `locked_until`) → nhận `409 IDEMPOTENCY_REQUEST_IN_PROGRESS` (`Retry-After: 1`) và tiếp tục retry cùng key `K1`.
> **Nếu API sập trước khi chạy TX1:** sau khi hết lease `locked_until` (30s), lần retry tiếp theo tiếp quản bằng `lock_token = T2` và thực thi TX1 mới; nếu instance cũ sống dậy muộn, điều kiện `WHERE lock_token = T1` sẽ trả 0 dòng và tự rollback.

```json
// 201
{
  "orderId": "0193a1...",
  "status": "pending",
  "expiresAt": "2026-12-06T06:40:00Z",
  "totalAmount": 5600000,
  "currency": "VND",
  "items": [
    { "type": "seat", "eventSeatId": 1012, "label": "VIP A-12", "priceAmount": 2000000 },
    { "type": "seat", "eventSeatId": 1013, "label": "VIP A-13", "priceAmount": 2000000 },
    { "type": "tier", "ticketTierId": 3, "quantity": 2, "unitPriceAmount": 800000 }
  ]
}
```
**Lỗi:** `409 SEAT_ALREADY_HELD | SEAT_CONFLICT | CONCURRENCY_CONFLICT | SOLD_OUT | TICKET_LIMIT_EXCEEDED`, `403 ADMISSION_REQUIRED`, `429`, `503`.

### 3.5 `POST /orders/:orderId/checkout` (CP)

- Điều kiện: order thuộc user, `pending`, `expires_at > NOW()`.
- TX: order → `payment_pending`, đặt `booking_order_payment_deadline_at = LEAST(expires_at + 5 phút, hạn cứng)`, hold → `payment_pending`, INSERT `payment(initiated)`.
- **Gọi cổng thanh toán NGOÀI transaction** để lấy `paymentUrl`. Nếu lỗi thì không rollback TX mà trả `503`, client retry cùng key sẽ thử tạo URL lại.

```json
// 200
{ "orderId": "0193a1...", "status": "payment_pending",
  "paymentId": 88, "paymentUrl": "http://localhost:4000/mock-pay/PAY_88",
  "paymentDeadlineAt": "2026-12-06T06:45:00Z" }
```
**Lỗi:** `410 HOLD_EXPIRED`, `409 INVALID_STATE_TRANSITION`.

### 3.6 `POST /orders/:orderId/cancel` (CP)

TX (`remote_apply`): order `pending | payment_pending → cancelled`, hold → `released`, ghế → `available`, `held_qty -= qty`, quota `-= qty`, outbox `seat.changed`.
Nếu đơn đã `cancelled` thì trả `200` với trạng thái hiện tại (idempotent). Nếu đã `confirmed` → `409 INVALID_STATE_TRANSITION` (phải đi qua luồng refund).

### 3.7 `GET /orders/:orderId`, `/me/orders`, `/me/tickets` (CP)

Luôn đọc **Primary** (read-your-writes): user vừa thanh toán xong phải thấy ngay vé của mình. `/me/*` dùng keyset pagination `?cursor=&limit=20`.

### 3.8 `POST /webhooks/payments/:provider` (CP, TX2)

```json
// Request (mock provider)
{ "providerEventId": "evt_9f2", "providerRef": "PAY_88", "status": "succeeded",
  "amount": 5600000, "currency": "VND", "occurredAt": "2026-12-06T06:41:10Z" }
```
1. Xác thực `x-webhook-signature` (HMAC-SHA256 trên raw body), sai → `401`.
2. `INSERT payment_webhook_event ... ON CONFLICT DO NOTHING`, trùng → `200 { "duplicate": true }`.
3. Đẩy job BullMQ `payment.process` (`jobId = providerEventId`) → trả `200` ngay.
4. Worker xử lý TX2 với `remote_apply` (chạy trên `pg` có `client.on('notice')`, xem [DATABASE_DESIGN §6.4](DATABASE_DESIGN.md#64-xác-nhận-tx2-webhook-succeeded-sync-remote_apply)):
   - `succeeded` + hold còn hiệu lực → `confirmed`, phát hành `ticket`, outbox `order.confirmed`, đánh dấu `payment_webhook_event = processed` trong **cùng TX2**.
   - `succeeded` + hold đã mất → `payment_received_seat_lost` → outbox `payment.refund_requested`.
   - `failed` → order quay về `pending` (nếu còn TTL) hoặc chờ sweeper.
   - Số tiền không khớp → không confirm, `audit_log` + cảnh báo.
   - **Timeout hoặc `WARNING: canceling wait for synchronous replication` ở TX2:** tuyệt đối **không** đánh dấu `failed` và **không** phát lệnh hoàn tiền; throw lỗi retryable để BullMQ chạy lại job. Lần retry thấy `payment_webhook_event = processed` → chỉ chạy sync barrier (`durability_verified = true`) rồi kết thúc sạch.
5. Primary mất kết nối ở bước 2 → trả `503` để provider tự gửi lại sau.

### 3.9 Admin

| Route | Body chính | Ghi chú |
|---|---|---|
| `POST /admin/events` | `{ venueId, name, startsAt, saleStartsAt, maxTicketsPerUser, holdTtlSeconds }` | Tạo `draft` |
| `POST /admin/events/:id/areas` | `{ name, type: "seated", priceAmount, rows: [{ row:"A", seats:20 }] }` hoặc `{ name, type: "standing", priceAmount, capacity }` | Sinh `event_seat` hàng loạt (`INSERT ... SELECT generate_series`) hoặc 1 `ticket_tier` |
| `POST /admin/events/:id/publish` | – | `draft → on_sale`; dựng snapshot seat map và Redis gate `= capacity - sold - held` |
| `POST /admin/orders/:id/refund` | `{ reason }` | TX `remote_apply`: hold → `released`, ticket → `void`, ghế → `available`, outbox `payment.refund_requested` |
| `GET /admin/events/:id/inventory` | – | Đếm chính xác trên Primary: available / held / sold theo khu |
| `POST /admin/reconciliation/run` | `{ scope: "redis_gate" \| "payments" }` | Đẩy job vào worker, trả `202 { jobId }` |

### 3.10 Lab & Chaos

`GET /lab/invariants`
```json
{ "ok": true, "checkedAt": "...", "violations": {
    "seatMultiHold": 0, "tierOverCapacity": 0, "seatHoldMismatch": 0 } }
```
`GET /lab/replication`
```json
{ "synchronousCommit": "on", "synchronousStandbyNames": "ANY 1 (replica_1, replica_2)",
  "replicas": [ { "name": "replica_1", "state": "streaming", "syncState": "quorum",
                  "replayLagMs": 4 } ] }
```
`POST /lab/chaos/proxies/:name/toxics` (`name`: `pg_primary` | `pg_replica` | `pg_replication` | `redis`)
```json
{ "type": "latency", "attributes": { "latency": 2000, "jitter": 100 } }
{ "type": "timeout", "attributes": { "timeout": 0 } }          // cắt mạng hoàn toàn
```
Endpoint này chỉ chuyển tiếp tới Toxiproxy (`:8474`). Khi `NODE_ENV=production` route không được đăng ký.

---

## 4. Luồng đặt vé end-to-end

```mermaid
sequenceDiagram
    autonumber
    participant U as Web UI
    participant LB as Nginx
    participant API as API (api-1..3)
    participant R as Redis
    participant P as PG Primary
    participant S as PG Sync Replica
    participant W as Worker
    participant PSP as Payment (mock)

    U->>LB: GET /events/:id/seat-map
    LB->>API: route
    API->>R: GET seatmap snapshot
    R-->>API: hit
    API-->>U: 200 (x-data-source: cache)

    U->>API: POST /orders (Idempotency-Key, admission token)
    API->>R: rate limit + verify token
    API->>P: TX1: lock seats, insert order/holds/outbox
    P->>S: WAL (synchronous_commit = on)
    S-->>P: flushed
    P-->>API: COMMIT
    API-->>U: 201 pending, expiresAt

    U->>API: POST /orders/:id/checkout
    API->>P: TX: payment_pending, insert payment
    API->>PSP: create payment (ngoài TX)
    API-->>U: paymentUrl

    U->>PSP: thanh toán
    PSP->>API: POST /webhooks/payments/mock (HMAC)
    API->>P: insert payment_webhook_event (dedupe)
    API->>R: BullMQ payment.process
    API-->>PSP: 200

    W->>R: lấy job
    W->>P: TX2: confirm + ticket + outbox (remote_apply)
    P->>S: WAL
    S-->>P: applied
    P-->>W: COMMIT
    W->>P: outbox relay (SKIP LOCKED)
    W->>R: PUBLISH seat-changes, job gửi vé
    R-->>API: Pub/Sub
    API-->>U: SSE seat.changed
```

---

## 5. Hành vi khi có sự cố (theo route)

| Sự cố (Toxiproxy) | Catalog / seat-map (AP) | `POST /orders`, checkout, cancel (CP) | Webhook / confirm (CP) |
|---|---|---|---|
| Redis mất | Đọc Replica, hoặc snapshot cũ + `Warning` | Bỏ qua gate/rate limit Redis, giới hạn đồng thời trong từng instance → Primary; quá giới hạn → `503 SERVICE_BUSY` | Webhook ghi DB rồi xử lý luôn trong request (không qua BullMQ) |
| Replica lag 2000ms | Dữ liệu cũ, `x-replica-lag-ms` hiện rõ | Không ảnh hưởng đọc (đọc Primary), **commit chậm thêm ~2s** do sync | Chậm hơn tương ứng |
| Mất mọi sync standby | Bình thường (Redis / Replica còn) | Đã mất từ trước → fail sớm ở bước acquire lease (`503 PRIMARY_UNAVAILABLE`). Mất giữa lúc `COMMIT` → `503 COMMIT_STATUS_UNKNOWN` + client retry cùng `Idempotency-Key` | Worker throw `CommitStatusUnknownError` → BullMQ retry cùng `providerEventId` + sync barrier, không refund |
| Mất Primary | Vẫn phục vụ từ Redis / Replica | `503 PRIMARY_UNAVAILABLE` | `503`, provider retry |

---

## 6. Cấu trúc module (`apps/api/src/modules`)

| Module | Route | Phụ thuộc |
|---|---|---|
| `auth` | `/auth/*` | `app_user`, `jose` |
| `catalog` | `/events*` (GET) | Replica, Redis |
| `waiting-room` | `/events/:id/waiting-room/*` | Redis |
| `booking` | `/orders*`, `/me/*` | Primary, `idempotency`, `inventory` |
| `inventory` | (nội bộ) lock strategies, quota | Primary, Redis gate |
| `payment` | `/webhooks/*`, `/mock-payments/*` | Primary, BullMQ |
| `admin` | `/admin/*` | `catalog`, `inventory`, `booking` |
| `lab` | `/lab/*` | Primary, Toxiproxy |
| `health` / `metrics` | `/health/*`, `/metrics` | Primary, Replica, Redis |

Worker (`apps/worker`): `hold-sweeper`, `outbox-relay`, `payment-processor`, `ticket-issuer`, `refund-processor`, `reconciliation`.
