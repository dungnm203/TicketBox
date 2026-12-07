-- 0001_initial_schema.up.sql
-- Ticketbox initial PostgreSQL 17 schema (Concurrency, Scaling & CAP Lab)
-- Nguồn sự thật cho schema; chạy bên trong transaction bởi packages/database/src/migrate.ts

-- ============================================================================
-- 1. CORE DOMAIN TABLES
-- ============================================================================

CREATE TABLE app_user (
  user_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app_user_public_id UUID NOT NULL UNIQUE,
  app_user_email TEXT NOT NULL UNIQUE,
  app_user_password_hash TEXT NOT NULL,
  app_user_display_name TEXT NOT NULL,
  app_user_role TEXT NOT NULL DEFAULT 'customer',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  CONSTRAINT ck_app_user__role
    CHECK (app_user_role IN ('customer', 'admin', 'ops'))
);

CREATE TABLE venue (
  venue_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  venue_name TEXT NOT NULL,
  venue_address TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE event (
  event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_public_id UUID NOT NULL UNIQUE,
  venue_id BIGINT NOT NULL REFERENCES venue (venue_id),
  event_name TEXT NOT NULL,
  event_starts_at TIMESTAMPTZ NOT NULL,
  event_sale_starts_at TIMESTAMPTZ NOT NULL,
  event_status TEXT NOT NULL DEFAULT 'draft',
  event_max_tickets_per_user INT NOT NULL DEFAULT 4,
  event_hold_ttl_seconds INT NOT NULL DEFAULT 600,
  event_waiting_room_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_event__status
    CHECK (event_status IN ('draft', 'on_sale', 'closed', 'cancelled')),
  CONSTRAINT ck_event__positive_limits
    CHECK (event_max_tickets_per_user > 0 AND event_hold_ttl_seconds > 0)
);

CREATE TABLE event_area (
  event_area_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id BIGINT NOT NULL REFERENCES event (event_id),
  event_area_name TEXT NOT NULL,
  event_area_type TEXT NOT NULL,
  event_area_price_amount BIGINT NOT NULL,
  event_area_currency TEXT NOT NULL DEFAULT 'VND',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_event_area__event_name
    UNIQUE (event_id, event_area_name),
  CONSTRAINT ck_event_area__type
    CHECK (event_area_type IN ('seated', 'standing')),
  CONSTRAINT ck_event_area__price_non_negative
    CHECK (event_area_price_amount >= 0)
);

CREATE TABLE event_seat (
  event_seat_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_area_id BIGINT NOT NULL REFERENCES event_area (event_area_id),
  event_id BIGINT NOT NULL REFERENCES event (event_id),
  event_seat_row TEXT NOT NULL,
  event_seat_number INT NOT NULL,
  event_seat_status TEXT NOT NULL DEFAULT 'available',
  event_seat_version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_event_seat__position
    UNIQUE (event_area_id, event_seat_row, event_seat_number),
  CONSTRAINT ck_event_seat__status
    CHECK (event_seat_status IN ('available', 'held', 'sold', 'blocked')),
  CONSTRAINT ck_event_seat__positive_fields
    CHECK (event_seat_number > 0 AND event_seat_version >= 1)
) WITH (
  fillfactor = 85,
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.02
);

CREATE TABLE ticket_tier (
  ticket_tier_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_area_id BIGINT NOT NULL UNIQUE REFERENCES event_area (event_area_id),
  event_id BIGINT NOT NULL REFERENCES event (event_id),
  ticket_tier_capacity INT NOT NULL,
  ticket_tier_sold_qty INT NOT NULL DEFAULT 0,
  ticket_tier_held_qty INT NOT NULL DEFAULT 0,
  ticket_tier_version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_ticket_tier__non_negative
    CHECK (
      ticket_tier_capacity >= 0
      AND ticket_tier_sold_qty >= 0
      AND ticket_tier_held_qty >= 0
      AND ticket_tier_version >= 1
    ),
  CONSTRAINT ck_ticket_tier__within_capacity
    CHECK (ticket_tier_sold_qty + ticket_tier_held_qty <= ticket_tier_capacity)
) WITH (
  fillfactor = 80,
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_analyze_scale_factor = 0.01
);

-- ============================================================================
-- 2. BOOKING, HOLD, QUOTA, PAYMENT & TICKET TABLES
-- ============================================================================

CREATE TABLE booking_order (
  booking_order_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_order_public_id UUID NOT NULL UNIQUE,
  user_id BIGINT NOT NULL REFERENCES app_user (user_id),
  event_id BIGINT NOT NULL REFERENCES event (event_id),
  booking_order_status TEXT NOT NULL DEFAULT 'pending',
  booking_order_total_amount BIGINT NOT NULL,
  booking_order_currency TEXT NOT NULL DEFAULT 'VND',
  booking_order_expires_at TIMESTAMPTZ NOT NULL,
  booking_order_payment_deadline_at TIMESTAMPTZ,
  booking_order_version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_booking_order__status
    CHECK (
      booking_order_status IN (
        'pending',
        'payment_pending',
        'confirmed',
        'expired',
        'cancelled',
        'payment_received_seat_lost',
        'refunded'
      )
    ),
  CONSTRAINT ck_booking_order__non_negative
    CHECK (booking_order_total_amount >= 0 AND booking_order_version >= 1)
);

CREATE TABLE seat_hold (
  seat_hold_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_order_id BIGINT NOT NULL REFERENCES booking_order (booking_order_id),
  event_seat_id BIGINT NOT NULL REFERENCES event_seat (event_seat_id),
  user_id BIGINT NOT NULL REFERENCES app_user (user_id),
  seat_hold_status TEXT NOT NULL DEFAULT 'active',
  seat_hold_price_amount BIGINT NOT NULL,
  seat_hold_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_seat_hold__status
    CHECK (seat_hold_status IN ('active', 'payment_pending', 'confirmed', 'released', 'expired')),
  CONSTRAINT ck_seat_hold__price_non_negative
    CHECK (seat_hold_price_amount >= 0)
);

CREATE TABLE tier_hold (
  tier_hold_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_order_id BIGINT NOT NULL REFERENCES booking_order (booking_order_id),
  ticket_tier_id BIGINT NOT NULL REFERENCES ticket_tier (ticket_tier_id),
  tier_hold_qty INT NOT NULL,
  tier_hold_status TEXT NOT NULL DEFAULT 'active',
  tier_hold_unit_price_amount BIGINT NOT NULL,
  tier_hold_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_tier_hold__status
    CHECK (tier_hold_status IN ('active', 'payment_pending', 'confirmed', 'released', 'expired')),
  CONSTRAINT ck_tier_hold__positive_qty_price
    CHECK (tier_hold_qty > 0 AND tier_hold_unit_price_amount >= 0)
);

CREATE TABLE user_event_quota (
  user_id BIGINT NOT NULL REFERENCES app_user (user_id),
  event_id BIGINT NOT NULL REFERENCES event (event_id),
  user_event_quota_used_qty INT NOT NULL DEFAULT 0,
  user_event_quota_limit_qty INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, event_id),
  CONSTRAINT ck_user_event_quota__limit_positive
    CHECK (user_event_quota_limit_qty > 0),
  CONSTRAINT ck_user_event_quota__within_limit
    CHECK (user_event_quota_used_qty BETWEEN 0 AND user_event_quota_limit_qty)
);

