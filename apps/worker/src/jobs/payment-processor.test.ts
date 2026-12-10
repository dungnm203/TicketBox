import {
  CommitStatusUnknownError,
  type CpTransactionOptions,
  type PgPoolClient,
} from '@ticketbox/database';
import { describe, expect, it, vi } from 'vitest';
import { processPaymentWebhookJob } from './payment-processor.js';

interface RecordedQuery {
  sql: string;
  params: unknown[] | undefined;
}

function createRunner(
  responder: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number },
) {
  const queries: RecordedQuery[] = [];
  let capturedOptions: CpTransactionOptions | undefined;

  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      return responder(sql, params);
    }),
  } as unknown as PgPoolClient;

  const runTx = vi.fn(
    async <T>(fn: (c: PgPoolClient) => Promise<T>, options?: CpTransactionOptions) => {
      capturedOptions = options;
      return fn(client);
    },
  );

  return { queries, runTx, getOptions: () => capturedOptions };
}

const basePayload = {
  webhookEventId: '9001',
  provider: 'mock' as const,
  providerEventId: 'evt-1',
};

describe('payment-processor', () => {
  it('confirms valid payment_pending order in remote_apply TX2, issues XOR tickets, and emits outbox events', async () => {
    const { queries, runTx, getOptions } = createRunner((sql) => {
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '9001',
              payment_webhook_event_provider: 'mock',
              payment_webhook_event_provider_event_id: 'evt-1',
              payment_id: '501',
              payment_webhook_event_payload: {
                providerEventId: 'evt-1',
                providerRef: 'PAY_123',
                status: 'succeeded',
                amount: 2800000,
                currency: 'VND',
              },
              payment_webhook_event_status: 'received',
              payment_webhook_event_attempt_count: 0,
              payment_webhook_event_durability_verified: false,
            },
          ],
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '501',
              booking_order_id: '77',
              payment_provider_ref: 'PAY_123',
              payment_status: 'initiated',
              payment_amount: '2800000',
              payment_currency: 'VND',
            },
          ],
        };
      }
      if (sql.includes('FROM booking_order o')) {
        return {
          rows: [
            {
              booking_order_id: '77',
              booking_order_public_id: 'ord-uuid-77',
              user_id: '5',
              event_id: '12',
              event_public_id: 'evt-uuid-12',
              booking_order_status: 'payment_pending',
              booking_order_expires_at: new Date(Date.now() + 60_000),
              booking_order_payment_deadline_at: new Date(Date.now() + 300_000),
              is_order_expired: false,
              is_payment_expired: false,
            },
          ],
        };
      }
      if (sql.includes('FROM seat_hold')) {
        return {
          rows: [{ seat_hold_id: '301', event_seat_id: '88', seat_hold_status: 'payment_pending' }],
        };
      }
      if (sql.includes('FROM tier_hold')) {
        return {
          rows: [
            {
              tier_hold_id: '401',
              ticket_tier_id: '9',
              tier_hold_qty: 2,
              tier_hold_status: 'payment_pending',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const outcome = await processPaymentWebhookJob(basePayload, { runTx: runTx as never });

    expect(outcome).toBe('confirmed');
    expect(getOptions()?.syncCommit).toBe('remote_apply');

    const ticketInsert = queries.find((q) => q.sql.includes('INSERT INTO ticket'));
    expect(ticketInsert).toBeDefined();
    const ticketSeatIds = ticketInsert?.params?.[2] as Array<string | null>;
    const ticketTierIds = ticketInsert?.params?.[3] as Array<string | null>;
    expect(ticketSeatIds).toEqual(['88', null, null]);
    expect(ticketTierIds).toEqual([null, '9', '9']);

    expect(queries.some((q) => q.sql.includes("'order.confirmed'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("'seat.changed'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("'tier.changed'"))).toBe(true);
  });

  it('transitions expired order to payment_received_seat_lost and emits payment.refund_requested without touching seats', async () => {
    const { queries, runTx } = createRunner((sql) => {
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '9001',
              payment_webhook_event_provider: 'mock',
              payment_webhook_event_provider_event_id: 'evt-1',
              payment_id: '501',
              payment_webhook_event_payload: {
                providerEventId: 'evt-1',
                providerRef: 'PAY_123',
                status: 'succeeded',
                amount: 1000000,
                currency: 'VND',
              },
              payment_webhook_event_status: 'received',
              payment_webhook_event_attempt_count: 0,
              payment_webhook_event_durability_verified: false,
            },
          ],
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '501',
              booking_order_id: '78',
              payment_provider_ref: 'PAY_123',
              payment_status: 'initiated',
              payment_amount: '1000000',
              payment_currency: 'VND',
            },
          ],
        };
      }
      if (sql.includes('FROM booking_order o')) {
        return {
          rows: [
            {
              booking_order_id: '78',
              booking_order_public_id: 'ord-uuid-78',
              user_id: '5',
              event_id: '12',
              event_public_id: 'evt-uuid-12',
              booking_order_status: 'expired',
              booking_order_expires_at: new Date(Date.now() - 60_000),
              booking_order_payment_deadline_at: new Date(Date.now() - 10_000),
              is_order_expired: true,
              is_payment_expired: true,
            },
          ],
        };
      }
      if (sql.includes('FROM seat_hold')) {
        return {
          rows: [{ seat_hold_id: '302', event_seat_id: '89', seat_hold_status: 'expired' }],
        };
      }
      if (sql.includes('FROM tier_hold')) {
        return { rows: [] };
      }
      return { rows: [], rowCount: 1 };
    });

    const outcome = await processPaymentWebhookJob(basePayload, { runTx: runTx as never });

    expect(outcome).toBe('seat_lost');
    expect(queries.some((q) => q.sql.includes("booking_order_status = 'payment_received_seat_lost'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("'payment.refund_requested'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes('UPDATE event_seat'))).toBe(false);
    expect(queries.some((q) => q.sql.includes('INSERT INTO ticket'))).toBe(false);
  });

  it('ignores webhook when booking_order is already confirmed/terminal', async () => {
    const { queries, runTx } = createRunner((sql) => {
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '9001',
              payment_webhook_event_provider: 'mock',
              payment_webhook_event_provider_event_id: 'evt-1',
              payment_id: '501',
              payment_webhook_event_payload: {
                providerEventId: 'evt-1',
                providerRef: 'PAY_123',
                status: 'succeeded',
                amount: 1000000,
                currency: 'VND',
              },
              payment_webhook_event_status: 'received',
              payment_webhook_event_attempt_count: 0,
              payment_webhook_event_durability_verified: false,
            },
          ],
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '501',
              booking_order_id: '79',
              payment_provider_ref: 'PAY_123',
              payment_status: 'succeeded',
              payment_amount: '1000000',
              payment_currency: 'VND',
            },
          ],
        };
      }
      if (sql.includes('FROM booking_order o')) {
        return {
          rows: [
            {
              booking_order_id: '79',
              booking_order_public_id: 'ord-uuid-79',
              user_id: '5',
              event_id: '12',
              event_public_id: 'evt-uuid-12',
              booking_order_status: 'confirmed',
              booking_order_expires_at: new Date(),
              booking_order_payment_deadline_at: new Date(),
              is_order_expired: false,
              is_payment_expired: false,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const outcome = await processPaymentWebhookJob(basePayload, { runTx: runTx as never });

    expect(outcome).toBe('ignored');
    expect(queries.some((q) => q.sql.includes("'payment.refund_requested'"))).toBe(false);
    expect(queries.some((q) => q.sql.includes("payment_webhook_event_status = 'ignored'"))).toBe(true);
  });

  it('executes sync barrier when webhook is processed with durability_verified=false and skips on true', async () => {
    let verified = false;
    const { queries, runTx } = createRunner((sql) => {
      if (sql.includes('SELECT payment_webhook_event_id')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '9001',
              payment_webhook_event_provider: 'mock',
              payment_webhook_event_provider_event_id: 'evt-1',
              payment_id: '501',
              payment_webhook_event_payload: {},
              payment_webhook_event_status: 'processed',
              payment_webhook_event_attempt_count: 1,
              payment_webhook_event_durability_verified: verified,
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const first = await processPaymentWebhookJob(basePayload, { runTx: runTx as never });
    expect(first).toBe('sync_barrier_verified');
    expect(
      queries.some((q) => q.sql.includes('payment_webhook_event_durability_verified = TRUE')),
    ).toBe(true);

    verified = true;
    const second = await processPaymentWebhookJob(basePayload, { runTx: runTx as never });
    expect(second).toBe('already_processed');
  });

  it('ignores webhook on amount/currency mismatch', async () => {
    const { queries, runTx } = createRunner((sql) => {
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '9001',
              payment_webhook_event_provider: 'mock',
              payment_webhook_event_provider_event_id: 'evt-1',
              payment_id: '501',
              payment_webhook_event_payload: {
                providerEventId: 'evt-1',
                providerRef: 'PAY_123',
                status: 'succeeded',
                amount: 999,
                currency: 'VND',
              },
              payment_webhook_event_status: 'received',
              payment_webhook_event_attempt_count: 0,
              payment_webhook_event_durability_verified: false,
            },
          ],
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '501',
              booking_order_id: '80',
              payment_provider_ref: 'PAY_123',
              payment_status: 'initiated',
              payment_amount: '1000000',
              payment_currency: 'VND',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const outcome = await processPaymentWebhookJob(basePayload, { runTx: runTx as never });
    expect(outcome).toBe('ignored');
    expect(queries.some((q) => q.sql.includes("payment_webhook_event_status = 'ignored'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT INTO audit_log'))).toBe(true);
  });

  it('reverts payment_pending order back to pending when webhook status is failed and hold has not expired', async () => {
    const { queries, runTx } = createRunner((sql) => {
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '9001',
              payment_webhook_event_provider: 'mock',
              payment_webhook_event_provider_event_id: 'evt-1',
              payment_id: '501',
              payment_webhook_event_payload: {
                providerEventId: 'evt-1',
                providerRef: 'PAY_123',
                status: 'failed',
                amount: 1000000,
                currency: 'VND',
              },
              payment_webhook_event_status: 'received',
              payment_webhook_event_attempt_count: 0,
              payment_webhook_event_durability_verified: false,
            },
          ],
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '501',
              booking_order_id: '81',
              payment_provider_ref: 'PAY_123',
              payment_status: 'initiated',
              payment_amount: '1000000',
              payment_currency: 'VND',
            },
          ],
        };
      }
      if (sql.includes('FROM booking_order o')) {
        return {
          rows: [
            {
              booking_order_id: '81',
              booking_order_public_id: 'ord-uuid-81',
              user_id: '5',
              event_id: '12',
              event_public_id: 'evt-uuid-12',
              booking_order_status: 'payment_pending',
              booking_order_expires_at: new Date(Date.now() + 120_000),
              booking_order_payment_deadline_at: new Date(Date.now() + 300_000),
              is_order_expired: false,
              is_payment_expired: false,
            },
          ],
        };
      }
      if (sql.includes('FROM seat_hold')) {
        return {
          rows: [{ seat_hold_id: '303', event_seat_id: '90', seat_hold_status: 'payment_pending' }],
        };
      }
      return { rows: [] };
    });

    const outcome = await processPaymentWebhookJob(basePayload, { runTx: runTx as never });
    expect(outcome).toBe('payment_failed');
    expect(queries.some((q) => q.sql.includes("payment_status = 'failed'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("booking_order_status = 'pending'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("seat_hold_status = 'active'"))).toBe(true);
  });

  it('releases unreleased payment_pending seat/tier holds, quota, and emits seat/tier outbox when payment_deadline_at expired before sweeper ran', async () => {
    const { queries, runTx } = createRunner((sql) => {
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '9001',
              payment_webhook_event_provider: 'mock',
              payment_webhook_event_provider_event_id: 'evt-1',
              payment_id: '501',
              payment_webhook_event_payload: {
                providerEventId: 'evt-1',
                providerRef: 'PAY_123',
                status: 'succeeded',
                amount: 2000000,
                currency: 'VND',
              },
              payment_webhook_event_status: 'received',
              payment_webhook_event_attempt_count: 0,
              payment_webhook_event_durability_verified: false,
            },
          ],
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '501',
              booking_order_id: '82',
              payment_provider_ref: 'PAY_123',
              payment_status: 'initiated',
              payment_amount: '2000000',
              payment_currency: 'VND',
            },
          ],
        };
      }
      if (sql.includes('FROM booking_order o')) {
        return {
          rows: [
            {
              booking_order_id: '82',
              booking_order_public_id: 'ord-uuid-82',
              user_id: '5',
              event_id: '12',
              event_public_id: 'evt-uuid-12',
              booking_order_status: 'payment_pending',
              booking_order_expires_at: new Date(Date.now() - 120_000),
              booking_order_payment_deadline_at: new Date(Date.now() - 5_000),
              is_order_expired: true,
              is_payment_expired: true,
            },
          ],
        };
      }
      if (sql.includes('FROM seat_hold')) {
        return {
          rows: [{ seat_hold_id: '304', event_seat_id: '92', seat_hold_status: 'payment_pending' }],
        };
      }
      if (sql.includes('FROM tier_hold')) {
        return {
          rows: [
            {
              tier_hold_id: '404',
              ticket_tier_id: '9',
              tier_hold_qty: 2,
              tier_hold_status: 'payment_pending',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const outcome = await processPaymentWebhookJob(basePayload, { runTx: runTx as never });
    expect(outcome).toBe('seat_lost');
    expect(queries.some((q) => q.sql.includes("booking_order_status = 'payment_received_seat_lost'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("seat_hold_status = 'expired'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("event_seat_status = 'available'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("tier_hold_status = 'expired'"))).toBe(true);

    const tierUpdate = queries.find((q) => q.sql.includes('UPDATE ticket_tier'));
    expect(tierUpdate?.params).toEqual(['9', 2]);

    const quotaUpdate = queries.find((q) => q.sql.includes('UPDATE user_event_quota'));
    expect(quotaUpdate?.params).toEqual(['5', '12', 3]);

    expect(queries.some((q) => q.sql.includes("'seat.changed'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("'tier.changed'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("'payment.refund_requested'"))).toBe(true);
  });

  it('never swallows CommitStatusUnknownError so BullMQ retries into the sync barrier', async () => {
    const runTx = vi.fn(async () => {
      throw new CommitStatusUnknownError(
        'sync_wait_canceled',
        'canceling wait for synchronous replication',
      );
    });

    await expect(
      processPaymentWebhookJob(basePayload, { runTx: runTx as never }),
    ).rejects.toBeInstanceOf(CommitStatusUnknownError);
  });
});
