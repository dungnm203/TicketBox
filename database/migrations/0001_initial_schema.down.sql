-- 0001_initial_schema.down.sql
-- Rollback hoàn toàn 0001_initial_schema.up.sql theo đúng thứ tự phụ thuộc FK

DROP TABLE IF EXISTS audit_log;
DROP TABLE IF EXISTS processed_event;
DROP TABLE IF EXISTS outbox_event;
DROP TABLE IF EXISTS idempotency_record;
DROP TABLE IF EXISTS ticket;
DROP TABLE IF EXISTS payment_webhook_event;
DROP TABLE IF EXISTS payment;
DROP TABLE IF EXISTS user_event_quota;
DROP TABLE IF EXISTS tier_hold;
DROP TABLE IF EXISTS seat_hold;
DROP TABLE IF EXISTS booking_order;
DROP TABLE IF EXISTS ticket_tier;
DROP TABLE IF EXISTS event_seat;
DROP TABLE IF EXISTS event_area;
DROP TABLE IF EXISTS event;
DROP TABLE IF EXISTS venue;
DROP TABLE IF EXISTS app_user;