CREATE TABLE payment (
  payment_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_order_id BIGINT NOT NULL REFERENCES booking_order (booking_order_id),
  payment_provider TEXT NOT NULL,
  payment_provider_ref TEXT NOT NULL UNIQUE,
  payment_status TEXT NOT NULL DEFAULT 'initiated',
  payment_amount BIGINT NOT NULL,
  payment_currency TEXT NOT NULL DEFAULT 'VND',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_payment__provider
    CHECK (payment_provider IN ('mock', 'vnpay', 'momo')),
  CONSTRAINT ck_payment__status
    CHECK (payment_status IN ('initiated', 'succeeded', 'failed', 'refunded')),
  CONSTRAINT ck_payment__amount_non_negative
    CHECK (payment_amount >= 0)
);

CREATE TABLE payment_webhook_event (
  payment_webhook_event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_webhook_event_provider TEXT NOT NULL,
  payment_webhook_event_provider_event_id TEXT NOT NULL,
  payment_id BIGINT REFERENCES payment (payment_id),
  payment_webhook_event_payload JSONB NOT NULL,
  payment_webhook_event_status TEXT NOT NULL DEFAULT 'received',
  payment_webhook_event_attempt_count INT NOT NULL DEFAULT 0,
  payment_webhook_event_durability_verified BOOLEAN NOT NULL DEFAULT FALSE,
  payment_webhook_event_processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_payment_webhook_event__provider_event
    UNIQUE (payment_webhook_event_provider, payment_webhook_event_provider_event_id),
  CONSTRAINT ck_payment_webhook_event__status
    CHECK (payment_webhook_event_status IN ('received', 'processed', 'ignored', 'failed')),
  CONSTRAINT ck_payment_webhook_event__attempt_non_negative
    CHECK (payment_webhook_event_attempt_count >= 0)
);

