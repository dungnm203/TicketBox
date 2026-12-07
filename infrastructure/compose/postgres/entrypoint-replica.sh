#!/bin/sh
# Tự động bootstrap PostgreSQL 17 Streaming Standby từ Primary (đi qua Toxiproxy pg_replication:15434).
set -eu

PRIMARY_HOST="${PRIMARY_HOST:-toxiproxy}"
PRIMARY_PORT="${PRIMARY_PORT:-15434}"
REPLICATOR_USER="${POSTGRES_REPLICATOR_USER:-replicator}"
REPLICATOR_PASSWORD="${POSTGRES_REPLICATOR_PASSWORD:-replicator_dev_pass}"
REPLICA_NAME="${REPLICA_NAME:-replica_1}"
REPLICA_SLOT="${REPLICA_SLOT:-replica_1_slot}"

export PGPASSWORD="$REPLICATOR_PASSWORD"

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  echo "[${REPLICA_NAME}] Đang chờ Primary qua ${PRIMARY_HOST}:${PRIMARY_PORT}..."
  until pg_isready -h "$PRIMARY_HOST" -p "$PRIMARY_PORT" -U "$REPLICATOR_USER" >/dev/null 2>&1; do
    sleep 1
  done

  echo "[${REPLICA_NAME}] Chạy pg_basebackup từ ${PRIMARY_HOST}:${PRIMARY_PORT} (slot=${REPLICA_SLOT})..."
  rm -rf "${PGDATA:?}"/*
  pg_basebackup \
    -h "$PRIMARY_HOST" \
    -p "$PRIMARY_PORT" \
    -U "$REPLICATOR_USER" \
    -D "$PGDATA" \
    -Fp -Xs -P -R \
    -S "$REPLICA_SLOT"

  # Ghi đè primary_conninfo để gắn application_name khớp synchronous_standby_names trên Primary
  cat > "$PGDATA/postgresql.auto.conf" <<EOF
primary_conninfo = 'host=${PRIMARY_HOST} port=${PRIMARY_PORT} user=${REPLICATOR_USER} password=${REPLICATOR_PASSWORD} application_name=${REPLICA_NAME} sslmode=prefer'
primary_slot_name = '${REPLICA_SLOT}'
EOF

  # Tắt synchronous_standby_names trên standby (hữu ích nếu promote thủ công thành Primary mới)
  cat >> "$PGDATA/postgresql.conf" <<EOF

# Ticketbox Standby overrides
hot_standby = on
max_standby_streaming_delay = '30s'
synchronous_standby_names = ''
EOF

  chown -R postgres:postgres "$PGDATA"
  chmod 0700 "$PGDATA"
  echo "[${REPLICA_NAME}] Bootstrap hoàn tất."
fi

exec docker-entrypoint.sh postgres
