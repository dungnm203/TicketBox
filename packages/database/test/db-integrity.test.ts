import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

try {
  process.loadEnvFile(path.resolve(__dirname, '../../../.env'));
} catch {
  // Dùng env từ shell nếu không có file .env
}

function getPgErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

interface FixtureIds {
  userId: string;
  otherUserId: string;
  eventId: string;
  seatId: string;
  tierId: string;
  orderId: string;
  otherOrderId: string;
}

async function createScopedFixture(client: Client): Promise<FixtureIds> {
  const suffix = randomUUID();
  const u1 = await client.query<{ user_id: string }>(
    `INSERT INTO app_user (app_user_public_id, app_user_email, app_user_password_hash, app_user_display_name)
     VALUES ($1, $2, 'hash', 'User 1') RETURNING user_id`,
    [randomUUID(), `integrity-u1-${suffix}@test.local`],
  );
  const u2 = await client.query<{ user_id: string }>(
    `INSERT INTO app_user (app_user_public_id, app_user_email, app_user_password_hash, app_user_display_name)
     VALUES ($1, $2, 'hash', 'User 2') RETURNING user_id`,
    [randomUUID(), `integrity-u2-${suffix}@test.local`],
  );
  const venue = await client.query<{ venue_id: string }>(
    `INSERT INTO venue (venue_name, venue_address) VALUES ($1, 'Addr') RETURNING venue_id`,
    [`Venue-${suffix}`],
  );
  const event = await client.query<{ event_id: string }>(
    `INSERT INTO event (
       event_public_id, venue_id, event_name, event_starts_at, event_sale_starts_at, event_status
     )
     VALUES ($1, $2, $3, NOW() + INTERVAL '1 day', NOW() - INTERVAL '1 hour', 'on_sale')
     RETURNING event_id`,
    [randomUUID(), venue.rows[0]!.venue_id, `Event-${suffix}`],
  );
  const seatedArea = await client.query<{ event_area_id: string }>(
    `INSERT INTO event_area (event_id, event_area_name, event_area_type, event_area_price_amount)
     VALUES ($1, 'VIP', 'seated', 1000000) RETURNING event_area_id`,
    [event.rows[0]!.event_id],
  );
  const seat = await client.query<{ event_seat_id: string }>(
    `INSERT INTO event_seat (event_area_id, event_id, event_seat_row, event_seat_number)
     VALUES ($1, $2, 'A', 1) RETURNING event_seat_id`,
    [seatedArea.rows[0]!.event_area_id, event.rows[0]!.event_id],
  );
  const standingArea = await client.query<{ event_area_id: string }>(
    `INSERT INTO event_area (event_id, event_area_name, event_area_type, event_area_price_amount)
     VALUES ($1, 'GA', 'standing', 500000) RETURNING event_area_id`,
    [event.rows[0]!.event_id],
  );
  const tier = await client.query<{ ticket_tier_id: string }>(
    `INSERT INTO ticket_tier (event_area_id, event_id, ticket_tier_capacity)
     VALUES ($1, $2, 10) RETURNING ticket_tier_id`,
    [standingArea.rows[0]!.event_area_id, event.rows[0]!.event_id],
  );
  const order1 = await client.query<{ booking_order_id: string }>(
    `INSERT INTO booking_order (
       booking_order_public_id, user_id, event_id, booking_order_total_amount, booking_order_expires_at
     )
     VALUES ($1, $2, $3, 1000000, NOW() + INTERVAL '10 minutes')
     RETURNING booking_order_id`,
    [randomUUID(), u1.rows[0]!.user_id, event.rows[0]!.event_id],
  );
  const order2 = await client.query<{ booking_order_id: string }>(
    `INSERT INTO booking_order (
       booking_order_public_id, user_id, event_id, booking_order_total_amount, booking_order_expires_at
     )
     VALUES ($1, $2, $3, 1000000, NOW() + INTERVAL '10 minutes')
     RETURNING booking_order_id`,
    [randomUUID(), u2.rows[0]!.user_id, event.rows[0]!.event_id],
  );

  return {
    userId: u1.rows[0]!.user_id,
    otherUserId: u2.rows[0]!.user_id,
    eventId: event.rows[0]!.event_id,
    seatId: seat.rows[0]!.event_seat_id,
    tierId: tier.rows[0]!.ticket_tier_id,
    orderId: order1.rows[0]!.booking_order_id,
    otherOrderId: order2.rows[0]!.booking_order_id,
  };
}

