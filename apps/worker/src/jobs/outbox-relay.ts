import {
  PUBSUB_CHANNELS,
  REDIS_KEYS,
  sanitizeBullMqJobId,
  type RefundProcessJobPayload,
  type SeatChangeDeltaItem,
  type SeatMapPubSubMessage,
  type TicketIssueJobPayload,
  type TierChangeDeltaItem,
} from '@ticketbox/contracts';
import {
  runCpTransaction,
  type CpTransactionOptions,
  type PgPoolClient,
} from '@ticketbox/database';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { workerLogger, type WorkerLogger } from '../lib/logger.js';

export interface OutboxRelayResult {
  dispatched: number;
  failed: number;
}

export interface OutboxRelayDeps {
  redis: Pick<Redis, 'incr' | 'del' | 'publish'> & {
    status?: string;
    connect?: () => Promise<void>;
  };
  ticketQueue: Pick<Queue<TicketIssueJobPayload>, 'add'>;
  refundQueue: Pick<Queue<RefundProcessJobPayload>, 'add'>;
  pool?: CpTransactionOptions['pool'];
  runTx?: typeof runCpTransaction;
  logger?: Pick<WorkerLogger, 'info' | 'warn' | 'error' | 'debug'>;
}

interface OutboxRow {
  outbox_event_id: string;
  outbox_event_aggregate_type: string;
  outbox_event_aggregate_id: string;
  outbox_event_type: string;
  outbox_event_payload: unknown;
  outbox_event_attempt_count: number;
}

interface SeatOrTierPayload {
  eventId: string;
  orderId?: string;
  changes: SeatChangeDeltaItem[] | TierChangeDeltaItem[];
}

interface OrderConfirmedPayload {
  orderId: string;
  bookingOrderId: string;
  eventId: string;
  userId: string;
}

interface RefundRequestedPayload {
  orderId: string;
  bookingOrderId: string;
  paymentId?: string;
  providerRef?: string;
  amount: number;
  currency: string;
  reason: string;
}

function parseJsonPayload<T>(raw: unknown): T {
  if (typeof raw === 'string') {
    return JSON.parse(raw) as T;
  }
  return raw as T;
}

async function dispatchOutboxRow(row: OutboxRow, deps: OutboxRelayDeps): Promise<void> {
  const eventType = row.outbox_event_type;

  if (eventType === 'seat.changed' || eventType === 'tier.changed') {
    const payload = parseJsonPayload<SeatOrTierPayload>(row.outbox_event_payload);
    if (!payload.eventId) {
      throw new Error(`Outbox ${row.outbox_event_id} (${eventType}) missing eventId`);
    }

    if (deps.redis.status === 'wait' && typeof deps.redis.connect === 'function') {
      await deps.redis.connect();
    }

    const version = await deps.redis.incr(REDIS_KEYS.seatMapVersion(payload.eventId));
    await deps.redis.del(REDIS_KEYS.seatMapLatest(payload.eventId));

    const message: SeatMapPubSubMessage = {
      event: eventType,
      version,
      data: {
        version,
        eventId: payload.eventId,
        ...(payload.orderId ? { orderId: payload.orderId } : {}),
        changes: payload.changes,
      },
    };

    await deps.redis.publish(
      PUBSUB_CHANNELS.seatChanges(payload.eventId),
      JSON.stringify(message),
    );
    return;
  }

  if (eventType === 'order.confirmed') {
    const payload = parseJsonPayload<OrderConfirmedPayload>(row.outbox_event_payload);
    const jobPayload: TicketIssueJobPayload = {
      outboxEventId: String(row.outbox_event_id),
      orderId: payload.orderId,
      bookingOrderId: String(payload.bookingOrderId),
      eventId: payload.eventId,
      userId: String(payload.userId),
    };
    await deps.ticketQueue.add('ticket.issue', jobPayload, {
      jobId: sanitizeBullMqJobId(`outbox-${row.outbox_event_id}`),
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    });
    return;
  }

  if (eventType === 'payment.refund_requested') {
    const payload = parseJsonPayload<RefundRequestedPayload>(row.outbox_event_payload);
    const jobPayload: RefundProcessJobPayload = {
      outboxEventId: String(row.outbox_event_id),
      orderId: payload.orderId,
      bookingOrderId: String(payload.bookingOrderId),
      ...(payload.paymentId !== undefined ? { paymentId: String(payload.paymentId) } : {}),
      ...(payload.providerRef !== undefined ? { providerRef: payload.providerRef } : {}),
      amount: Number(payload.amount),
      currency: payload.currency,
      reason: payload.reason,
    };
    await deps.refundQueue.add('refund.process', jobPayload, {
      jobId: sanitizeBullMqJobId(`outbox-${row.outbox_event_id}`),
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    });
    return;
  }

  throw new Error(`Unsupported outbox event type: ${eventType}`);
}

