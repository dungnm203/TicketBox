import { createHash, randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { canonicalizePayload, ERROR_CODES } from '@ticketbox/contracts';
import { disconnectDatabase } from '@ticketbox/database';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiApp } from '../src/app.factory.js';
import {
  assertZeroOversellInvariants,
  createBookingFixture,
  injectCreateOrder,
  loadTestEnv,
  type BookingFixture,
} from './helpers/booking-test-fixture.js';

describe('Core Booking API — Idempotency, Lease Takeover & 503 COMMIT_STATUS_UNKNOWN (TDD)', () => {
  let app: NestFastifyApplication;
  let fx: BookingFixture;

  beforeAll(async () => {
    loadTestEnv();
    app = await createApiApp();
  });

  afterAll(async () => {
    await app.close();
    await disconnectDatabase();
  });

  beforeEach(async () => {
    fx = await createBookingFixture({ seatCount: 10, tierCapacity: 10, userCount: 3 });
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  it('replays identical 201 response with Idempotent-Replayed: true on sequential retry', async () => {
    const user = fx.users[0]!;
    const idemKey = `idem-${randomUUID()}`;
    const payload = { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] };

    const first = await injectCreateOrder(app, {
      userId: user.userId,
      idempotencyKey: idemKey,
      payload,
    });
    expect(first.statusCode).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();

    const second = await injectCreateOrder(app, {
      userId: user.userId,
      idempotencyKey: idemKey,
      payload,
    });
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());

    const orders = await fx.client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM booking_order WHERE event_id = $1`,
      [fx.eventId],
    );
    expect(Number(orders.rows[0]?.cnt)).toBe(1);
  });

  it('handles 20 concurrent requests with the same Idempotency-Key without duplicate orders or 500s', async () => {
    const user = fx.users[0]!;
    const idemKey = `idem-storm-${randomUUID()}`;
    const payload = { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] };

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        injectCreateOrder(app, {
          userId: user.userId,
          idempotencyKey: idemKey,
          payload,
        }),
      ),
    );

    const statusCodes = responses.map((r) => r.statusCode);
    expect(statusCodes.filter((s) => s >= 500)).toHaveLength(0);
    expect(statusCodes.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);

    for (const res of responses) {
      expect([201, 409]).toContain(res.statusCode);
      if (res.statusCode === 409) {
        expect(res.json<{ code: string }>().code).toBe(
          ERROR_CODES.IDEMPOTENCY_REQUEST_IN_PROGRESS,
        );
        expect(res.headers['retry-after']).toBeTruthy();
      }
    }

    const orderIds = new Set(
      responses
        .filter((r) => r.statusCode === 201)
        .map((r) => r.json<{ orderId: string }>().orderId),
    );
    expect(orderIds.size).toBe(1);

    const orders = await fx.client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM booking_order WHERE event_id = $1`,
      [fx.eventId],
    );
    expect(Number(orders.rows[0]?.cnt)).toBe(1);
    await assertZeroOversellInvariants(fx.client, fx.eventId);
  });

  it('returns 422 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH when same key is reused with different body', async () => {
    const user = fx.users[0]!;
    const idemKey = `idem-mismatch-${randomUUID()}`;

    const first = await injectCreateOrder(app, {
      userId: user.userId,
      idempotencyKey: idemKey,
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
    });
    expect(first.statusCode).toBe(201);

    const second = await injectCreateOrder(app, {
      userId: user.userId,
      idempotencyKey: idemKey,
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[1])] },
    });
    expect(second.statusCode).toBe(422);
    expect(second.json<{ code: string }>().code).toBe(
      ERROR_CODES.IDEMPOTENCY_KEY_PAYLOAD_MISMATCH,
    );
  });

  it('isolates Idempotency-Key per user (different users can use the same key independently)', async () => {
    const sharedKey = `shared-idem-${randomUUID()}`;

    const u1 = await injectCreateOrder(app, {
      userId: fx.users[0]!.userId,
      idempotencyKey: sharedKey,
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
    });
    const u2 = await injectCreateOrder(app, {
      userId: fx.users[1]!.userId,
      idempotencyKey: sharedKey,
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[1])] },
    });

    expect(u1.statusCode).toBe(201);
    expect(u2.statusCode).toBe(201);
    expect(u1.json<{ orderId: string }>().orderId).not.toBe(
      u2.json<{ orderId: string }>().orderId,
    );
  });

  it('returns 409 IDEMPOTENCY_REQUEST_IN_PROGRESS when lease is active and takes over when lease expired', async () => {
    const user = fx.users[0]!;
    const seatId = fx.seatIds[0]!;
    const payload = { eventId: fx.eventPublicId, seats: [Number(seatId)] };
    const reqHash = createHash('sha256')
      .update(
        canonicalizePayload({
          eventId: fx.eventPublicId,
          seats: [BigInt(seatId)],
          tiers: [],
        }),
      )
      .digest('hex');

    // 1. Active lease (locked_until in the future) -> 409 IN_PROGRESS
    const activeKey = `idem-active-${randomUUID()}`;
    await fx.client.query(
      `INSERT INTO idempotency_record (
         idempotency_record_scope, user_id, idempotency_record_key,
         idempotency_record_request_hash, idempotency_record_status,
         idempotency_record_lock_token, idempotency_record_locked_by,
         idempotency_record_locked_until, idempotency_record_expires_at
       )
       VALUES ('order.create', $1, $2, $3, 'in_progress', $4, 'api-crashed:req', NOW() + INTERVAL '25 seconds', NOW() + INTERVAL '24 hours')`,
      [user.userId, activeKey, reqHash, randomUUID()],
    );

    const activeRes = await injectCreateOrder(app, {
      userId: user.userId,
      idempotencyKey: activeKey,
      payload,
    });
    expect(activeRes.statusCode).toBe(409);
    expect(activeRes.json<{ code: string }>().code).toBe(
      ERROR_CODES.IDEMPOTENCY_REQUEST_IN_PROGRESS,
    );
    expect(activeRes.headers['retry-after']).toBeTruthy();

    // 2. Expired lease (simulating API crash before TX1) -> retry takes over lease and succeeds 201
    const expiredKey = `idem-expired-lease-${randomUUID()}`;
    const oldToken = randomUUID();
    await fx.client.query(
      `INSERT INTO idempotency_record (
         idempotency_record_scope, user_id, idempotency_record_key,
         idempotency_record_request_hash, idempotency_record_status,
         idempotency_record_lock_token, idempotency_record_locked_by,
         idempotency_record_locked_until, idempotency_record_expires_at
       )
       VALUES ('order.create', $1, $2, $3, 'in_progress', $4, 'api-dead:req', NOW() - INTERVAL '5 seconds', NOW() + INTERVAL '24 hours')`,
      [user.userId, expiredKey, reqHash, oldToken],
    );

    const takeoverRes = await injectCreateOrder(app, {
      userId: user.userId,
      idempotencyKey: expiredKey,
      payload,
    });
    expect(takeoverRes.statusCode).toBe(201);

    const updatedRec = await fx.client.query<{
      idempotency_record_status: string;
      idempotency_record_attempt_count: number;
      idempotency_record_lock_token: string;
    }>(
      `SELECT idempotency_record_status, idempotency_record_attempt_count, idempotency_record_lock_token
       FROM idempotency_record WHERE user_id = $1 AND idempotency_record_key = $2`,
      [user.userId, expiredKey],
    );
    expect(updatedRec.rows[0]?.idempotency_record_status).toBe('completed');
    expect(updatedRec.rows[0]?.idempotency_record_attempt_count).toBeGreaterThanOrEqual(2);
    expect(updatedRec.rows[0]?.idempotency_record_lock_token).not.toBe(oldToken);
  });

  it('runs sync barrier on replay when durability_verified=false (recovering from 503 COMMIT_STATUS_UNKNOWN)', async () => {
    const user = fx.users[0]!;
    const idemKey = `idem-sync-barrier-${randomUUID()}`;
    const payload = { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] };

    // First create order normally, then simulate unverified standby durability (durability_verified = false)
    const first = await injectCreateOrder(app, {
      userId: user.userId,
      idempotencyKey: idemKey,
      payload,
    });
    expect(first.statusCode).toBe(201);

    await fx.client.query(
      `UPDATE idempotency_record
       SET idempotency_record_durability_verified = false
       WHERE user_id = $1 AND idempotency_record_key = $2`,
      [user.userId, idemKey],
    );

    // Retry with the same key must execute sync barrier -> flip durability_verified=true -> replay 201
    const replay = await injectCreateOrder(app, {
      userId: user.userId,
      idempotencyKey: idemKey,
      payload,
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json()).toEqual(first.json());

    const rec = await fx.client.query<{ idempotency_record_durability_verified: boolean }>(
      `SELECT idempotency_record_durability_verified
       FROM idempotency_record WHERE user_id = $1 AND idempotency_record_key = $2`,
      [user.userId, idemKey],
    );
    expect(rec.rows[0]?.idempotency_record_durability_verified).toBe(true);
  });
});
