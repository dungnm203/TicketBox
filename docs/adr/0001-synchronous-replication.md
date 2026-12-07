# ADR-0001: Dùng synchronous replication cho PostgreSQL

- **Trạng thái:** Accepted (tạm thời; xem lại sau khi có số liệu benchmark)
- **Ngày:** 2026-12-06
- **Liên quan:** Problems_and_solutions.txt mục 35, 36

## Bối cảnh

Khi dùng async replication, Primary trả "COMMIT OK" trước khi WAL tới Replica. Nếu Primary sập ngay sau đó và Replica được đưa lên thay, các vé vừa bán sẽ mất (RPO > 0) và có thể bị bán lần hai cho người khác. Với hệ thống bán vé, đây là lỗi không chấp nhận được.

## Quyết định

```conf
# postgresql.conf (Primary)
wal_level = replica
synchronous_standby_names = 'ANY 1 (replica_1, replica_2)'   # 1 replica: 'FIRST 1 (replica_1)'
synchronous_commit = on                                       # mặc định cho mọi transaction ghi
```

- Mọi transaction ghi đợi ít nhất 1 standby **flush WAL** rồi mới trả kết quả → RPO = 0.
- Transaction quan trọng (confirm, payment webhook, cancel, refund) đặt thêm
  `SET LOCAL synchronous_commit = 'remote_apply'` → standby đã **áp dụng** dữ liệu, nên đọc từ Replica ngay sau đó vẫn thấy dữ liệu mới.
- Với 2 replica, dùng `ANY 1` để mất 1 replica vẫn ghi được. Chỉ khi mất **tất cả** sync standby thì Primary mới bị chặn ghi.

## Hệ quả

**Được:**
- Không mất vé đã xác nhận khi failover.
- Phù hợp với hướng CP của luồng đặt vé.

**Mất:**
- Mỗi lần commit chậm thêm 1 vòng mạng tới standby (đo bằng k6 và so sánh với async).
- Nếu mất mọi sync standby, commit bị treo (đúng hành vi CP). API phải xử lý an toàn theo giao thức **`503 COMMIT_STATUS_UNKNOWN` + retry cùng `Idempotency-Key`**:
  - **Standby đã mất trước khi vào TX nghiệp vụ:** bước giành lease `idempotency_record` (chạy dưới `synchronous_commit = on`) fail sớm → trả `503 PRIMARY_UNAVAILABLE` (chưa đụng vào ghế/đơn).
  - **Hủy hoặc timeout đúng lúc đang chờ sync `COMMIT`:** PostgreSQL **không rollback** (TX đã commit cục bộ trên Primary và phát `WARNING: canceling wait for synchronous replication`). Mọi TX CP chạy trên `pg` trực tiếp có `client.on('notice')` để bắt warning này → **không** xóa/đánh dấu `failed` cho `idempotency_record`, trả `503 COMMIT_STATUS_UNKNOWN` (`Retry-After: 2`).
  - **Client retry với cùng `Idempotency-Key`:**
    - `idempotency_record` được đóng dấu `completed` trong **cùng TX nghiệp vụ** kèm fencing token (`idempotency_record_lock_token`) và lease (`idempotency_record_locked_until = NOW() + 30s`).
    - Nếu TX cũ đã commit cục bộ (`durability_verified = false`), lần retry chạy **sync barrier** (`UPDATE idempotency_record SET idempotency_record_durability_verified = true` dưới mức sync của route) rồi mới trả `201/200` + `Idempotent-Replayed: true`. Nếu standby vẫn đứt mạng → tiếp tục trả `503 COMMIT_STATUS_UNKNOWN`.
    - Nếu API sập trước khi chạy TX nghiệp vụ, retry sau khi hết `locked_until` tiếp quản lease bằng `FOR UPDATE NOWAIT` + `lock_token` mới; instance cũ nếu tỉnh lại sẽ bị chặn bởi `WHERE lock_token = $oldToken`.
  - **Worker (TX2 confirm webhook):** timeout/warning → throw `CommitStatusUnknownError` để BullMQ retry, **tuyệt đối không** đánh dấu `failed` hay hoàn tiền; lần retry kiểm tra `payment_webhook_event_status = 'processed'` + sync barrier (`payment_webhook_event_durability_verified`).

## Ngoài phạm vi (hướng mở rộng)

- Tự động failover và fencing chống split-brain (Patroni + etcd). Trong lab: failover thủ công bằng `pg_ctl promote` trên replica, sau đó tắt hẳn Primary cũ trước khi trỏ app sang Primary mới.
- Benchmark so sánh `off` / `local` / `on` / `remote_apply`, ghi kết quả vào ADR mới.

## Kiểm chứng

| Test | Kỳ vọng |
|---|---|
| Toxiproxy `pg_replication` latency 2000ms | Thời gian `POST /orders` tăng thêm ~2s, `oversell == 0` |
| Toxiproxy cắt `pg_replication` trước request | `POST /orders` fail sớm ở bước lease → `503 PRIMARY_UNAVAILABLE`; catalog vẫn trả `200` |
| Toxiproxy làm `pg_replication` lag > timeout app giữa lúc `COMMIT`, sau đó gỡ toxic | Lần 1 trả `503 COMMIT_STATUS_UNKNOWN`; retry cùng `Idempotency-Key` sau khi gỡ toxic chạy sync barrier → `201` + `Idempotent-Replayed: true`, không giữ ghế ma, `oversell == 0` |
| Retry cùng `Idempotency-Key` khi `pg_replication` vẫn đang đứt sau lần 1 local-commit | Sync barrier tiếp tục fail → trả `503 COMMIT_STATUS_UNKNOWN` (không trả `201` sớm khi standby chưa có WAL) |
| Kill Primary ngay sau `201 confirmed`, promote replica | Order vẫn tồn tại trên Primary mới |
