import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { LockStrategy } from '@ticketbox/contracts';
import { createDirectPgClient, type DirectPgClient } from '@ticketbox/database';
import { expect } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function loadTestEnv(): void {
  try {
    process.loadEnvFile(path.resolve(__dirname, '../../../../.env'));
  } catch {
    // Dùng biến môi trường hiện có nếu không có file .env
  }
  process.env.AUTH_MODE = 'dev';
  process.env.API_INSTANCE_ID = process.env.API_INSTANCE_ID ?? 'api-test-1';
}

export interface TestUser {
  userId: string;
  publicId: string;
  email: string;
}

export interface BookingFixture {
  client: DirectPgClient;
  venueId: string;
  eventId: string;
  eventPublicId: string;
  seatedAreaId: string;
  standingAreaId: string;
  seatIds: string[];
  tierId: string;
  users: TestUser[];
  cleanup: () => Promise<void>;
}

export interface CreateFixtureOptions {
  seatCount?: number;
  tierCapacity?: number;
  userCount?: number;
  maxTicketsPerUser?: number;
  holdTtlSeconds?: number;
  seatPriceAmount?: number;
  tierPriceAmount?: number;
}

export async function createBookingFixture(
  options: CreateFixtureOptions = {},
): Promise<BookingFixture> {
  loadTestEnv();
  const url = process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_DIRECT_URL or DATABASE_URL is required for API TDD tests');
  }

  const client = createDirectPgClient(url);
  await client.connect();

  const suffix = randomUUID();
  const seatCount = options.seatCount ?? 20;
  const tierCapacity = options.tierCapacity ?? 20;
  const userCount = options.userCount ?? 5;
  const maxTicketsPerUser = options.maxTicketsPerUser ?? 4;
  const holdTtlSeconds = options.holdTtlSeconds ?? 600;
  const seatPriceAmount = options.seatPriceAmount ?? 2_000_000;
  const tierPriceAmount = options.tierPriceAmount ?? 800_000;

  const users: TestUser[] = [];
  for (let i = 0; i < userCount; i += 1) {
    const publicId = randomUUID();
    const email = `tdd-u${i}-${suffix}@ticketbox.test`;
    const res = await client.query<{ user_id: string }>(
      `INSERT INTO app_user (
         app_user_public_id, app_user_email, app_user_password_hash, app_user_display_name, app_user_role
       )
       VALUES ($1, $2, 'test-hash', $3, 'customer')
       RETURNING user_id`,
      [publicId, email, `TDD User ${i}`],
    );
    users.push({ userId: res.rows[0]!.user_id, publicId, email });
  }

  const venueRes = await client.query<{ venue_id: string }>(
    `INSERT INTO venue (venue_name, venue_address) VALUES ($1, 'TDD Address') RETURNING venue_id`,
    [`TDD Venue ${suffix}`],
  );
  const venueId = venueRes.rows[0]!.venue_id;

  const eventPublicId = randomUUID();
  const eventRes = await client.query<{ event_id: string }>(
    `INSERT INTO event (
       event_public_id, venue_id, event_name,
       event_starts_at, event_sale_starts_at,
       event_status, event_max_tickets_per_user, event_hold_ttl_seconds
     )
     VALUES (
       $1, $2, $3,
       NOW() + INTERVAL '14 days', NOW() - INTERVAL '1 hour',
       'on_sale', $4, $5
     )
     RETURNING event_id`,
    [eventPublicId, venueId, `TDD Event ${suffix}`, maxTicketsPerUser, holdTtlSeconds],
  );
  const eventId = eventRes.rows[0]!.event_id;

  const seatedAreaRes = await client.query<{ event_area_id: string }>(
    `INSERT INTO event_area (
       event_id, event_area_name, event_area_type, event_area_price_amount, event_area_currency
     )
     VALUES ($1, 'VIP Seated', 'seated', $2, 'VND')
     RETURNING event_area_id`,
    [eventId, seatPriceAmount],
  );
  const seatedAreaId = seatedAreaRes.rows[0]!.event_area_id;

  const seatsRes = await client.query<{ event_seat_id: string }>(
    `INSERT INTO event_seat (event_area_id, event_id, event_seat_row, event_seat_number)
     SELECT $1, $2, 'A', n
     FROM generate_series(1, $3) AS n
     RETURNING event_seat_id`,
    [seatedAreaId, eventId, seatCount],
  );
  const seatIds = seatsRes.rows.map((r) => r.event_seat_id);

  const standingAreaRes = await client.query<{ event_area_id: string }>(
    `INSERT INTO event_area (
       event_id, event_area_name, event_area_type, event_area_price_amount, event_area_currency
     )
     VALUES ($1, 'GA Standing', 'standing', $2, 'VND')
     RETURNING event_area_id`,
    [eventId, tierPriceAmount],
  );
  const standingAreaId = standingAreaRes.rows[0]!.event_area_id;

  const tierRes = await client.query<{ ticket_tier_id: string }>(
    `INSERT INTO ticket_tier (event_area_id, event_id, ticket_tier_capacity)
     VALUES ($1, $2, $3)
     RETURNING ticket_tier_id`,
    [standingAreaId, eventId, tierCapacity],
  );
  const tierId = tierRes.rows[0]!.ticket_tier_id;

  const userIds = users.map((u) => u.userId);

  const cleanup = async (): Promise<void> => {
    try {
      await client.query('BEGIN');
      await client.query(
        `DELETE FROM audit_log
         WHERE (audit_log_entity_type = 'booking_order' AND audit_log_entity_id IN (
           SELECT booking_order_id FROM booking_order WHERE event_id = $1
         ))
         OR (audit_log_entity_type = 'event_seat' AND audit_log_entity_id = ANY($2::bigint[]))`,
        [eventId, seatIds],
      );
      await client.query(
        `DELETE FROM outbox_event
         WHERE (outbox_event_aggregate_type = 'booking_order' AND outbox_event_aggregate_id IN (
           SELECT booking_order_id FROM booking_order WHERE event_id = $1
         ))
         OR (outbox_event_aggregate_type = 'event' AND outbox_event_aggregate_id = $1)`,
        [eventId],
      );
      await client.query(`DELETE FROM idempotency_record WHERE user_id = ANY($1::bigint[])`, [
        userIds,
      ]);
      await client.query(
        `DELETE FROM ticket WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
        [eventId],
      );
      await client.query(
        `DELETE FROM payment_webhook_event WHERE payment_id IN (
           SELECT p.payment_id FROM payment p
           JOIN booking_order o ON o.booking_order_id = p.booking_order_id
           WHERE o.event_id = $1
         )`,
        [eventId],
      );
      await client.query(
        `DELETE FROM payment WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
        [eventId],
      );
      await client.query(
        `DELETE FROM seat_hold WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
        [eventId],
      );
      await client.query(
        `DELETE FROM tier_hold WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
        [eventId],
      );
      await client.query(`DELETE FROM booking_order WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM user_event_quota WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM event_seat WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM ticket_tier WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM event_area WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM event WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM venue WHERE venue_id = $1`, [venueId]);
      await client.query(`DELETE FROM app_user WHERE user_id = ANY($1::bigint[])`, [userIds]);
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
    } finally {
      await client.end();
    }
  };

  return {
    client,
    venueId,
    eventId,
    eventPublicId,
    seatedAreaId,
    standingAreaId,
    seatIds,
    tierId,
    users,
    cleanup,
  };
}

