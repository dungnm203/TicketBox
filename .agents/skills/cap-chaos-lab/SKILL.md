---
name: cap-chaos-lab
description: >-
  Use this skill when running CAP theorem experiments, simulating replica lag,
  network partitions, Redis outages, or verifying 503 COMMIT_STATUS_UNKNOWN
  recovery via Toxiproxy in Ticketbox.
---

# CAP & Toxiproxy Chaos Runbook

## Prerequisites
- Docker stack running (`pnpm infra:up`), all containers `healthy`.
- Toxiproxy proxies active on `http://localhost:8474`: `pg_primary` (`:15432`), `pg_replica` (`:15433`), `pg_replication` (`:15434`), `redis` (`:16379`).
- **Windows PowerShell 5.1 rule:** Always pass `-UserAgent "ticketbox-lab"` to `Invoke-RestMethod` (Toxiproxy 2.9 blocks default `Mozilla/5.0` User-Agent).

## Standard Chaos Scenarios

### 1. Check Baseline Health
```powershell
Invoke-RestMethod -UserAgent "ticketbox-lab" http://localhost:8474/proxies | ConvertTo-Json -Depth 3
docker exec ticketbox-pg-primary psql -U ticketbox -d ticketbox -c "SELECT application_name, state, sync_state, replay_lag FROM pg_stat_replication;"
```

### 2. Inject 2000ms Lag on `pg_replication` (Sync Latency & Replica Lag)
```powershell
$body = @{ name = "rep_lag"; type = "latency"; stream = "downstream"; attributes = @{ latency = 2000; jitter = 100 } } | ConvertTo-Json
Invoke-RestMethod -UserAgent "ticketbox-lab" -Method Post -Uri http://localhost:8474/proxies/pg_replication/toxics -ContentType "application/json" -Body $body
```
- Expected: CP `POST /orders` latency increases by ~2s; CP `GET /orders/:id` reads fresh data from Primary (`x-data-source: primary`); `oversell == 0`.

### 3. Partition `pg_replication` (CP Fail-Closed & `503 COMMIT_STATUS_UNKNOWN`)
```powershell
$body = @{ name = "rep_cut"; type = "timeout"; stream = "downstream"; attributes = @{ timeout = 0 } } | ConvertTo-Json
Invoke-RestMethod -UserAgent "ticketbox-lab" -Method Post -Uri http://localhost:8474/proxies/pg_replication/toxics -ContentType "application/json" -Body $body
```
- Expected:
  - Requests arriving after partition fail early (`503 PRIMARY_UNAVAILABLE`).
  - In-flight `COMMIT` interrupted returns `503 COMMIT_STATUS_UNKNOWN` (`Retry-After: 2`).
  - AP catalog reads still return `200` from Redis/Replica.
  - After removing toxic, retrying with the **same `Idempotency-Key`** executes the sync barrier and returns `201` + `Idempotent-Replayed: true`.

### 4. Partition `redis` or `pg_primary`
- Inject `timeout: 0` on `redis`: CP booking falls back to Primary with local concurrency cap (`oversell == 0`); AP reads fall back to Replica or stale cache with `Warning: 110`.
- Inject `timeout: 0` on `pg_primary`: CP writes fail closed (`503 PRIMARY_UNAVAILABLE`); AP reads remain available.

## Mandatory Cleanup (Always Run After Any Chaos Test)
Remove every injected toxic and verify invariants:
```powershell
foreach ($proxy in @("pg_primary", "pg_replica", "pg_replication", "redis")) {
  $toxics = Invoke-RestMethod -UserAgent "ticketbox-lab" "http://localhost:8474/proxies/$proxy/toxics"
  foreach ($t in $toxics) {
    Invoke-RestMethod -UserAgent "ticketbox-lab" -Method Delete "http://localhost:8474/proxies/$proxy/toxics/$($t.name)"
  }
}
```