describe('PostgreSQL 17 Defense-in-Depth Integrity Constraints', () => {
  let client: Client;

  beforeAll(async () => {
    const url = process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL;
    if (!url) {
      throw new Error('DATABASE_DIRECT_URL or DATABASE_URL is required for db-integrity tests');
    }
    client = new Client({ connectionString: url });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
  });

  async function withRollbackTx(fn: (fx: FixtureIds) => Promise<void>): Promise<void> {
    await client.query('BEGIN');
    try {
      const fx = await createScopedFixture(client);
      await fn(fx);
    } finally {
      await client.query('ROLLBACK');
    }
  }

  it('uq_seat_hold__active_seat rejects concurrent active/payment_pending/confirmed holds (23505) and allows re-hold after release/expire', async () => {
    await withRollbackTx(async (fx) => {
      await client.query(
        `INSERT INTO seat_hold (booking_order_id, event_seat_id, user_id, seat_hold_status, seat_hold_price_amount, seat_hold_expires_at)
         VALUES ($1, $2, $3, 'active', 1000000, NOW() + INTERVAL '10 minutes')`,
        [fx.orderId, fx.seatId, fx.userId],
      );

      for (const blockingStatus of ['active', 'payment_pending', 'confirmed'] as const) {
        await client.query('SAVEPOINT sp_dup');
        let err: unknown;
        try {
          await client.query(
            `INSERT INTO seat_hold (booking_order_id, event_seat_id, user_id, seat_hold_status, seat_hold_price_amount, seat_hold_expires_at)
             VALUES ($1, $2, $3, $4, 1000000, NOW() + INTERVAL '10 minutes')`,
            [fx.otherOrderId, fx.seatId, fx.otherUserId, blockingStatus],
          );
        } catch (e) {
          err = e;
        }
        await client.query('ROLLBACK TO SAVEPOINT sp_dup');
        expect(getPgErrorCode(err)).toBe('23505');
      }

      // Sau khi nhả (released), người khác có thể giữ lại cùng ghế đó
      await client.query(
        `UPDATE seat_hold SET seat_hold_status = 'released' WHERE booking_order_id = $1`,
        [fx.orderId],
      );
      await expect(
        client.query(
          `INSERT INTO seat_hold (booking_order_id, event_seat_id, user_id, seat_hold_status, seat_hold_price_amount, seat_hold_expires_at)
           VALUES ($1, $2, $3, 'active', 1000000, NOW() + INTERVAL '10 minutes')`,
          [fx.otherOrderId, fx.seatId, fx.otherUserId],
        ),
      ).resolves.toBeDefined();
    });
  });

  it('ticket_tier CHECK constraints reject overselling and negative quantities (23514)', async () => {
    await withRollbackTx(async (fx) => {
      await client.query('SAVEPOINT sp_over');
      let overErr: unknown;
      try {
        await client.query(
          `UPDATE ticket_tier SET ticket_tier_sold_qty = 6, ticket_tier_held_qty = 5 WHERE ticket_tier_id = $1`,
          [fx.tierId],
        );
      } catch (e) {
        overErr = e;
      }
      await client.query('ROLLBACK TO SAVEPOINT sp_over');
      expect(getPgErrorCode(overErr)).toBe('23514');

      await client.query('SAVEPOINT sp_neg');
      let negErr: unknown;
      try {
        await client.query(
          `UPDATE ticket_tier SET ticket_tier_held_qty = -1 WHERE ticket_tier_id = $1`,
          [fx.tierId],
        );
      } catch (e) {
        negErr = e;
      }
      await client.query('ROLLBACK TO SAVEPOINT sp_neg');
      expect(getPgErrorCode(negErr)).toBe('23514');
    });
  });

  it('user_event_quota CHECK constraint prevents exceeding per-user limit (23514)', async () => {
    await withRollbackTx(async (fx) => {
      await client.query(
        `INSERT INTO user_event_quota (user_id, event_id, user_event_quota_used_qty, user_event_quota_limit_qty)
         VALUES ($1, $2, 4, 4)`,
        [fx.userId, fx.eventId],
      );

      await client.query('SAVEPOINT sp_quota');
      let err: unknown;
      try {
        await client.query(
          `UPDATE user_event_quota SET user_event_quota_used_qty = user_event_quota_used_qty + 1
           WHERE user_id = $1 AND event_id = $2`,
          [fx.userId, fx.eventId],
        );
      } catch (e) {
        err = e;
      }
      await client.query('ROLLBACK TO SAVEPOINT sp_quota');
      expect(getPgErrorCode(err)).toBe('23514');
    });
  });

  it('idempotency_record enforces unique (scope, user_id, key) and requires response when completed/failed', async () => {
    await withRollbackTx(async (fx) => {
      const key = `idem-${randomUUID()}`;
      await client.query(
        `INSERT INTO idempotency_record (
           idempotency_record_scope, user_id, idempotency_record_key,
           idempotency_record_request_hash, idempotency_record_status,
           idempotency_record_lock_token, idempotency_record_locked_by,
           idempotency_record_locked_until, idempotency_record_expires_at
         )
         VALUES ('order.create', $1, $2, 'hash1', 'in_progress', $3, 'api-1:req1', NOW() + INTERVAL '30 seconds', NOW() + INTERVAL '24 hours')`,
        [fx.userId, key, randomUUID()],
      );

      // Duplicate key for same user + scope -> 23505
      await client.query('SAVEPOINT sp_idem_dup');
      let dupErr: unknown;
      try {
        await client.query(
          `INSERT INTO idempotency_record (
             idempotency_record_scope, user_id, idempotency_record_key,
             idempotency_record_request_hash, idempotency_record_status,
             idempotency_record_lock_token, idempotency_record_locked_by,
             idempotency_record_locked_until, idempotency_record_expires_at
           )
           VALUES ('order.create', $1, $2, 'hash1', 'in_progress', $3, 'api-1:req2', NOW() + INTERVAL '30 seconds', NOW() + INTERVAL '24 hours')`,
          [fx.userId, key, randomUUID()],
        );
      } catch (e) {
        dupErr = e;
      }
      await client.query('ROLLBACK TO SAVEPOINT sp_idem_dup');
      expect(getPgErrorCode(dupErr)).toBe('23505');

      // Completed without http_status/response -> 23514
      await client.query('SAVEPOINT sp_idem_resp');
      let respErr: unknown;
      try {
        await client.query(
          `UPDATE idempotency_record SET idempotency_record_status = 'completed'
           WHERE user_id = $1 AND idempotency_record_key = $2`,
          [fx.userId, key],
        );
      } catch (e) {
        respErr = e;
      }
      await client.query('ROLLBACK TO SAVEPOINT sp_idem_resp');
      expect(getPgErrorCode(respErr)).toBe('23514');
    });
  });

  it('ticket enforces seat XOR tier (23514) and uq_ticket__valid_seat rejects duplicate valid tickets (23505)', async () => {
    await withRollbackTx(async (fx) => {
      // Both seat and tier set -> 23514
      await client.query('SAVEPOINT sp_xor');
      let xorErr: unknown;
      try {
        await client.query(
          `INSERT INTO ticket (ticket_code, booking_order_id, event_seat_id, ticket_tier_id)
           VALUES ($1, $2, $3, $4)`,
          [`TKT-XOR-${randomUUID()}`, fx.orderId, fx.seatId, fx.tierId],
        );
      } catch (e) {
        xorErr = e;
      }
      await client.query('ROLLBACK TO SAVEPOINT sp_xor');
      expect(getPgErrorCode(xorErr)).toBe('23514');

      // Valid seat ticket #1
      await client.query(
        `INSERT INTO ticket (ticket_code, booking_order_id, event_seat_id, ticket_status)
         VALUES ($1, $2, $3, 'valid')`,
        [`TKT-1-${randomUUID()}`, fx.orderId, fx.seatId],
      );

      // Valid seat ticket #2 for the same seat -> 23505
      await client.query('SAVEPOINT sp_tkt_dup');
      let dupErr: unknown;
      try {
        await client.query(
          `INSERT INTO ticket (ticket_code, booking_order_id, event_seat_id, ticket_status)
           VALUES ($1, $2, $3, 'valid')`,
          [`TKT-2-${randomUUID()}`, fx.otherOrderId, fx.seatId],
        );
      } catch (e) {
        dupErr = e;
      }
      await client.query('ROLLBACK TO SAVEPOINT sp_tkt_dup');
      expect(getPgErrorCode(dupErr)).toBe('23505');
    });
  });
});
