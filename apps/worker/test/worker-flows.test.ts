import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PUBSUB_CHANNELS,
  QUEUE_NAMES,
  REDIS_KEYS,
  type PaymentProcessJobPayload,
  type RefundProcessJobPayload,
  type TicketIssueJobPayload,
} from '@ticketbox/contracts';
import {
  createDirectPgClient,
  disconnectDatabase,
  type DirectPgClient,
} from '@ticketbox/database';
import { Queue } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runHoldSweeperOnce } from '../src/jobs/hold-sweeper.js';
import { runOutboxRelayOnce } from '../src/jobs/outbox-relay.js';
import { processPaymentWebhookJob } from '../src/jobs/payment-processor.js';
import { runReconciliationJob } from '../src/jobs/reconciliation.js';
import { processRefundJob } from '../src/jobs/refund-processor.js';
import { processTicketIssueJob } from '../src/jobs/ticket-issuer.js';
import {
  createBullMqConnection,
  createWorkerRedisClient,
  ensureWorkerRedisConnected,
} from '../src/lib/redis.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadEnv(): void {
  try {
    process.loadEnvFile(path.resolve(__dirname, '../../../.env'));
  } catch {
    // Use existing process.env when .env is absent
  }
}

interface WorkerFixture {
  client: DirectPgClient;
  userId: string;
  venueId: string;
  eventId: string;
  eventPublicId: string;
  seatedAreaId: string;
  standingAreaId: string;
  seatIds: string[];
  tierId: string;
  cleanup: () => Promise<void>;
}

