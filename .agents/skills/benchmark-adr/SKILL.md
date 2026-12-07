---
name: benchmark-adr
description: >-
  Use this skill when benchmarking Ticketbox concurrency strategies, connection
  pool sizes, or sync vs async replication modes, and recording architectural
  decisions in docs/adr/.
---

# Benchmark & ADR Authoring Procedure

## Steps
1. **Define Controlled Variables:**
   - Keep topology, dataset size (seats/tiers), VUs, and duration identical across runs.
   - Reset event state cleanly between runs so results are reproducible.
2. **Capture Mandatory Metrics for Every Variant:**
   - Throughput (RPS), latency (`p50`, `p95`, `p99`), HTTP status breakdown (`201`, `409`, `429`, `503`, `500`).
   - PostgreSQL metrics: `db_tx_retry_total{sqlstate}`, PgBouncer `SHOW POOLS` saturation, `pg_stat_replication` lag.
   - Invariant check: `booking_oversell_detected_total == 0` and 0 leaked holds after TTL sweep.
3. **Write ADR in `docs/adr/NNNN-<slug>.md`:**
   - Check existing numbering in `docs/adr/` (e.g., `0001-synchronous-replication.md` → next is `0002-...`).
   - Sections: Trạng thái, Ngày, Bối cảnh, Thiết lập thực nghiệm, Kết quả đo (bảng số liệu), Quyết định, Hệ quả & Đánh đổi, Kiểm chứng.
4. **Update References:**
   - Link the new ADR from `AGENTS.md` and `README.md` if it changes a default strategy or replication policy.
