# Worker Rules (`apps/worker`)

Luật bổ sung khi làm việc trong `apps/worker` (kế thừa `AGENTS.md` gốc).

## 1. Multi-Replica Safe Polling
- Mọi worker (`hold-sweeper`, `outbox-relay`, `reconciliation`) phải an toàn khi chạy nhiều replica song song.
- Luôn claim batch bằng `SELECT ... ORDER BY <pk> ASC FOR UPDATE SKIP LOCKED LIMIT 100` bên trong transaction ngắn (`SET LOCAL lock_timeout`, `SET LOCAL statement_timeout`).
- Không dùng session advisory lock (`pg_advisory_lock`) qua PgBouncer; dùng `pg_advisory_xact_lock` hoặc kết nối `DATABASE_DIRECT_URL` nếu cần tính năng cấp session.

## 2. Hold Expiry vs Checkout Confirm Race
- `hold-sweeper` quét:
  - `booking_order_status = 'pending' AND booking_order_expires_at <= NOW()`
  - `booking_order_status = 'payment_pending' AND booking_order_payment_deadline_at <= NOW()`
- Nhả ghế (`seat_hold -> expired`, `event_seat -> available`), giảm `ticket_tier_held_qty`, giảm `user_event_quota_used_qty`, ghi `outbox_event('seat.changed')` và `audit_log` **trong cùng 1 transaction**.

## 3. Payment Webhook Processor (TX2 `remote_apply`) & `CommitStatusUnknownError`
- Chạy TX2 qua `runCpTransaction(..., { syncCommit: 'remote_apply' })`.
- Cập nhật `payment_webhook_event_status = 'processed'` trong **cùng TX2** với `booking_order -> confirmed`, `ticket INSERT`, `outbox_event('order.confirmed')`.
- Khi bắt `CommitStatusUnknownError`: **tuyệt đối không** đánh dấu `failed` và **không** phát lệnh hoàn tiền — throw lỗi retryable để BullMQ chạy lại; lần retry kiểm tra `payment_webhook_event_status = 'processed'` và chạy sync barrier (`payment_webhook_event_durability_verified = true`).

## 4. At-Least-Once Idempotent Consumers
- Mọi consumer đọc từ BullMQ / Outbox (`ticket-issuer`, `refund-processor`) phải dedupe qua bảng `processed_event (processed_event_consumer, outbox_event_id)` hoặc `jobId` duy nhất.
