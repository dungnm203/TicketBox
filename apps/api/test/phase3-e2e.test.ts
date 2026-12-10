import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { ERROR_CODES, REDIS_KEYS } from '@ticketbox/contracts';
import { disconnectDatabase } from '@ticketbox/database';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../src/app.factory.js';
import { QueueService } from '../src/common/queue/queue.service.js';
import { RedisService } from '../src/common/redis/redis.service.js';
import { signWebhookPayload } from '../src/modules/payment/application/hmac.verifier.js';
import {
  assertZeroOversellInvariants,
  createBookingFixture,
  injectCheckoutOrder,
  injectCreateOrder,
  loadTestEnv,
  type BookingFixture,
} from './helpers/booking-test-fixture.js';

describe('Phase 3 E2E — Worker Queue, Payment Webhook, Catalog AP, Waiting Room, Admin, Lab & Docs', () => {
  let app: NestFastifyApplication;
  let fx: BookingFixture;
  const createdAdminEventPublicIds: string[] = [];

  beforeAll(async () => {
    loadTestEnv();
    process.env.JWT_SECRET =
      process.env.JWT_SECRET ?? 'phase3-e2e-jwt-secret-at-least-32-characters-long';
    process.env.WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'change-me-webhook-hmac-secret';
    app = await createApiApp();
  });

  afterAll(async () => {
    await app.close();
    await disconnectDatabase();
  });

  beforeEach(async () => {
    fx = await createBookingFixture({
      seatCount: 8,
      tierCapacity: 5,
      userCount: 3,
      maxTicketsPerUser: 4,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();

    try {
      const redis = await app.get(RedisService).ensureConnected();
      const keys = [
        REDIS_KEYS.seatMapLatest(fx.eventPublicId),
        REDIS_KEYS.seatMapVersion(fx.eventPublicId),
        REDIS_KEYS.waitingRoomQueue(fx.eventPublicId),
        REDIS_KEYS.tierGate(fx.eventPublicId, fx.tierId),
        ...createdAdminEventPublicIds.flatMap((id) => [
          REDIS_KEYS.seatMapLatest(id),
          REDIS_KEYS.seatMapVersion(id),
          REDIS_KEYS.waitingRoomQueue(id),
        ]),
      ];
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } catch {
      // Best-effort Redis cleanup
    }

    while (createdAdminEventPublicIds.length > 0) {
      const eventPublicId = createdAdminEventPublicIds.pop()!;
      try {
        const evtRes = await fx.client.query<{ event_id: string }>(
          `SELECT event_id FROM event WHERE event_public_id = $1`,
          [eventPublicId],
        );
        const adminEventId = evtRes.rows[0]?.event_id;
        if (!adminEventId) {
          continue;
        }

        const tierRows = await fx.client
          .query<{ ticket_tier_id: string }>(
            `SELECT ticket_tier_id FROM ticket_tier WHERE event_id = $1`,
            [adminEventId],
          )
          .catch(() => ({ rows: [] as Array<{ ticket_tier_id: string }> }));

        if (tierRows.rows.length > 0) {
          try {
            const redis = await app.get(RedisService).ensureConnected();
            await redis.del(
              ...tierRows.rows.map((t) => REDIS_KEYS.tierGate(eventPublicId, t.ticket_tier_id)),
            );
          } catch {
            // Best-effort Redis cleanup
          }
        }

        await fx.client.query('BEGIN');
        await fx.client.query(
          `DELETE FROM audit_log
           WHERE (audit_log_entity_type = 'event' AND audit_log_entity_id = $1)
              OR (audit_log_entity_type = 'booking_order'
                  AND audit_log_entity_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1))
              OR (audit_log_entity_type = 'payment'
                  AND audit_log_entity_id IN (
                    SELECT p.payment_id
                    FROM payment p
                    JOIN booking_order o ON o.booking_order_id = p.booking_order_id
                    WHERE o.event_id = $1
                  ))
              OR (audit_log_entity_type = 'event_seat'
                  AND audit_log_entity_id IN (SELECT event_seat_id FROM event_seat WHERE event_id = $1))`,
          [adminEventId],
        );
        await fx.client.query(
          `DELETE FROM outbox_event
           WHERE outbox_event_aggregate_id = $1
              OR outbox_event_payload->>'eventId' = $2`,
          [adminEventId, eventPublicId],
        );
        await fx.client.query(
          `DELETE FROM ticket
           WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
          [adminEventId],
        );
        await fx.client.query(
          `DELETE FROM payment_webhook_event
           WHERE payment_id IN (
             SELECT p.payment_id
             FROM payment p
             JOIN booking_order o ON o.booking_order_id = p.booking_order_id
             WHERE o.event_id = $1
           )`,
          [adminEventId],
        );
        await fx.client.query(
          `DELETE FROM payment
           WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
          [adminEventId],
        );
        await fx.client.query(
          `DELETE FROM seat_hold
           WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
          [adminEventId],
        );
        await fx.client.query(
          `DELETE FROM tier_hold
           WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
          [adminEventId],
        );
        await fx.client.query(`DELETE FROM booking_order WHERE event_id = $1`, [adminEventId]);
        await fx.client.query(`DELETE FROM user_event_quota WHERE event_id = $1`, [adminEventId]);
        await fx.client.query(`DELETE FROM event_seat WHERE event_id = $1`, [adminEventId]);
        await fx.client.query(`DELETE FROM ticket_tier WHERE event_id = $1`, [adminEventId]);
        await fx.client.query(`DELETE FROM event_area WHERE event_id = $1`, [adminEventId]);
        await fx.client.query(`DELETE FROM event WHERE event_id = $1`, [adminEventId]);
        await fx.client.query('COMMIT');
      } catch {
        await fx.client.query('ROLLBACK').catch(() => undefined);
      }
    }

    await fx.cleanup();
  });

  it('ingests HMAC webhooks, deduplicates providerEventId, confirms TX2 inline on Redis fallback, and serves /me/tickets', async () => {
    const buyer = fx.users[0]!;
    const createRes = await injectCreateOrder(app, {
      userId: buyer.userId,
      idempotencyKey: `p3-order-${randomUUID()}`,
      payload: {
        eventId: fx.eventPublicId,
        seats: [Number(fx.seatIds[0])],
        tiers: [{ ticketTierId: Number(fx.tierId), quantity: 1 }],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { orderId } = createRes.json<{ orderId: string }>();

    const checkoutRes = await injectCheckoutOrder(app, orderId, {
      userId: buyer.userId,
      idempotencyKey: `p3-checkout-${randomUUID()}`,
    });
    expect(checkoutRes.statusCode).toBe(200);
    const { paymentUrl } = checkoutRes.json<{ paymentUrl: string }>();
    const providerRef = paymentUrl.split('/').pop()!;

    // Invalid HMAC signature must return 401
    const badSigPayload = {
      providerEventId: `bad-${randomUUID()}`,
      providerRef,
      status: 'succeeded',
      amount: 2_800_000,
      currency: 'VND',
    };
    const badWebhook = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/payments/mock',
      headers: {
        'content-type': 'application/json',
        'x-webhook-signature': '0'.repeat(64),
      },
      payload: badSigPayload,
    });
    expect(badWebhook.statusCode).toBe(401);

    // Simulate BullMQ enqueue failure so PaymentService executes TX2 remote_apply inline
    const queueService = app.get(QueueService);
    vi.spyOn(queueService, 'enqueuePaymentProcess').mockRejectedValueOnce(new Error('Redis down'));

    const providerEventId = `evt-confirm-${randomUUID()}`;
    const completeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/mock-payments/${providerRef}/complete`,
      headers: { 'content-type': 'application/json' },
      payload: { status: 'succeeded', providerEventId },
    });
    expect(completeRes.statusCode).toBe(200);
    expect(completeRes.json<{ received: boolean; duplicate: boolean; mode: string }>()).toMatchObject(
      {
        received: true,
        duplicate: false,
        mode: 'inline',
      },
    );

    // Duplicate webhook with same providerEventId & valid HMAC -> duplicate: true
    const dupPayload = {
      providerEventId,
      providerRef,
      status: 'succeeded',
      amount: 2_800_000,
      currency: 'VND',
    };
    const dupRaw = JSON.stringify(dupPayload);
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/payments/mock',
      headers: {
        'content-type': 'application/json',
        'x-webhook-signature': signWebhookPayload(dupRaw),
      },
      payload: dupRaw,
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json<{ received: boolean; duplicate: boolean }>()).toEqual({
      received: true,
      duplicate: true,
    });

    // Verify order confirmed & tickets issued
    const ticketsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me/tickets',
      headers: { 'x-dev-user': buyer.userId },
    });
    expect(ticketsRes.statusCode).toBe(200);
    const ticketsBody = ticketsRes.json<{ items: Array<{ orderId: string }> }>();
    expect(ticketsBody.items.filter((t) => t.orderId === orderId)).toHaveLength(2);

    await assertZeroOversellInvariants(fx.client, fx.eventId);
  });

  it('marks late webhook after hold expiry as payment_received_seat_lost without touching rebooked seat', async () => {
    const buyer1 = fx.users[0]!;
    const buyer2 = fx.users[1]!;

    const order1Res = await injectCreateOrder(app, {
      userId: buyer1.userId,
      idempotencyKey: `p3-late-o1-${randomUUID()}`,
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
    });
    expect(order1Res.statusCode).toBe(201);
    const { orderId: order1Id } = order1Res.json<{ orderId: string }>();

    const checkout1 = await injectCheckoutOrder(app, order1Id, {
      userId: buyer1.userId,
      idempotencyKey: `p3-late-c1-${randomUUID()}`,
    });
    const providerRef1 = checkout1.json<{ paymentUrl: string }>().paymentUrl.split('/').pop()!;

    // Simulate sweeper expiring order 1 and releasing seat 0
    await fx.client.query('BEGIN');
    await fx.client.query(
      `UPDATE booking_order SET booking_order_status = 'expired' WHERE booking_order_public_id = $1`,
      [order1Id],
    );
    await fx.client.query(
      `UPDATE seat_hold SET seat_hold_status = 'expired'
       WHERE booking_order_id = (SELECT booking_order_id FROM booking_order WHERE booking_order_public_id = $1)`,
      [order1Id],
    );
    await fx.client.query(
      `UPDATE event_seat SET event_seat_status = 'available', event_seat_version = event_seat_version + 1
       WHERE event_seat_id = $1`,
      [fx.seatIds[0]],
    );
    await fx.client.query(
      `UPDATE user_event_quota SET user_event_quota_used_qty = 0 WHERE user_id = $1 AND event_id = $2`,
      [buyer1.userId, fx.eventId],
    );
    await fx.client.query('COMMIT');

    // Buyer 2 legitimately acquires seat 0
    const order2Res = await injectCreateOrder(app, {
      userId: buyer2.userId,
      idempotencyKey: `p3-late-o2-${randomUUID()}`,
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
    });
    expect(order2Res.statusCode).toBe(201);

    // Late webhook arrives for buyer 1
    vi.spyOn(app.get(QueueService), 'enqueuePaymentProcess').mockRejectedValueOnce(
      new Error('Redis down'),
    );
    const lateWebhook = await app.inject({
      method: 'POST',
      url: `/api/v1/mock-payments/${providerRef1}/complete`,
      headers: { 'content-type': 'application/json' },
      payload: { status: 'succeeded' },
    });
    expect(lateWebhook.statusCode).toBe(200);

    const order1Row = await fx.client.query<{ booking_order_status: string }>(
      `SELECT booking_order_status FROM booking_order WHERE booking_order_public_id = $1`,
      [order1Id],
    );
    expect(order1Row.rows[0]?.booking_order_status).toBe('payment_received_seat_lost');

    const refundOutbox = await fx.client.query<{ outbox_event_type: string }>(
      `SELECT outbox_event_type FROM outbox_event
       WHERE outbox_event_type = 'payment.refund_requested'
         AND outbox_event_payload->>'orderId' = $1`,
      [order1Id],
    );
    expect(refundOutbox.rowCount).toBe(1);

    await assertZeroOversellInvariants(fx.client, fx.eventId);
  });

  it('serves AP catalog endpoints with Redis seat-map caching and replica routing', async () => {
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/events?status=on_sale&limit=10',
    });
    expect(listRes.statusCode).toBe(200);
    expect(['replica', 'primary']).toContain(listRes.headers['x-data-source']);

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${fx.eventPublicId}`,
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json<{ eventId: string; areas: unknown[] }>().areas.length).toBeGreaterThan(0);

    const firstMap = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${fx.eventPublicId}/seat-map`,
    });
    expect(firstMap.statusCode).toBe(200);
    expect(['replica', 'primary']).toContain(firstMap.headers['x-data-source']);

    const cachedMap = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${fx.eventPublicId}/seat-map`,
    });
    expect(cachedMap.statusCode).toBe(200);
    expect(cachedMap.headers['x-data-source']).toBe('cache');
  });

  it('enforces waiting room single-use admission JWT while preserving idempotent replay', async () => {
    await fx.client.query(
      `UPDATE event SET event_waiting_room_enabled = true WHERE event_id = $1`,
      [fx.eventId],
    );

    const user = fx.users[0]!;
    const noTokenRes = await injectCreateOrder(app, {
      userId: user.userId,
      idempotencyKey: `wr-notok-${randomUUID()}`,
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
    });
    expect(noTokenRes.statusCode).toBe(403);
    expect(noTokenRes.json<{ code: string }>().code).toBe(ERROR_CODES.ADMISSION_REQUIRED);

    const joinRes = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${fx.eventPublicId}/waiting-room/join`,
      headers: { 'x-dev-user': user.userId },
    });
    expect(joinRes.statusCode).toBe(202);
    expect(joinRes.json<{ position: number }>().position).toBeGreaterThanOrEqual(1);

    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${fx.eventPublicId}/waiting-room/status`,
      headers: { 'x-dev-user': user.userId },
    });
    expect(statusRes.statusCode).toBe(200);
    const statusBody = statusRes.json<{ status: string; admissionToken?: string }>();
    expect(statusBody.status).toBe('admitted');
    expect(statusBody.admissionToken).toBeTruthy();

    const idemKey = `wr-idem-${randomUUID()}`;
    const admittedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: {
        'content-type': 'application/json',
        'x-dev-user': user.userId,
        'idempotency-key': idemKey,
        'x-admission-token': statusBody.admissionToken!,
      },
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
    });
    expect(admittedRes.statusCode).toBe(201);

    // Replaying same Idempotency-Key MUST succeed even though jti was consumed
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: {
        'content-type': 'application/json',
        'x-dev-user': user.userId,
        'idempotency-key': idemKey,
        'x-admission-token': statusBody.admissionToken!,
      },
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[0])] },
    });
    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.headers['idempotent-replayed']).toBe('true');

    // Reusing consumed token with a NEW Idempotency-Key MUST fail 403
    const reuseRes = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: {
        'content-type': 'application/json',
        'x-dev-user': user.userId,
        'idempotency-key': `wr-reuse-${randomUUID()}`,
        'x-admission-token': statusBody.admissionToken!,
      },
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[1])] },
    });
    expect(reuseRes.statusCode).toBe(403);
    expect(reuseRes.json<{ code: string }>().code).toBe(ERROR_CODES.ADMISSION_REQUIRED);

    await assertZeroOversellInvariants(fx.client, fx.eventId);
  });

  it('supports redis_gate_db_commit with oversell protection and pre-commit compensation', async () => {
    const redis = await app.get(RedisService).ensureConnected();
    await redis.set(REDIS_KEYS.tierGate(fx.eventPublicId, fx.tierId), '5');

    const okRes = await injectCreateOrder(app, {
      userId: fx.users[0]!.userId,
      idempotencyKey: `gate-ok-${randomUUID()}`,
      lockStrategy: 'redis_gate_db_commit',
      payload: {
        eventId: fx.eventPublicId,
        tiers: [{ ticketTierId: Number(fx.tierId), quantity: 3 }],
      },
    });
    expect(okRes.statusCode).toBe(201);
    expect(await redis.get(REDIS_KEYS.tierGate(fx.eventPublicId, fx.tierId))).toBe('2');

    // Exceeding remaining capacity in Redis gate fails fast with 409 SOLD_OUT
    const soldOutRes = await injectCreateOrder(app, {
      userId: fx.users[1]!.userId,
      idempotencyKey: `gate-soldout-${randomUUID()}`,
      lockStrategy: 'redis_gate_db_commit',
      payload: {
        eventId: fx.eventPublicId,
        tiers: [{ ticketTierId: Number(fx.tierId), quantity: 4 }],
      },
    });
    expect(soldOutRes.statusCode).toBe(409);
    expect(soldOutRes.json<{ code: string }>().code).toBe(ERROR_CODES.SOLD_OUT);
    expect(await redis.get(REDIS_KEYS.tierGate(fx.eventPublicId, fx.tierId))).toBe('2');

    // Pre-commit TX1 failure (exceeds per-user quota 4) compensates Redis gate counter back to 2
    const compRes = await injectCreateOrder(app, {
      userId: fx.users[0]!.userId,
      idempotencyKey: `gate-comp-${randomUUID()}`,
      lockStrategy: 'redis_gate_db_commit',
      payload: {
        eventId: fx.eventPublicId,
        tiers: [{ ticketTierId: Number(fx.tierId), quantity: 2 }],
      },
    });
    expect(compRes.statusCode).toBe(409);
    expect(compRes.json<{ code: string }>().code).toBe(ERROR_CODES.TICKET_LIMIT_EXCEEDED);
    expect(await redis.get(REDIS_KEYS.tierGate(fx.eventPublicId, fx.tierId))).toBe('2');

    await assertZeroOversellInvariants(fx.client, fx.eventId);
  });

  it('supports admin CRUD/publish/refund, lab diagnostics, /metrics, and /api/docs', async () => {
    const adminHeader = `${fx.users[0]!.userId}:admin`;

    const createEventRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/events',
      headers: {
        'content-type': 'application/json',
        'x-dev-user': adminHeader,
        'idempotency-key': `adm-evt-${randomUUID()}`,
      },
      payload: {
        venueId: Number(fx.venueId),
        name: `Admin E2E Event ${randomUUID()}`,
        startsAt: new Date(Date.now() + 86_400_000).toISOString(),
        saleStartsAt: new Date(Date.now() - 60_000).toISOString(),
        maxTicketsPerUser: 4,
        holdTtlSeconds: 300,
        waitingRoomEnabled: false,
      },
    });
    expect(createEventRes.statusCode).toBe(201);
    const adminEventId = createEventRes.json<{ eventId: string }>().eventId;
    createdAdminEventPublicIds.push(adminEventId);

    const addStandingRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/events/${adminEventId}/areas`,
      headers: {
        'content-type': 'application/json',
        'x-dev-user': adminHeader,
        'idempotency-key': `adm-area-${randomUUID()}`,
      },
      payload: {
        name: 'GA',
        type: 'standing',
        priceAmount: 500_000,
        currency: 'VND',
        capacity: 50,
      },
    });
    expect(addStandingRes.statusCode).toBe(201);

    const publishRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/events/${adminEventId}/publish`,
      headers: { 'x-dev-user': adminHeader },
    });
    expect(publishRes.statusCode).toBe(200);
    expect(publishRes.json<{ status: string; warmedTiers: number }>()).toMatchObject({
      status: 'on_sale',
      warmedTiers: 1,
    });

    const invRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/events/${adminEventId}/inventory`,
      headers: { 'x-dev-user': adminHeader },
    });
    expect(invRes.statusCode).toBe(200);

    // Confirm an order on fixture event, then refund via admin endpoint
    const orderRes = await injectCreateOrder(app, {
      userId: fx.users[0]!.userId,
      idempotencyKey: `adm-ord-${randomUUID()}`,
      payload: { eventId: fx.eventPublicId, seats: [Number(fx.seatIds[2])] },
    });
    const orderId = orderRes.json<{ orderId: string }>().orderId;
    const chkRes = await injectCheckoutOrder(app, orderId, {
      userId: fx.users[0]!.userId,
      idempotencyKey: `adm-chk-${randomUUID()}`,
    });
    const ref = chkRes.json<{ paymentUrl: string }>().paymentUrl.split('/').pop()!;
    vi.spyOn(app.get(QueueService), 'enqueuePaymentProcess').mockRejectedValueOnce(
      new Error('Redis down'),
    );
    await app.inject({
      method: 'POST',
      url: `/api/v1/mock-payments/${ref}/complete`,
      headers: { 'content-type': 'application/json' },
      payload: { status: 'succeeded' },
    });

    const refundRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/refund`,
      headers: {
        'content-type': 'application/json',
        'x-dev-user': adminHeader,
        'idempotency-key': `adm-ref-${randomUUID()}`,
      },
      payload: { reason: 'Admin integration test refund' },
    });
    expect(refundRes.statusCode).toBe(200);
    expect(refundRes.json<{ status: string }>().status).toBe('refunded');

    // Lab, health, metrics & docs
    const invCheck = await app.inject({
      method: 'GET',
      url: '/api/v1/lab/invariants',
      headers: { 'x-dev-user': `${fx.users[0]!.userId}:ops` },
    });
    expect(invCheck.statusCode).toBe(200);
    expect(invCheck.json<{ ok: boolean }>().ok).toBe(true);

    const readyRes = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json<{ primary: string }>().primary).toBe('up');

    const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.body).toContain('http_request_duration_seconds');

    const docsRes = await app.inject({ method: 'GET', url: '/api/docs/' });
    expect(docsRes.statusCode).toBe(200);
    expect(docsRes.body.toLowerCase()).toContain('scalar');

    const openApiRes = await app.inject({ method: 'GET', url: '/api/docs/openapi.json' });
    expect(openApiRes.statusCode).toBe(200);
    const spec = openApiRes.json<{ paths: Record<string, unknown> }>();
    expect(spec.paths['/api/v1/orders']).toBeDefined();

    await assertZeroOversellInvariants(fx.client, fx.eventId);
  });
});