CREATE TABLE ticket (
  ticket_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_code TEXT NOT NULL UNIQUE,
  booking_order_id BIGINT NOT NULL REFERENCES booking_order (booking_order_id),
  event_seat_id BIGINT REFERENCES event_seat (event_seat_id),
  ticket_tier_id BIGINT REFERENCES ticket_tier (ticket_tier_id),
  ticket_status TEXT NOT NULL DEFAULT 'valid',
  ticket_issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_ticket__status
    CHECK (ticket_status IN ('valid', 'void', 'used')),
  CONSTRAINT ck_ticket__seat_xor_tier
    CHECK ((event_seat_id IS NULL) <> (ticket_tier_id IS NULL))
);

-- ============================================================================
-- 3. INFRASTRUCTURE TABLES (IDEMPOTENCY, OUTBOX, DEDUPE, AUDIT)
-- ============================================================================

CREATE TABLE idempotency_record (
  idempotency_record_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_record_scope TEXT NOT NULL,
  idempotency_record_key TEXT NOT NULL,
  user_id BIGINT NOT NULL,
  idempotency_record_request_hash TEXT NOT NULL,
  idempotency_record_status TEXT NOT NULL DEFAULT 'in_progress',
  idempotency_record_lock_token UUID NOT NULL,
  idempotency_record_locked_by TEXT NOT NULL,
  idempotency_record_locked_until TIMESTAMPTZ NOT NULL,
  idempotency_record_attempt_count INT NOT NULL DEFAULT 1,
  idempotency_record_durability_verified BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_record_http_status INT,
  idempotency_record_response JSONB,
  idempotency_record_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_idempotency_record__scope_key
    UNIQUE (idempotency_record_scope, user_id, idempotency_record_key),
  CONSTRAINT ck_idempotency_record__status
    CHECK (idempotency_record_status IN ('in_progress', 'completed', 'failed')),
  CONSTRAINT ck_idempotency_record__attempt_count
    CHECK (idempotency_record_attempt_count >= 1),
  CONSTRAINT ck_idempotency_record__response_when_done
    CHECK (
      idempotency_record_status = 'in_progress'
      OR (idempotency_record_http_status IS NOT NULL AND idempotency_record_response IS NOT NULL)
    )
);

