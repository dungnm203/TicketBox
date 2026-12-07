#!/bin/sh
# Chạy tự động 1 lần khi volume postgres-primary trống (docker-entrypoint-initdb.d).
# KHÔNG dùng `exit` ở cuối file vì trên Windows mount script có thể được source bởi docker-entrypoint.sh.

REPLICATOR_USER="${POSTGRES_REPLICATOR_USER:-replicator}"
REPLICATOR_PASSWORD="${POSTGRES_REPLICATOR_PASSWORD:-replicator_dev_pass}"
SYNC_COMMIT="${PG_SYNCHRONOUS_COMMIT:-on}"
SYNC_STANDBY_NAMES="${PG_SYNCHRONOUS_STANDBY_NAMES:-FIRST 1 (replica_1)}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

  DO \$\$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${REPLICATOR_USER}') THEN
      EXECUTE format('CREATE ROLE %I WITH REPLICATION LOGIN ENCRYPTED PASSWORD %L', '${REPLICATOR_USER}', '${REPLICATOR_PASSWORD}');
    END IF;
  END
  \$\$;

  SELECT pg_create_physical_replication_slot('replica_1_slot')
  WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = 'replica_1_slot');

  SELECT pg_create_physical_replication_slot('replica_2_slot')
  WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = 'replica_2_slot');
EOSQL

cat >> "$PGDATA/pg_hba.conf" <<EOF

# Ticketbox Docker replication & client access
host replication ${REPLICATOR_USER} 0.0.0.0/0 scram-sha-256
host replication ${REPLICATOR_USER} ::/0 scram-sha-256
host all all 0.0.0.0/0 scram-sha-256
host all all ::/0 scram-sha-256
EOF

# Ghi cấu hình replication SAU KHI chạy xong SQL initdb để không bị treo chờ standby lúc khởi tạo.
cat >> "$PGDATA/postgresql.conf" <<EOF

# Ticketbox Primary tuning & synchronous replication (ADR-0001)
listen_addresses = '*'
max_connections = 150
shared_preload_libraries = 'pg_stat_statements'
wal_level = replica
max_wal_senders = 10
max_replication_slots = 10
wal_keep_size = '256MB'
synchronous_commit = '${SYNC_COMMIT}'
synchronous_standby_names = '${SYNC_STANDBY_NAMES}'
log_min_duration_statement = 200
log_lock_waits = on
deadlock_timeout = '1s'
EOF