/**
 * Chạy 3 câu kiểm tra bất biến không bán lố (docs/DATABASE_DESIGN.md §6.6) cho 1 event.
 */
export async function assertZeroOversellInvariants(
  client: DirectPgClient,
  eventId: string,
): Promise<void> {
  const multiHold = await client.query<{ event_seat_id: string }>(
    `SELECT h.event_seat_id
     FROM seat_hold h
     JOIN event_seat s ON s.event_seat_id = h.event_seat_id
     WHERE s.event_id = $1
       AND h.seat_hold_status IN ('active', 'payment_pending', 'confirmed')
     GROUP BY h.event_seat_id
     HAVING COUNT(*) > 1`,
    [eventId],
  );
  expect(multiHold.rowCount).toBe(0);

  const tierOverflow = await client.query<{ ticket_tier_id: string }>(
    `SELECT ticket_tier_id
     FROM ticket_tier
     WHERE event_id = $1
       AND (ticket_tier_sold_qty + ticket_tier_held_qty > ticket_tier_capacity
            OR ticket_tier_sold_qty < 0
            OR ticket_tier_held_qty < 0)`,
    [eventId],
  );
  expect(tierOverflow.rowCount).toBe(0);

  const seatHoldMismatch = await client.query<{ event_seat_id: string }>(
    `SELECT s.event_seat_id
     FROM event_seat s
     LEFT JOIN seat_hold h
       ON h.event_seat_id = s.event_seat_id
      AND h.seat_hold_status IN ('active', 'payment_pending', 'confirmed')
     WHERE s.event_id = $1
       AND (s.event_seat_status IN ('held', 'sold')) <> (h.seat_hold_id IS NOT NULL)`,
    [eventId],
  );
  expect(seatHoldMismatch.rowCount).toBe(0);
}

export interface CreateOrderHttpOptions {
  userId?: string;
  idempotencyKey?: string;
  lockStrategy?: LockStrategy;
  payload: Record<string, unknown>;
}

export async function injectCreateOrder(
  app: NestFastifyApplication,
  opts: CreateOrderHttpOptions,
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (opts.userId !== undefined) {
    headers['x-dev-user'] = opts.userId;
  }
  if (opts.idempotencyKey !== undefined) {
    headers['idempotency-key'] = opts.idempotencyKey;
  }
  if (opts.lockStrategy !== undefined) {
    headers['x-lock-strategy'] = opts.lockStrategy;
  }

  return app.inject({
    method: 'POST',
    url: '/api/v1/orders',
    headers,
    payload: opts.payload,
  });
}

export async function injectCheckoutOrder(
  app: NestFastifyApplication,
  orderId: string,
  opts: { userId?: string; idempotencyKey?: string },
) {
  const headers: Record<string, string> = {};
  if (opts.userId !== undefined) headers['x-dev-user'] = opts.userId;
  if (opts.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;

  return app.inject({
    method: 'POST',
    url: `/api/v1/orders/${orderId}/checkout`,
    headers,
  });
}

export async function injectCancelOrder(
  app: NestFastifyApplication,
  orderId: string,
  opts: { userId?: string; idempotencyKey?: string },
) {
  const headers: Record<string, string> = {};
  if (opts.userId !== undefined) headers['x-dev-user'] = opts.userId;
  if (opts.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;

  return app.inject({
    method: 'POST',
    url: `/api/v1/orders/${orderId}/cancel`,
    headers,
  });
}