export async function runOutboxRelayOnce(deps: OutboxRelayDeps): Promise<OutboxRelayResult> {
  const executeTx = deps.runTx ?? runCpTransaction;
  const logger = deps.logger ?? workerLogger;

  // Phase 1: Short TX — claim up to 50 pending rows & bump available_at lease by 30s
  const claimedRows = await executeTx<OutboxRow[]>(
    async (client: PgPoolClient) => {
      const selectRes = await client.query<OutboxRow>(
        `SELECT outbox_event_id, outbox_event_aggregate_type, outbox_event_aggregate_id,
                outbox_event_type, outbox_event_payload, outbox_event_attempt_count
         FROM outbox_event
         WHERE outbox_event_status = 'pending'
           AND outbox_event_available_at <= NOW()
         ORDER BY outbox_event_id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 50`,
      );

      if (selectRes.rows.length === 0) {
        return [];
      }

      const claimedIds = selectRes.rows.map((r) => r.outbox_event_id);
      await client.query(
        `UPDATE outbox_event
         SET outbox_event_available_at = NOW() + INTERVAL '30 seconds',
             updated_at = NOW()
         WHERE outbox_event_id = ANY($1::bigint[])`,
        [claimedIds],
      );

      return selectRes.rows;
    },
    { syncCommit: 'on', pool: deps.pool },
  );

  if (claimedRows.length === 0) {
    return { dispatched: 0, failed: 0 };
  }

  // Phase 2: Outside TX — dispatch to Redis Pub/Sub or BullMQ
  const succeededIds: string[] = [];
  const failedIds: string[] = [];

  for (const row of claimedRows) {
    try {
      await dispatchOutboxRow(row, deps);
      succeededIds.push(row.outbox_event_id);
    } catch (error) {
      failedIds.push(row.outbox_event_id);
      logger.warn(
        {
          outboxEventId: row.outbox_event_id,
          eventType: row.outbox_event_type,
          attemptCount: row.outbox_event_attempt_count,
          err: error instanceof Error ? error.message : String(error),
        },
        'Failed to dispatch outbox event',
      );
    }
  }

  // Phase 3: Short completion TX — mark dispatched or schedule exponential backoff
  await executeTx(
    async (client: PgPoolClient) => {
      if (succeededIds.length > 0) {
        await client.query(
          `UPDATE outbox_event
           SET outbox_event_status = 'dispatched',
               outbox_event_dispatched_at = NOW(),
               updated_at = NOW()
           WHERE outbox_event_id = ANY($1::bigint[])`,
          [succeededIds],
        );
      }

      if (failedIds.length > 0) {
        await client.query(
          `UPDATE outbox_event
           SET outbox_event_attempt_count = outbox_event_attempt_count + 1,
               outbox_event_status = CASE
                 WHEN outbox_event_attempt_count + 1 >= 10 THEN 'failed'
                 ELSE 'pending'
               END,
               outbox_event_available_at = NOW() + make_interval(
                 secs => LEAST(300, POWER(2, LEAST(outbox_event_attempt_count, 8))::int)
               ),
               updated_at = NOW()
           WHERE outbox_event_id = ANY($1::bigint[])`,
          [failedIds],
        );
      }
    },
    { syncCommit: 'on', pool: deps.pool },
  );

  return { dispatched: succeededIds.length, failed: failedIds.length };
}
