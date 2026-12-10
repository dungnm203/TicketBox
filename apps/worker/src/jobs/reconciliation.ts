import {
  REDIS_KEYS,
  sanitizeBullMqJobId,
  type PaymentProcessJobPayload,
  type ReconciliationJobPayload,
} from '@ticketbox/contracts';
import { getPrimaryPool } from '@ticketbox/database';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { workerLogger, type WorkerLogger } from '../lib/logger.js';

export interface ReconciliationResult {
  scope: 'redis_gate' | 'payments';
  syncedTiers?: number;
  reEnqueuedWebhooks?: number;
}

export interface ReconciliationDeps {
  pool?: Pick<ReturnType<typeof getPrimaryPool>, 'query'>;
  redis?: Pick<Redis, 'set'> & { status?: string; connect?: () => Promise<void> };
  paymentQueue?: Pick<Queue<PaymentProcessJobPayload>, 'add'>;
  logger?: Pick<WorkerLogger, 'info' | 'warn' | 'error' | 'debug'>;
}

interface TierRemainingRow {
  ticket_tier_id: string;
  event_public_id: string;
  remaining: number;
}

interface StuckWebhookRow {
  payment_webhook_event_id: string;
  payment_webhook_event_provider: 'mock' | 'vnpay' | 'momo';
  payment_webhook_event_provider_event_id: string;
}

export async function runReconciliationJob(
  payload: ReconciliationJobPayload,
  deps: ReconciliationDeps = {},
): Promise<ReconciliationResult> {
  const pool = deps.pool ?? getPrimaryPool();
  const logger = deps.logger ?? workerLogger;

  if (payload.scope === 'redis_gate') {
    if (!deps.redis) {
      throw new Error('Redis client is required for redis_gate reconciliation');
    }

    const res = await pool.query<TierRemainingRow>(
      `SELECT t.ticket_tier_id, e.event_public_id,
              GREATEST(0, t.ticket_tier_capacity - t.ticket_tier_sold_qty - t.ticket_tier_held_qty)::int AS remaining
       FROM ticket_tier t
       JOIN event e ON e.event_id = t.event_id
       WHERE e.event_status = 'on_sale'
         AND ($1::uuid IS NULL OR e.event_public_id = $1::uuid)
       ORDER BY t.ticket_tier_id ASC`,
      [payload.eventId ?? null],
    );

    if (res.rows.length > 0 && deps.redis.status === 'wait' && typeof deps.redis.connect === 'function') {
      await deps.redis.connect();
    }

    for (const row of res.rows) {
      await deps.redis.set(
        REDIS_KEYS.tierGate(row.event_public_id, row.ticket_tier_id),
        String(Math.max(0, Number(row.remaining))),
      );
    }

    logger.info(
      {
        scope: payload.scope,
        eventId: payload.eventId,
        requestId: payload.requestId,
        syncedTiers: res.rows.length,
      },
      'Reconciled Redis tier gate inventory from PostgreSQL Primary',
    );

    return { scope: 'redis_gate', syncedTiers: res.rows.length };
  }

  // scope === 'payments'
  if (!deps.paymentQueue) {
    throw new Error('paymentQueue is required for payments reconciliation');
  }

  const stuckRes = await pool.query<StuckWebhookRow>(
    `SELECT payment_webhook_event_id,
            payment_webhook_event_provider,
            payment_webhook_event_provider_event_id
     FROM payment_webhook_event
     WHERE payment_webhook_event_status = 'received'
       AND created_at <= NOW() - INTERVAL '30 seconds'
     ORDER BY payment_webhook_event_id ASC
     LIMIT 100`,
  );

  for (const row of stuckRes.rows) {
    await deps.paymentQueue.add(
      'payment.process',
      {
        webhookEventId: row.payment_webhook_event_id,
        provider: row.payment_webhook_event_provider,
        providerEventId: row.payment_webhook_event_provider_event_id,
      },
      {
        jobId: sanitizeBullMqJobId(
          `${row.payment_webhook_event_provider}-${row.payment_webhook_event_provider_event_id}`,
        ),
        attempts: 5,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    );
  }

  logger.info(
    {
      scope: payload.scope,
      requestId: payload.requestId,
      reEnqueuedWebhooks: stuckRes.rows.length,
    },
    'Reconciled stuck payment webhook events',
  );

  return { scope: 'payments', reEnqueuedWebhooks: stuckRes.rows.length };
}
