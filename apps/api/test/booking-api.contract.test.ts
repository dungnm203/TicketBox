import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { ERROR_CODES } from '@ticketbox/contracts';
import { disconnectDatabase } from '@ticketbox/database';
import { SignJWT } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiApp } from '../src/app.factory.js';
import {
  assertZeroOversellInvariants,
  createBookingFixture,
  injectCancelOrder,
  injectCheckoutOrder,
  injectCreateOrder,
  loadTestEnv,
  type BookingFixture,
} from './helpers/booking-test-fixture.js';

describe('Core Booking API — Contract, Validation, Ownership & State Machine (TDD)', () => {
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
    fx = await createBookingFixture({
      seatCount: 10,
      tierCapacity: 5,
      userCount: 3,
      maxTicketsPerUser: 4,
    });
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  describe('Auth & Request Boundary Validation', () => {
    it('returns 401 UNAUTHENTICATED when no auth header or x-dev-user is supplied', async () => {
      const res = await injectCreateOrder(app, {
        idempotencyKey: `idem-${randomUUID()}`,
        payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
      });

      expect(res.statusCode).toBe(401);
      const body = res.json<{ code: string; requestId: string; instanceId: string }>();
      expect(body.code).toBe(ERROR_CODES.UNAUTHENTICATED);
      expect(body.requestId).toBeTruthy();
      expect(body.instanceId).toBeTruthy();
    });

    it('returns 400 IDEMPOTENCY_KEY_REQUIRED when Idempotency-Key header is missing', async () => {
      const res = await injectCreateOrder(app, {
        userId: fx.users[0]!.userId,
        payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe(ERROR_CODES.IDEMPOTENCY_KEY_REQUIRED);
    });

    it('returns 400 VALIDATION_ERROR on empty selection, duplicate seats, or invalid UUID', async () => {
      const userId = fx.users[0]!.userId;

      const emptyRes = await injectCreateOrder(app, {
        userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: { eventId: fx.eventPublicId, seats: [], tiers: [] },
      });
      expect(emptyRes.statusCode).toBe(400);
      expect(emptyRes.json<{ code: string }>().code).toBe(ERROR_CODES.VALIDATION_ERROR);

      const dupSeatRes = await injectCreateOrder(app, {
        userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: {
          eventId: fx.eventPublicId,
          seats: [Number(fx.seatIds[0]), Number(fx.seatIds[0])],
        },
      });
      expect(dupSeatRes.statusCode).toBe(400);
      expect(dupSeatRes.json<{ code: string }>().code).toBe(ERROR_CODES.VALIDATION_ERROR);

      const badUuidRes = await injectCreateOrder(app, {
        userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: { eventId: 'not-a-uuid', seats: [Number(fx.seatIds[0])] },
      });
      expect(badUuidRes.statusCode).toBe(400);
      expect(badUuidRes.json<{ code: string }>().code).toBe(ERROR_CODES.VALIDATION_ERROR);
    });
  });

  describe('POST /api/v1/orders (TX1 Hold)', () => {
    it('holds seated + standing tickets atomically, persists outbox/audit/idempotency, and returns diagnostic headers', async () => {
      const user = fx.users[0]!;
      const idemKey = `idem-${randomUUID()}`;

      const res = await injectCreateOrder(app, {
        userId: user.userId,
        idempotencyKey: idemKey,
        payload: {
          eventId: fx.eventPublicId,
          seats: [Number(fx.seatIds[0]), Number(fx.seatIds[1])],
          tiers: [{ ticketTierId: Number(fx.tierId), quantity: 2 }],
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers['x-data-source']).toBe('primary');
      expect(res.headers['x-upstream-instance']).toBeTruthy();
      expect(res.headers['x-request-id']).toBeTruthy();
      expect(res.headers['x-lock-strategy']).toBe('pessimistic_nowait');

      const body = res.json<{
        orderId: string;
        status: string;
        expiresAt: string;
        totalAmount: number;
        currency: string;
        items: Array<{ type: string }>;
      }>();

      expect(body.orderId).toBeTruthy();
      expect(body.status).toBe('pending');
      expect(body.totalAmount).toBe(2 * 2_000_000 + 2 * 800_000);
      expect(body.currency).toBe('VND');
      expect(body.items).toHaveLength(3); // 2 seat items + 1 tier item

      // Verify DB state atomicity
      const seats = await fx.client.query<{ event_seat_status: string; event_seat_version: number }>(
        `SELECT event_seat_status, event_seat_version FROM event_seat WHERE event_seat_id = ANY($1::bigint[])`,
        [[fx.seatIds[0], fx.seatIds[1]]],
      );
      expect(seats.rows.every((s) => s.event_seat_status === 'held')).toBe(true);
      expect(seats.rows.every((s) => s.event_seat_version === 2)).toBe(true);

      const tier = await fx.client.query<{ ticket_tier_held_qty: number }>(
        `SELECT ticket_tier_held_qty FROM ticket_tier WHERE ticket_tier_id = $1`,
        [fx.tierId],
      );
      expect(tier.rows[0]?.ticket_tier_held_qty).toBe(2);

      const quota = await fx.client.query<{ user_event_quota_used_qty: number }>(
        `SELECT user_event_quota_used_qty FROM user_event_quota WHERE user_id = $1 AND event_id = $2`,
        [user.userId, fx.eventId],
      );
      expect(quota.rows[0]?.user_event_quota_used_qty).toBe(4);

      const outbox = await fx.client.query<{ outbox_event_type: string }>(
        `SELECT outbox_event_type FROM outbox_event WHERE outbox_event_type = 'seat.changed'`,
      );
      expect(outbox.rowCount).toBeGreaterThanOrEqual(1);

      const idem = await fx.client.query<{
        idempotency_record_status: string;
        idempotency_record_http_status: number;
      }>(
        `SELECT idempotency_record_status, idempotency_record_http_status
         FROM idempotency_record WHERE user_id = $1 AND idempotency_record_key = $2`,
        [user.userId, idemKey],
      );
      expect(idem.rows[0]).toEqual({
        idempotency_record_status: 'completed',
        idempotency_record_http_status: 201,
      });

      await assertZeroOversellInvariants(fx.client, fx.eventId);
    });

    it('rejects exceeding per-user quota with 409 TICKET_LIMIT_EXCEEDED', async () => {
      const user = fx.users[0]!;

      const first = await injectCreateOrder(app, {
        userId: user.userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: {
          eventId: fx.eventPublicId,
          seats: [Number(fx.seatIds[0]), Number(fx.seatIds[1]), Number(fx.seatIds[2])],
        },
      });
      expect(first.statusCode).toBe(201);

      const second = await injectCreateOrder(app, {
        userId: user.userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: {
          eventId: fx.eventPublicId,
          seats: [Number(fx.seatIds[3]), Number(fx.seatIds[4])], // 3 + 2 = 5 > limit 4
        },
      });
      expect(second.statusCode).toBe(409);
      expect(second.json<{ code: string }>().code).toBe(ERROR_CODES.TICKET_LIMIT_EXCEEDED);
      await assertZeroOversellInvariants(fx.client, fx.eventId);
    });

    it('rejects standing tier over-capacity with 409 SOLD_OUT', async () => {
      // tierCapacity = 5, maxTicketsPerUser = 4
      const u1Res = await injectCreateOrder(app, {
        userId: fx.users[0]!.userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: {
          eventId: fx.eventPublicId,
          tiers: [{ ticketTierId: Number(fx.tierId), quantity: 4 }],
        },
      });
      expect(u1Res.statusCode).toBe(201);

      const u2Res = await injectCreateOrder(app, {
        userId: fx.users[1]!.userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: {
          eventId: fx.eventPublicId,
          tiers: [{ ticketTierId: Number(fx.tierId), quantity: 2 }], // only 1 left
        },
      });
      expect(u2Res.statusCode).toBe(409);
      expect(u2Res.json<{ code: string }>().code).toBe(ERROR_CODES.SOLD_OUT);
      await assertZeroOversellInvariants(fx.client, fx.eventId);
    });
  });

  describe('GET /orders/:orderId, /me/orders & IDOR protection', () => {
    it('returns order from Primary for owner and 404 NOT_FOUND for another user (IDOR)', async () => {
      const owner = fx.users[0]!;
      const attacker = fx.users[1]!;

      const created = await injectCreateOrder(app, {
        userId: owner.userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
      });
      expect(created.statusCode).toBe(201);
      const { orderId } = created.json<{ orderId: string }>();

      const ownerGet = await app.inject({
        method: 'GET',
        url: `/api/v1/orders/${orderId}`,
        headers: { 'x-dev-user': owner.userId },
      });
      expect(ownerGet.statusCode).toBe(200);
      expect(ownerGet.headers['x-data-source']).toBe('primary');
      expect(ownerGet.json<{ orderId: string }>().orderId).toBe(orderId);

      const attackerGet = await app.inject({
        method: 'GET',
        url: `/api/v1/orders/${orderId}`,
        headers: { 'x-dev-user': attacker.userId },
      });
      expect(attackerGet.statusCode).toBe(404);
      expect(attackerGet.json<{ code: string }>().code).toBe(ERROR_CODES.NOT_FOUND);

      const myOrders = await app.inject({
        method: 'GET',
        url: '/api/v1/me/orders',
        headers: { 'x-dev-user': owner.userId },
      });
      expect(myOrders.statusCode).toBe(200);
      expect(myOrders.headers['x-data-source']).toBe('primary');
      expect(myOrders.json<{ items: Array<{ orderId: string }> }>().items[0]?.orderId).toBe(
        orderId,
      );
    });
  });

  describe('POST /orders/:orderId/checkout & /cancel State Machine', () => {
    it('transitions pending -> payment_pending on checkout and rejects expired holds with 410 HOLD_EXPIRED', async () => {
      const owner = fx.users[0]!;
      const created = await injectCreateOrder(app, {
        userId: owner.userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
      });
      expect(created.statusCode).toBe(201);
      const { orderId } = created.json<{ orderId: string }>();

      const checkout = await injectCheckoutOrder(app, orderId, {
        userId: owner.userId,
        idempotencyKey: `checkout-${randomUUID()}`,
      });
      expect(checkout.statusCode).toBe(200);
      const checkoutBody = checkout.json<{
        status: string;
        paymentId: string | number;
        paymentUrl: string;
        paymentDeadlineAt: string;
      }>();
      expect(checkoutBody.status).toBe('payment_pending');
      expect(checkoutBody.paymentId).toBeTruthy();
      expect(checkoutBody.paymentUrl).toContain('mock-pay');
      expect(checkoutBody.paymentDeadlineAt).toBeTruthy();

      // Create second order and expire it directly in DB -> checkout must return 410 HOLD_EXPIRED
      const created2 = await injectCreateOrder(app, {
        userId: owner.userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[1])] },
      });
      expect(created2.statusCode).toBe(201);
      const { orderId: expiredOrderId } = created2.json<{ orderId: string }>();
      await fx.client.query(
        `UPDATE booking_order SET booking_order_expires_at = NOW() - INTERVAL '1 minute'
         WHERE booking_order_public_id = $1`,
        [expiredOrderId],
      );

      const expiredCheckout = await injectCheckoutOrder(app, expiredOrderId, {
        userId: owner.userId,
        idempotencyKey: `checkout-${randomUUID()}`,
      });
      expect(expiredCheckout.statusCode).toBe(410);
      expect(expiredCheckout.json<{ code: string }>().code).toBe(ERROR_CODES.HOLD_EXPIRED);
    });

    it('cancels pending order, releases seats/tier/quota, allows re-booking, and rejects cancel on confirmed order', async () => {
      const owner = fx.users[0]!;
      const otherUser = fx.users[1]!;

      const created = await injectCreateOrder(app, {
        userId: owner.userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: {
          eventId: fx.eventPublicId,
          seats: [Number(fx.seatIds[0])],
          tiers: [{ ticketTierId: Number(fx.tierId), quantity: 1 }],
        },
      });
      expect(created.statusCode).toBe(201);
      const { orderId } = created.json<{ orderId: string }>();

      const cancelRes = await injectCancelOrder(app, orderId, {
        userId: owner.userId,
        idempotencyKey: `cancel-${randomUUID()}`,
      });
      expect(cancelRes.statusCode).toBe(200);
      expect(cancelRes.json<{ status: string }>().status).toBe('cancelled');

      // Re-cancel with new idempotency key stays idempotent (200 cancelled)
      const cancelAgain = await injectCancelOrder(app, orderId, {
        userId: owner.userId,
        idempotencyKey: `cancel-${randomUUID()}`,
      });
      expect(cancelAgain.statusCode).toBe(200);
      expect(cancelAgain.json<{ status: string }>().status).toBe('cancelled');

      // Released seat can immediately be booked by another user
      const rebooked = await injectCreateOrder(app, {
        userId: otherUser.userId,
        idempotencyKey: `idem-${randomUUID()}`,
        payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
      });
      expect(rebooked.statusCode).toBe(201);

      // Force confirmed status -> cancel must reject with 409 INVALID_STATE_TRANSITION
      const { orderId: confirmedOrderId } = rebooked.json<{ orderId: string }>();
      await fx.client.query(
        `UPDATE booking_order SET booking_order_status = 'confirmed' WHERE booking_order_public_id = $1`,
        [confirmedOrderId],
      );
      const cancelConfirmed = await injectCancelOrder(app, confirmedOrderId, {
        userId: otherUser.userId,
        idempotencyKey: `cancel-${randomUUID()}`,
      });
      expect(cancelConfirmed.statusCode).toBe(409);
      expect(cancelConfirmed.json<{ code: string }>().code).toBe(
        ERROR_CODES.INVALID_STATE_TRANSITION,
      );

      await assertZeroOversellInvariants(fx.client, fx.eventId);
    });
  });

  describe('GET /me/tickets, JWT (jose) auth & pessimistic_skip_locked', () => {
    it('authenticates via jose Bearer JWT, returns owner tickets from Primary, and isolates other users', async () => {
      const owner = fx.users[0]!;
      const other = fx.users[1]!;

      const created = await injectCreateOrder(app, {
        userId: owner.userId,
        idempotencyKey: `idem-skip-${randomUUID()}`,
        lockStrategy: 'pessimistic_skip_locked',
        payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
      });
      expect(created.statusCode).toBe(201);
      expect(created.headers['x-lock-strategy']).toBe('pessimistic_skip_locked');
      const { orderId } = created.json<{ orderId: string }>();

      const orderDb = await fx.client.query<{ booking_order_id: string }>(
        `SELECT booking_order_id FROM booking_order WHERE booking_order_public_id = $1`,
        [orderId],
      );
      const ticketCode = `TKT-${randomUUID().slice(0, 8).toUpperCase()}`;
      await fx.client.query(
        `INSERT INTO ticket (ticket_code, booking_order_id, event_seat_id, ticket_status)
         VALUES ($1, $2, $3, 'valid')`,
        [ticketCode, orderDb.rows[0]!.booking_order_id, fx.seatIds[0]],
      );

      const jwtSecret = process.env.JWT_SECRET ?? 'change-me-in-local-env-at-least-32-chars-long';
      process.env.JWT_SECRET = jwtSecret;
      const ownerJwt = await new SignJWT({ role: 'customer' })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(owner.userId)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(new TextEncoder().encode(jwtSecret));

      const ownerTickets = await app.inject({
        method: 'GET',
        url: '/api/v1/me/tickets?cursor=&limit=10',
        headers: { authorization: `Bearer ${ownerJwt}` },
      });
      expect(ownerTickets.statusCode).toBe(200);
      expect(ownerTickets.headers['x-data-source']).toBe('primary');
      const body = ownerTickets.json<{
        items: Array<{ ticketCode: string; orderId: string; seat: { eventSeatId: number } | null }>;
        nextCursor: string | null;
      }>();
      expect(body.items).toHaveLength(1);
      expect(body.items[0]?.ticketCode).toBe(ticketCode);
      expect(body.items[0]?.orderId).toBe(orderId);
      expect(body.items[0]?.seat?.eventSeatId).toBe(Number(fx.seatIds[0]));
      expect(body.nextCursor).toBeNull();

      const otherTickets = await app.inject({
        method: 'GET',
        url: '/api/v1/me/tickets',
        headers: { 'x-dev-user': other.userId },
      });
      expect(otherTickets.statusCode).toBe(200);
      expect(otherTickets.json<{ items: unknown[] }>().items).toHaveLength(0);

      await assertZeroOversellInvariants(fx.client, fx.eventId);
    });
  });
});
