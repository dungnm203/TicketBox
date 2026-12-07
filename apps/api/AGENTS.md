# API Rules (`apps/api`)

Luật bổ sung khi làm việc trong `apps/api` (kế thừa mọi bất biến trong `AGENTS.md` gốc).

## 1. Bounded Context & Thin Controllers
- Tổ chức theo `src/modules/<context>/{api,application,domain}`. Không truy cập chéo nội bộ module khác; giao tiếp qua exported application service, `@ticketbox/contracts` hoặc `outbox_event`.
- HTTP controller chỉ parse input (`ZodPipe` với schema từ `@ticketbox/contracts`), gọi application service và gắn response headers. Lock ordering, retry policy, idempotency và state machine đặt ở `application` / `domain`.

## 2. CP vs AP Routing & Diagnostic Headers
- Luồng **CP** (`/orders*`, `/me/*`, `/webhooks/*`, `/admin/*`, `/lab/*`): bắt buộc dùng `runCpTransaction()` (`pg` trực tiếp) hoặc `prismaPrimary()`. Fail-closed `503 PRIMARY_UNAVAILABLE` khi Primary không sẵn sàng.
- Luồng **AP** (`GET /events*`, `GET /events/:id/seat-map`): đọc Redis cache → `prismaReplica()`, có circuit breaker khi lag `> REPLICA_MAX_LAG_MS`, fallback snapshot cũ kèm `Warning: 110 - "Response is Stale"`.
- Mọi response phải gắn: `x-request-id`, `x-upstream-instance`, `x-data-source` (`primary | replica | cache | stale-cache`), và `x-lock-strategy` trên các endpoint booking.

## 3. Idempotency & `503 COMMIT_STATUS_UNKNOWN`
- Mọi mutation nghiệp vụ bắt buộc có `Idempotency-Key` (validate bằng `IdempotencyKeySchema`).
- Dùng `canonicalizePayload` từ `@ticketbox/contracts` + SHA-256 để tính `idempotency_record_request_hash`; khác payload → `422 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`.
- Đóng dấu `idempotency_record_status = 'completed'` **bên trong cùng TX nghiệp vụ**, có fencing `WHERE idempotency_record_lock_token = $token AND idempotency_record_status = 'in_progress'`.
- Khi `runCpTransaction` ném `CommitStatusUnknownError`: **không** xóa hay đánh dấu `failed` cho `idempotency_record`, trả `503 COMMIT_STATUS_UNKNOWN` + `Retry-After: 2`.
- Khi replay một record `completed` có `idempotency_record_durability_verified = false`: chạy sync barrier `UPDATE` trước khi trả `201/200` + `Idempotent-Replayed: true`.

## 4. Errors, Auth & Chaos Guard
- Chỉ throw `DomainError(code, message, status, details)` với mã từ `ERROR_CODES` trong `@ticketbox/contracts`; tuyệt đối không để lọt lỗi SQL/Prisma hay stack trace ra client.
- IDOR: mọi truy vấn `/orders/:orderId` phải kèm `AND user_id = $currentUser`; không sở hữu trả `404 NOT_FOUND` (không tiết lộ đơn có tồn tại hay không).
- Route `/lab/chaos/*` tuyệt đối không đăng ký khi `NODE_ENV=production` và chỉ bật khi `ENABLE_CHAOS_ENDPOINTS=true`.