async function createWorkerFixture(): Promise<WorkerFixture> {
  loadEnv();
  const url = process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_DIRECT_URL or DATABASE_URL is required for worker integration tests');
  }

  const client = createDirectPgClient(url);
  await client.connect();

  const suffix = randomUUID();
  const userRes = await client.query<{ user_id: string }>(
    `INSERT INTO app_user (
       app_user_public_id, app_user_email, app_user_password_hash, app_user_display_name, app_user_role
     )
     VALUES ($1, $2, 'test-hash', 'Worker Flow User', 'customer')
     RETURNING user_id`,
    [randomUUID(), `worker-test-${suffix}@ticketbox.test`],
  );
  const userId = userRes.rows[0]!.user_id;

  const venueRes = await client.query<{ venue_id: string }>(
    `INSERT INTO venue (venue_name, venue_address)
     VALUES ($1, 'Worker Test Address')
     RETURNING venue_id`,
    [`Worker Venue ${suffix}`],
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
       NOW() + INTERVAL '7 days', NOW() - INTERVAL '1 hour',
       'on_sale', 6, 300
     )
     RETURNING event_id`,
    [eventPublicId, venueId, `Worker Event ${suffix}`],
  );
  const eventId = eventRes.rows[0]!.event_id;

  const seatedAreaRes = await client.query<{ event_area_id: string }>(
    `INSERT INTO event_area (
       event_id, event_area_name, event_area_type, event_area_price_amount, event_area_currency
     )
     VALUES ($1, 'Seated A', 'seated', 1000000, 'VND')
     RETURNING event_area_id`,
    [eventId],
  );
  const seatedAreaId = seatedAreaRes.rows[0]!.event_area_id;

  const seatsRes = await client.query<{ event_seat_id: string }>(
    `INSERT INTO event_seat (event_area_id, event_id, event_seat_row, event_seat_number)
     SELECT $1, $2, 'A', n
     FROM generate_series(1, 4) AS n
     RETURNING event_seat_id`,
    [seatedAreaId, eventId],
  );
  const seatIds = seatsRes.rows.map((r) => r.event_seat_id);

  const standingAreaRes = await client.query<{ event_area_id: string }>(
    `INSERT INTO event_area (
       event_id, event_area_name, event_area_type, event_area_price_amount, event_area_currency
     )
     VALUES ($1, 'Standing GA', 'standing', 500000, 'VND')
     RETURNING event_area_id`,
    [eventId],
  );
  const standingAreaId = standingAreaRes.rows[0]!.event_area_id;

  const tierRes = await client.query<{ ticket_tier_id: string }>(
    `INSERT INTO ticket_tier (event_area_id, event_id, ticket_tier_capacity)
     VALUES ($1, $2, 20)
     RETURNING ticket_tier_id`,
    [standingAreaId, eventId],
  );
  const tierId = tierRes.rows[0]!.ticket_tier_id;

  const cleanup = async (): Promise<void> => {
    try {
      await client.query('BEGIN');
      await client.query(
        `DELETE FROM processed_event
         WHERE outbox_event_id IN (
           SELECT outbox_event_id FROM outbox_event
           WHERE (outbox_event_aggregate_type = 'booking_order' AND outbox_event_aggregate_id IN (
             SELECT booking_order_id FROM booking_order WHERE event_id = $1
           ))
           OR (outbox_event_aggregate_type = 'event' AND outbox_event_aggregate_id = $1)
         )`,
        [eventId],
      );
      await client.query(
        `DELETE FROM audit_log
         WHERE (audit_log_entity_type = 'booking_order' AND audit_log_entity_id IN (
           SELECT booking_order_id FROM booking_order WHERE event_id = $1
         ))
         OR (audit_log_entity_type = 'payment_webhook_event' AND audit_log_entity_id IN (
           SELECT w.payment_webhook_event_id
           FROM payment_webhook_event w
           JOIN payment p ON p.payment_id = w.payment_id
           JOIN booking_order o ON o.booking_order_id = p.booking_order_id
           WHERE o.event_id = $1
         ))`,
        [eventId],
      );
      await client.query(
        `DELETE FROM outbox_event
         WHERE (outbox_event_aggregate_type = 'booking_order' AND outbox_event_aggregate_id IN (
           SELECT booking_order_id FROM booking_order WHERE event_id = $1
         ))
         OR (outbox_event_aggregate_type = 'event' AND outbox_event_aggregate_id = $1)`,
        [eventId],
      );
      await client.query(
        `DELETE FROM ticket
         WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
        [eventId],
      );
      await client.query(
        `DELETE FROM payment_webhook_event
         WHERE payment_id IN (
           SELECT p.payment_id FROM payment p
           JOIN booking_order o ON o.booking_order_id = p.booking_order_id
           WHERE o.event_id = $1
         )`,
        [eventId],
      );
      await client.query(
        `DELETE FROM payment
         WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
        [eventId],
      );
      await client.query(
        `DELETE FROM seat_hold
         WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
        [eventId],
      );
      await client.query(
        `DELETE FROM tier_hold
         WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
        [eventId],
      );
      await client.query(`DELETE FROM booking_order WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM user_event_quota WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM event_seat WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM ticket_tier WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM event_area WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM event WHERE event_id = $1`, [eventId]);
      await client.query(`DELETE FROM venue WHERE venue_id = $1`, [venueId]);
      await client.query(`DELETE FROM app_user WHERE user_id = $1`, [userId]);
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
    } finally {
      await client.end();
    }
  };

  return {
    client,
    userId,
    venueId,
    eventId,
    eventPublicId,
    seatedAreaId,
    standingAreaId,
    seatIds,
    tierId,
    cleanup,
  };
}

describe('Ticketbox Worker Flows (Live PostgreSQL + Redis)', () => {
  let fx: WorkerFixture;
  const redis = createWorkerRedisClient();
  const bullConn = createBullMqConnection();
  const ticketQueue = new Queue<TicketIssueJobPayload>(QUEUE_NAMES.TICKET_ISSUE, {
    connection: bullConn,
  });
  const refundQueue = new Queue<RefundProcessJobPayload>(QUEUE_NAMES.REFUND_PROCESS, {
    connection: bullConn,
  });
  const paymentQueue = new Queue<PaymentProcessJobPayload>(QUEUE_NAMES.PAYMENT_PROCESS, {
    connection: bullConn,
  });

  beforeAll(async () => {
    loadEnv();
    await ensureWorkerRedisConnected(redis);
  });

  afterAll(async () => {
    await Promise.allSettled([ticketQueue.close(), refundQueue.close(), paymentQueue.close()]);
    await redis.quit().catch(() => redis.disconnect());
    await bullConn.quit().catch(() => bullConn.disconnect());
    await disconnectDatabase();
  });

  beforeEach(async () => {
    fx = await createWorkerFixture();
  });

  afterEach(async () => {
    await redis
      .del(
        REDIS_KEYS.seatMapVersion(fx.eventPublicId),
        REDIS_KEYS.seatMapLatest(fx.eventPublicId),
        REDIS_KEYS.tierGate(fx.eventPublicId, fx.tierId),
      )
      .catch(() => undefined);
    await fx.cleanup();
  });

  it('hold-sweeper expires overdue holds safely across parallel sweepers and emits outbox events', async () => {
    const orderPublicId = randomUUID();
    const seatId = fx.seatIds[0]!;

    await fx.client.query(`UPDATE event_seat SET event_seat_status = 'held' WHERE event_seat_id = $1`, [
      seatId,
    ]);
    await fx.client.query(
      `UPDATE ticket_tier SET ticket_tier_held_qty = 2 WHERE ticket_tier_id = $1`,
      [fx.tierId],
    );
    await fx.client.query(
      `INSERT INTO user_event_quota (user_id, event_id, user_event_quota_used_qty, user_event_quota_limit_qty)
       VALUES ($1, $2, 3, 6)`,
      [fx.userId, fx.eventId],
    );

    const ordRes = await fx.client.query<{ booking_order_id: string }>(
      `INSERT INTO booking_order (
         booking_order_public_id, user_id, event_id, booking_order_status,
         booking_order_total_amount, booking_order_currency, booking_order_expires_at
       )
       VALUES ($1, $2, $3, 'pending', 2000000, 'VND', NOW() - INTERVAL '5 seconds')
       RETURNING booking_order_id`,
      [orderPublicId, fx.userId, fx.eventId],
    );
    const orderId = ordRes.rows[0]!.booking_order_id;

    await fx.client.query(
      `INSERT INTO seat_hold (
         booking_order_id, event_seat_id, user_id,
         seat_hold_status, seat_hold_price_amount, seat_hold_expires_at
       )
       VALUES ($1, $2, $3, 'active', 1000000, NOW() - INTERVAL '5 seconds')`,
      [orderId, seatId, fx.userId],
    );
    await fx.client.query(
      `INSERT INTO tier_hold (
         booking_order_id, ticket_tier_id, tier_hold_qty,
         tier_hold_status, tier_hold_unit_price_amount, tier_hold_expires_at
       )
       VALUES ($1, $2, 2, 'active', 500000, NOW() - INTERVAL '5 seconds')`,
      [orderId, fx.tierId],
    );

    const [r1, r2] = await Promise.all([runHoldSweeperOnce(), runHoldSweeperOnce()]);
    expect(r1.releasedOrders + r2.releasedOrders).toBe(1);

    const seatCheck = await fx.client.query<{ event_seat_status: string }>(
      `SELECT event_seat_status FROM event_seat WHERE event_seat_id = $1`,
      [seatId],
    );
    expect(seatCheck.rows[0]?.event_seat_status).toBe('available');

    const tierCheck = await fx.client.query<{ ticket_tier_held_qty: number }>(
      `SELECT ticket_tier_held_qty FROM ticket_tier WHERE ticket_tier_id = $1`,
      [fx.tierId],
    );
    expect(tierCheck.rows[0]?.ticket_tier_held_qty).toBe(0);

    const quotaCheck = await fx.client.query<{ user_event_quota_used_qty: number }>(
      `SELECT user_event_quota_used_qty FROM user_event_quota WHERE user_id = $1 AND event_id = $2`,
      [fx.userId, fx.eventId],
    );
    expect(quotaCheck.rows[0]?.user_event_quota_used_qty).toBe(0);
  });

  it('payment-processor confirms payment_pending order, outbox-relay dispatches Pub/Sub & BullMQ, and ticket-issuer dedupes', async () => {
    const orderPublicId = randomUUID();
    const seatId = fx.seatIds[1]!;
    const providerRef = `PAY_${randomUUID().slice(0, 12)}`;
    const providerEventId = `evt_${randomUUID()}`;

    await fx.client.query(`UPDATE event_seat SET event_seat_status = 'held' WHERE event_seat_id = $1`, [
      seatId,
    ]);
    await fx.client.query(
      `UPDATE ticket_tier SET ticket_tier_held_qty = 1 WHERE ticket_tier_id = $1`,
      [fx.tierId],
    );

    const ordRes = await fx.client.query<{ booking_order_id: string }>(
      `INSERT INTO booking_order (
         booking_order_public_id, user_id, event_id, booking_order_status,
         booking_order_total_amount, booking_order_currency,
         booking_order_expires_at, booking_order_payment_deadline_at
       )
       VALUES (
         $1, $2, $3, 'payment_pending', 1500000, 'VND',
         NOW() + INTERVAL '5 minutes', NOW() + INTERVAL '10 minutes'
       )
       RETURNING booking_order_id`,
      [orderPublicId, fx.userId, fx.eventId],
    );
    const bookingOrderId = ordRes.rows[0]!.booking_order_id;

    await fx.client.query(
      `INSERT INTO seat_hold (
         booking_order_id, event_seat_id, user_id,
         seat_hold_status, seat_hold_price_amount, seat_hold_expires_at
       )
       VALUES ($1, $2, $3, 'payment_pending', 1000000, NOW() + INTERVAL '10 minutes')`,
      [bookingOrderId, seatId, fx.userId],
    );
    await fx.client.query(
      `INSERT INTO tier_hold (
         booking_order_id, ticket_tier_id, tier_hold_qty,
         tier_hold_status, tier_hold_unit_price_amount, tier_hold_expires_at
       )
       VALUES ($1, $2, 1, 'payment_pending', 500000, NOW() + INTERVAL '10 minutes')`,
      [bookingOrderId, fx.tierId],
    );

    const payRes = await fx.client.query<{ payment_id: string }>(
      `INSERT INTO payment (
         booking_order_id, payment_provider, payment_provider_ref,
         payment_status, payment_amount, payment_currency
       )
       VALUES ($1, 'mock', $2, 'initiated', 1500000, 'VND')
       RETURNING payment_id`,
      [bookingOrderId, providerRef],
    );
    const paymentId = payRes.rows[0]!.payment_id;

    const whRes = await fx.client.query<{ payment_webhook_event_id: string }>(
      `INSERT INTO payment_webhook_event (
         payment_webhook_event_provider, payment_webhook_event_provider_event_id,
         payment_id, payment_webhook_event_payload, payment_webhook_event_status
       )
       VALUES ('mock', $1, $2, $3::jsonb, 'received')
       RETURNING payment_webhook_event_id`,
      [
        providerEventId,
        paymentId,
        JSON.stringify({
          providerEventId,
          providerRef,
          status: 'succeeded',
          amount: 1500000,
          currency: 'VND',
        }),
      ],
    );
    const webhookEventId = whRes.rows[0]!.payment_webhook_event_id;

    const outcome = await processPaymentWebhookJob({
      webhookEventId,
      provider: 'mock',
      providerEventId,
    });
    expect(outcome).toBe('confirmed');

    // Sync barrier verification on retry
    const barrierOutcome = await processPaymentWebhookJob({
      webhookEventId,
      provider: 'mock',
      providerEventId,
    });
    expect(barrierOutcome).toBe('sync_barrier_verified');

    const replayOutcome = await processPaymentWebhookJob({
      webhookEventId,
      provider: 'mock',
      providerEventId,
    });
    expect(replayOutcome).toBe('already_processed');

    // Verify tickets created (1 seated + 1 standing)
    const ticketsRes = await fx.client.query<{ event_seat_id: string | null; ticket_tier_id: string | null }>(
      `SELECT event_seat_id, ticket_tier_id FROM ticket WHERE booking_order_id = $1`,
      [bookingOrderId],
    );
    expect(ticketsRes.rows).toHaveLength(2);

    // Subscribe to Redis seat changes and run outbox relay
    const subscriber = createWorkerRedisClient();
    await ensureWorkerRedisConnected(subscriber);
    const messages: string[] = [];
    subscriber.on('message', (_channel: string, msg: string) => {
      messages.push(msg);
    });
    await subscriber.subscribe(PUBSUB_CHANNELS.seatChanges(fx.eventPublicId));

    const relayRes = await runOutboxRelayOnce({ redis, ticketQueue, refundQueue });
    expect(relayRes.dispatched).toBeGreaterThanOrEqual(3);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(messages.length).toBeGreaterThanOrEqual(2);
    await subscriber.unsubscribe(PUBSUB_CHANNELS.seatChanges(fx.eventPublicId));
    await subscriber.quit().catch(() => subscriber.disconnect());

    // Verify ticket-issuer dedupe
    const outboxConfirmRes = await fx.client.query<{ outbox_event_id: string }>(
      `SELECT outbox_event_id FROM outbox_event
       WHERE outbox_event_aggregate_id = $1 AND outbox_event_type = 'order.confirmed'`,
      [bookingOrderId],
    );
    const outboxId = outboxConfirmRes.rows[0]!.outbox_event_id;

    const issue1 = await processTicketIssueJob({
      outboxEventId: outboxId,
      orderId: orderPublicId,
      bookingOrderId,
      eventId: fx.eventPublicId,
      userId: fx.userId,
    });
    const issue2 = await processTicketIssueJob({
      outboxEventId: outboxId,
      orderId: orderPublicId,
      bookingOrderId,
      eventId: fx.eventPublicId,
      userId: fx.userId,
    });
    expect(issue1).toBe('issued');
    expect(issue2).toBe('duplicate');
  });

  it('handles payment_received_seat_lost -> refund-processor and reconciliation redis_gate', async () => {
    const orderPublicId = randomUUID();
    const providerRef = `PAY_LOST_${randomUUID().slice(0, 10)}`;
    const providerEventId = `evt_lost_${randomUUID()}`;

    const ordRes = await fx.client.query<{ booking_order_id: string }>(
      `INSERT INTO booking_order (
         booking_order_public_id, user_id, event_id, booking_order_status,
         booking_order_total_amount, booking_order_currency, booking_order_expires_at
       )
       VALUES ($1, $2, $3, 'expired', 1000000, 'VND', NOW() - INTERVAL '1 minute')
       RETURNING booking_order_id`,
      [orderPublicId, fx.userId, fx.eventId],
    );
    const bookingOrderId = ordRes.rows[0]!.booking_order_id;

    const payRes = await fx.client.query<{ payment_id: string }>(
      `INSERT INTO payment (
         booking_order_id, payment_provider, payment_provider_ref,
         payment_status, payment_amount, payment_currency
       )
       VALUES ($1, 'mock', $2, 'initiated', 1000000, 'VND')
       RETURNING payment_id`,
      [bookingOrderId, providerRef],
    );
    const paymentId = payRes.rows[0]!.payment_id;

    const whRes = await fx.client.query<{ payment_webhook_event_id: string }>(
      `INSERT INTO payment_webhook_event (
         payment_webhook_event_provider, payment_webhook_event_provider_event_id,
         payment_id, payment_webhook_event_payload, payment_webhook_event_status
       )
       VALUES ('mock', $1, $2, $3::jsonb, 'received')
       RETURNING payment_webhook_event_id`,
      [
        providerEventId,
        paymentId,
        JSON.stringify({
          providerEventId,
          providerRef,
          status: 'succeeded',
          amount: 1000000,
          currency: 'VND',
        }),
      ],
    );

    const outcome = await processPaymentWebhookJob({
      webhookEventId: whRes.rows[0]!.payment_webhook_event_id,
      provider: 'mock',
      providerEventId,
    });
    expect(outcome).toBe('seat_lost');

    const refundOutboxRes = await fx.client.query<{ outbox_event_id: string }>(
      `SELECT outbox_event_id FROM outbox_event
       WHERE outbox_event_aggregate_id = $1 AND outbox_event_type = 'payment.refund_requested'`,
      [bookingOrderId],
    );

    const refundOutcome = await processRefundJob({
      outboxEventId: refundOutboxRes.rows[0]!.outbox_event_id,
      orderId: orderPublicId,
      bookingOrderId,
      paymentId,
      providerRef,
      amount: 1000000,
      currency: 'VND',
      reason: 'seat_lost_after_payment',
    });
    expect(refundOutcome).toBe('refunded');

    const reconcileRes = await runReconciliationJob(
      {
        scope: 'redis_gate',
        eventId: fx.eventPublicId,
        requestedBy: 'worker-test',
        requestId: randomUUID(),
      },
      { redis },
    );
    expect(reconcileRes.syncedTiers).toBe(1);
    const gateVal = await redis.get(REDIS_KEYS.tierGate(fx.eventPublicId, fx.tierId));
    expect(gateVal).toBe('20');
  });

  it('releases un-swept payment_pending holds when payment_deadline_at <= NOW() before hold-sweeper runs', async () => {
    const orderPublicId = randomUUID();
    const seatId = fx.seatIds[2]!;
    const providerRef = `PAY_UNSWT_${randomUUID().slice(0, 10)}`;
    const providerEventId = `evt_unswt_${randomUUID()}`;

    await fx.client.query(`UPDATE event_seat SET event_seat_status = 'held' WHERE event_seat_id = $1`, [
      seatId,
    ]);
    await fx.client.query(
      `UPDATE ticket_tier SET ticket_tier_held_qty = 2 WHERE ticket_tier_id = $1`,
      [fx.tierId],
    );
    await fx.client.query(
      `INSERT INTO user_event_quota (user_id, event_id, user_event_quota_used_qty, user_event_quota_limit_qty)
       VALUES ($1, $2, 3, 6)`,
      [fx.userId, fx.eventId],
    );

    const ordRes = await fx.client.query<{ booking_order_id: string }>(
      `INSERT INTO booking_order (
         booking_order_public_id, user_id, event_id, booking_order_status,
         booking_order_total_amount, booking_order_currency,
         booking_order_expires_at, booking_order_payment_deadline_at
       )
       VALUES (
         $1, $2, $3, 'payment_pending', 2000000, 'VND',
         NOW() - INTERVAL '2 minutes', NOW() - INTERVAL '5 seconds'
       )
       RETURNING booking_order_id`,
      [orderPublicId, fx.userId, fx.eventId],
    );
    const bookingOrderId = ordRes.rows[0]!.booking_order_id;

    await fx.client.query(
      `INSERT INTO seat_hold (
         booking_order_id, event_seat_id, user_id,
         seat_hold_status, seat_hold_price_amount, seat_hold_expires_at
       )
       VALUES ($1, $2, $3, 'payment_pending', 1000000, NOW() - INTERVAL '5 seconds')`,
      [bookingOrderId, seatId, fx.userId],
    );
    await fx.client.query(
      `INSERT INTO tier_hold (
         booking_order_id, ticket_tier_id, tier_hold_qty,
         tier_hold_status, tier_hold_unit_price_amount, tier_hold_expires_at
       )
       VALUES ($1, $2, 2, 'payment_pending', 500000, NOW() - INTERVAL '5 seconds')`,
      [bookingOrderId, fx.tierId],
    );

    const payRes = await fx.client.query<{ payment_id: string }>(
      `INSERT INTO payment (
         booking_order_id, payment_provider, payment_provider_ref,
         payment_status, payment_amount, payment_currency
       )
       VALUES ($1, 'mock', $2, 'initiated', 2000000, 'VND')
       RETURNING payment_id`,
      [bookingOrderId, providerRef],
    );
    const paymentId = payRes.rows[0]!.payment_id;

    const whRes = await fx.client.query<{ payment_webhook_event_id: string }>(
      `INSERT INTO payment_webhook_event (
         payment_webhook_event_provider, payment_webhook_event_provider_event_id,
         payment_id, payment_webhook_event_payload, payment_webhook_event_status
       )
       VALUES ('mock', $1, $2, $3::jsonb, 'received')
       RETURNING payment_webhook_event_id`,
      [
        providerEventId,
        paymentId,
        JSON.stringify({
          providerEventId,
          providerRef,
          status: 'succeeded',
          amount: 2000000,
          currency: 'VND',
        }),
      ],
    );

    const outcome = await processPaymentWebhookJob({
      webhookEventId: whRes.rows[0]!.payment_webhook_event_id,
      provider: 'mock',
      providerEventId,
    });
    expect(outcome).toBe('seat_lost');

    const seatCheck = await fx.client.query<{ event_seat_status: string }>(
      `SELECT event_seat_status FROM event_seat WHERE event_seat_id = $1`,
      [seatId],
    );
    expect(seatCheck.rows[0]?.event_seat_status).toBe('available');

    const tierCheck = await fx.client.query<{ ticket_tier_held_qty: number }>(
      `SELECT ticket_tier_held_qty FROM ticket_tier WHERE ticket_tier_id = $1`,
      [fx.tierId],
    );
    expect(tierCheck.rows[0]?.ticket_tier_held_qty).toBe(0);

    const quotaCheck = await fx.client.query<{ user_event_quota_used_qty: number }>(
      `SELECT user_event_quota_used_qty FROM user_event_quota WHERE user_id = $1 AND event_id = $2`,
      [fx.userId, fx.eventId],
    );
    expect(quotaCheck.rows[0]?.user_event_quota_used_qty).toBe(0);

    const refundOutboxRes = await fx.client.query<{ outbox_event_id: string }>(
      `SELECT outbox_event_id FROM outbox_event
       WHERE outbox_event_aggregate_id = $1 AND outbox_event_type = 'payment.refund_requested'`,
      [bookingOrderId],
    );
    const refundOutcome = await processRefundJob({
      outboxEventId: refundOutboxRes.rows[0]!.outbox_event_id,
      orderId: orderPublicId,
      bookingOrderId,
      paymentId,
      providerRef,
      amount: 2000000,
      currency: 'VND',
      reason: 'seat_lost_after_payment',
    });
    expect(refundOutcome).toBe('refunded');
  });
});