CREATE TABLE outbox_event (
  outbox_event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  outbox_event_aggregate_type TEXT NOT NULL,
  outbox_event_aggregate_id BIGINT NOT NULL,
  outbox_event_type TEXT NOT NULL,
  outbox_event_payload JSONB NOT NULL,
  outbox_event_status TEXT NOT NULL DEFAULT 'pending',
  outbox_event_attempt_count INT NOT NULL DEFAULT 0,
  outbox_event_available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  outbox_event_dispatched_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_outbox_event__status
    CHECK (outbox_event_status IN ('pending', 'dispatched', 'failed')),
  CONSTRAINT ck_outbox_event__attempt_non_negative
    CHECK (outbox_event_attempt_count >= 0)
);

CREATE TABLE processed_event (
  processed_event_consumer TEXT NOT NULL,
  outbox_event_id BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (processed_event_consumer, outbox_event_id)
);

CREATE TABLE audit_log (
  audit_log_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  audit_log_entity_type TEXT NOT NULL,
  audit_log_entity_id BIGINT NOT NULL,
  audit_log_from_status TEXT,
  audit_log_to_status TEXT NOT NULL,
  audit_log_actor TEXT NOT NULL,
  audit_log_request_id TEXT,
  audit_log_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 4. DEFENSE-IN-DEPTH PARTIAL UNIQUE INDEXES (ZERO OVERSELLING)
-- ============================================================================

-- Mỗi ghế chỉ được có tối đa 1 hold đang giữ hoặc 1 vé đã bán
CREATE UNIQUE INDEX uq_seat_hold__active_seat
  ON seat_hold (event_seat_id)
  WHERE seat_hold_status IN ('active', 'payment_pending', 'confirmed');

-- Lưới an toàn thứ 2: mỗi ghế chỉ có tối đa 1 vé hợp lệ
CREATE UNIQUE INDEX uq_ticket__valid_seat
  ON ticket (event_seat_id)
  WHERE event_seat_id IS NOT NULL AND ticket_status IN ('valid', 'used');

-- ============================================================================
-- 5. PERFORMANCE INDEXES
-- ============================================================================

-- Seat map Index-Only Scan (không đặt index riêng trên event_seat_status để giữ HOT update)
CREATE INDEX idx_event_seat__seat_map
  ON event_seat (event_id, event_area_id, event_seat_row, event_seat_number)
  INCLUDE (event_seat_status);

CREATE INDEX idx_event__status_starts_at
  ON event (event_status, event_starts_at);

CREATE INDEX idx_booking_order__user_created
  ON booking_order (user_id, created_at DESC);

CREATE INDEX idx_booking_order__pending_expires
  ON booking_order (booking_order_expires_at)
  WHERE booking_order_status = 'pending';

CREATE INDEX idx_booking_order__payment_deadline
  ON booking_order (booking_order_payment_deadline_at)
  WHERE booking_order_status = 'payment_pending';

CREATE INDEX idx_seat_hold__booking_order
  ON seat_hold (booking_order_id);

CREATE INDEX idx_seat_hold__active_expires
  ON seat_hold (seat_hold_expires_at)
  WHERE seat_hold_status IN ('active', 'payment_pending');

CREATE INDEX idx_tier_hold__booking_order
  ON tier_hold (booking_order_id);

CREATE INDEX idx_tier_hold__active_expires
  ON tier_hold (tier_hold_expires_at)
  WHERE tier_hold_status IN ('active', 'payment_pending');

CREATE INDEX idx_payment__booking_order
  ON payment (booking_order_id);

CREATE INDEX idx_ticket__booking_order
  ON ticket (booking_order_id);

CREATE INDEX idx_outbox_event__pending_available
  ON outbox_event (outbox_event_available_at)
  WHERE outbox_event_status = 'pending';

CREATE INDEX idx_idempotency_record__expires_at
  ON idempotency_record (idempotency_record_expires_at);

CREATE INDEX idx_idempotency_record__stale_in_progress
  ON idempotency_record (idempotency_record_locked_until)
  WHERE idempotency_record_status = 'in_progress';

CREATE INDEX idx_audit_log__entity
  ON audit_log (audit_log_entity_type, audit_log_entity_id, created_at DESC);
