# Database Layer Rules (`packages/database`)

Luật bổ sung khi làm việc trong `packages/database` và `database/migrations/` (kế thừa `AGENTS.md` gốc).

## 1. Schema Single Source of Truth
- **Cấm tuyệt đối `prisma migrate`.** Mọi thay đổi schema phải tạo cặp `database/migrations/NNNN_<desc>.up.sql` và `.down.sql`.
- Sau khi viết SQL migration, cập nhật đồng bộ `prisma/schema.prisma` (giữ nguyên tên bảng, cột, index, FK) rồi chạy `pnpm db:generate`.
- Không sửa nội dung file migration đã áp dụng (runner `src/migrate.ts` kiểm tra SHA-256 checksum).

## 2. PostgreSQL 17 & PgBouncer (`transaction` mode)
- Đặt tên bảng số ít `snake_case`, PK `<table>_id`, cột nghiệp vụ có tiền tố tên bảng; chỉ cột audit (`created_at`, `updated_at`, `deleted_at`) không có tiền tố.
- Không chạy `SET` ở cấp session qua `DATABASE_URL` (`:6432`); luôn dùng `SET LOCAL` bên trong transaction.
- Migration và seed luôn kết nối trực tiếp Primary qua `DATABASE_DIRECT_URL` (`:5435`).

## 3. Sync Replication & `runCpTransaction`
- Mọi ghi CP cần phát hiện `WARNING: canceling wait for synchronous replication` phải đi qua `runCpTransaction()` trong `src/pg-pool.ts`.
- Mọi ràng buộc phòng thủ chiều sâu (partial unique index, `CHECK` constraints) phải có test kiểm chứng SQLSTATE (`23505`, `23514`) trong `test/db-integrity.test.ts`.
