# Minimal Web UI Rules (`apps/web`)

Luật bổ sung khi làm việc trong `apps/web` (kế thừa `AGENTS.md` gốc).

- Giao diện tối giản, tập trung hiển thị rõ trạng thái concurrency & CAP (không đầu tư trang trí cầu kỳ).
- Copy giao diện bằng tiếng Việt, hỗ trợ điều khiển bàn phím (accessible).
- Luôn hiển thị telemetry trực tiếp trên màn hình: `x-upstream-instance`, `x-data-source`, `x-replica-lag-ms`, `x-lock-strategy`, đồng hồ đếm ngược TTL từ `expiresAt` của server.
- Hành vi retry ở UI:
  - `409` (conflict/sold out): **không** tự động retry — hiển thị thông báo nghiệp vụ và refetch seat map.
  - `503 COMMIT_STATUS_UNKNOWN`: giữ nguyên `Idempotency-Key` cũ, hiện trạng thái *"Đang xác nhận kết quả..."* và tự động retry theo `Retry-After`.
- Không import module Node-only (`node:crypto`, `pg`, `@ticketbox/database`) vào `apps/web`; chỉ dùng `@ticketbox/contracts`.
