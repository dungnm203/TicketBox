import { ERROR_CODES, type PaymentWebhookPayload } from '@ticketbox/contracts';
import { CommitStatusUnknownError, type PgPoolClient } from '@ticketbox/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import type { QueueService } from '../../../common/queue/queue.service.js';
import { signWebhookPayload } from './hmac.verifier.js';
import { PaymentService, type PaymentDbPort } from './payment.service.js';

function makePayload(overrides: Partial<PaymentWebhookPayload> = {}): PaymentWebhookPayload {
  return {
    providerEventId: 'evt-100',
    providerRef: 'PAY_ABC123',
    status: 'succeeded',
    amount: 500000,
    currency: 'VND',
    occurredAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createQueueMock(overrides: Partial<QueueService> = {}): QueueService {
  return {
    enqueuePaymentProcess: vi.fn(async () => 'job-1'),
    enqueueReconciliation: vi.fn(async () => 'recon-1'),
    ...overrides,
  } as unknown as QueueService;
}

describe('PaymentService (unit)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('rejects missing or invalid HMAC signature with 401 UNAUTHENTICATED', async () => {
    const db: PaymentDbPort = {
      query: vi.fn(),
      runTx: vi.fn(),
    };
    const service = new PaymentService(createQueueMock(), new MetricsService(), db);
    const payload = makePayload();
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');

    await expect(
      service.ingestWebhook('mock', payload, raw, 'deadbeef', 'req-1'),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 401 &&
        err.code === ERROR_CODES.UNAUTHENTICATED,
    );
    expect(db.query).not.toHaveBeenCalled();
  });

  it('deduplicates repeated providerEventId and skips enqueueing', async () => {
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ payment_id: '11' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const queue = createQueueMock();
    const service = new PaymentService(
      queue,
      new MetricsService(),
      { query: queryMock, runTx: vi.fn() },
    );

    const payload = makePayload();
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = signWebhookPayload(raw);

    const res = await service.ingestWebhook('mock', payload, raw, sig, 'req-dup');
    expect(res).toEqual({ received: true, duplicate: true });
    expect(queue.enqueuePaymentProcess).not.toHaveBeenCalled();
  });

  it('fails closed with 503 PRIMARY_UNAVAILABLE when Primary DB is unreachable', async () => {
    const err = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const service = new PaymentService(createQueueMock(), new MetricsService(), {
      query: vi.fn().mockRejectedValueOnce(err),
      runTx: vi.fn(),
    });

    const payload = makePayload();
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = signWebhookPayload(raw);

    await expect(
      service.ingestWebhook('mock', payload, raw, sig, 'req-db-down'),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof DomainError &&
        e.status === 503 &&
        e.code === ERROR_CODES.PRIMARY_UNAVAILABLE &&
        e.headers?.['Retry-After'] === '2',
    );
  });

  it('enqueues payment job on happy path and returns mode=queued', async () => {
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ payment_id: '11' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ payment_webhook_event_id: '99' }], rowCount: 1 });
    const queue = createQueueMock();
    const service = new PaymentService(
      queue,
      new MetricsService(),
      { query: queryMock, runTx: vi.fn() },
    );

    const payload = makePayload();
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = signWebhookPayload(raw);

    const res = await service.ingestWebhook('mock', payload, raw, sig, 'req-ok');
    expect(res).toEqual({
      received: true,
      duplicate: false,
      webhookEventId: '99',
      mode: 'queued',
    });
    expect(queue.enqueuePaymentProcess).toHaveBeenCalledWith({
      webhookEventId: '99',
      provider: 'mock',
      providerEventId: 'evt-100',
    });
  });

  it('falls back to inline TX2 (remote_apply) when Redis/BullMQ enqueue fails and confirms order + issues tickets', async () => {
    const executedSql: Array<{ sql: string; params?: unknown[] }> = [];
    const clientQuery = vi.fn(async (sql: string, params?: unknown[]) => {
      executedSql.push({ sql, params });
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '99',
              payment_id: '11',
              payment_webhook_event_status: 'received',
              payment_webhook_event_durability_verified: false,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '11',
              booking_order_id: '22',
              payment_provider_ref: 'PAY_ABC123',
              payment_status: 'initiated',
              payment_amount: '500000',
              payment_currency: 'VND',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM booking_order')) {
        return {
          rows: [
            {
              booking_order_id: '22',
              booking_order_public_id: '11111111-1111-4111-8111-111111111111',
              user_id: '7',
              event_id: '3',
              event_public_id: '22222222-2222-4222-8222-222222222222',
              booking_order_status: 'payment_pending',
              is_hold_expired: false,
              is_payment_deadline_expired: false,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM seat_hold')) {
        return {
          rows: [{ seat_hold_id: '301', event_seat_id: '401', seat_hold_status: 'payment_pending' }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM tier_hold')) {
        return {
          rows: [
            {
              tier_hold_id: '501',
              ticket_tier_id: '601',
              tier_hold_qty: 2,
              tier_hold_status: 'payment_pending',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const runTx = vi.fn(async (fn: (c: PgPoolClient) => Promise<unknown>, opts) => {
      expect(opts?.syncCommit).toBe('remote_apply');
      return fn({ query: clientQuery } as unknown as PgPoolClient);
    });

    const metrics = new MetricsService();
    const queue = createQueueMock({
      enqueuePaymentProcess: vi.fn().mockRejectedValue(new Error('Redis connection failed')),
    });
    const service = new PaymentService(queue, metrics, {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ payment_id: '11' }], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [{ payment_webhook_event_id: '99' }], rowCount: 1 }),
      runTx: runTx as PaymentDbPort['runTx'],
    });

    const payload = makePayload();
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = signWebhookPayload(raw);

    const res = await service.ingestWebhook('mock', payload, raw, sig, 'req-fallback');
    expect(res).toEqual({
      received: true,
      duplicate: false,
      webhookEventId: '99',
      mode: 'inline',
    });

    const metricsText = await metrics.getMetricsText();
    expect(metricsText).toContain('redis_fallback_total{path="cp",reason="webhook_sync_fallback"} 1');

    expect(executedSql.some((q) => q.sql.includes("event_seat_status = 'sold'"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("booking_order_status = 'confirmed'"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("'order.confirmed'"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("'seat.changed'"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("'tier.changed'"))).toBe(true);

    // Verify 2 tier tickets inserted with NULL event_seat_id
    const tierTicketInsert = executedSql.find(
      (q) => q.sql.includes('INSERT INTO ticket') && q.sql.includes('NULL, tier_id'),
    );
    expect(tierTicketInsert).toBeDefined();
    expect((tierTicketInsert?.params?.[1] as string[]).length).toBe(2);
  });

  it('guards already-confirmed/terminal orders in inline TX2 by marking webhook ignored without refunding', async () => {
    const executedSql: string[] = [];
    const clientQuery = vi.fn(async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '99',
              payment_id: '11',
              payment_webhook_event_status: 'received',
              payment_webhook_event_durability_verified: false,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '11',
              booking_order_id: '22',
              payment_provider_ref: 'PAY_ABC123',
              payment_status: 'succeeded',
              payment_amount: '500000',
              payment_currency: 'VND',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM booking_order')) {
        return {
          rows: [
            {
              booking_order_id: '22',
              booking_order_public_id: '11111111-1111-4111-8111-111111111111',
              user_id: '7',
              event_id: '3',
              event_public_id: '22222222-2222-4222-8222-222222222222',
              booking_order_status: 'confirmed',
              is_hold_expired: false,
              is_payment_deadline_expired: false,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const service = new PaymentService(
      createQueueMock({ enqueuePaymentProcess: vi.fn().mockRejectedValue(new Error('down')) }),
      new MetricsService(),
      {
        query: vi
          .fn()
          .mockResolvedValueOnce({ rows: [{ payment_id: '11' }], rowCount: 1 })
          .mockResolvedValueOnce({ rows: [{ payment_webhook_event_id: '99' }], rowCount: 1 }),
        runTx: (async (fn: (c: PgPoolClient) => Promise<unknown>) =>
          fn({ query: clientQuery } as unknown as PgPoolClient)) as PaymentDbPort['runTx'],
      },
    );

    const payload = makePayload();
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = signWebhookPayload(raw);
    await service.ingestWebhook('mock', payload, raw, sig, 'req-term');

    expect(executedSql.some((s) => s.includes("payment_webhook_event_status = 'ignored'"))).toBe(true);
    expect(executedSql.some((s) => s.includes('payment_received_seat_lost'))).toBe(false);
    expect(executedSql.some((s) => s.includes('payment.refund_requested'))).toBe(false);
  });

  it('transitions expired hold to payment_received_seat_lost and emits payment.refund_requested in inline TX2', async () => {
    const executedSql: string[] = [];
    const clientQuery = vi.fn(async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '99',
              payment_id: '11',
              payment_webhook_event_status: 'received',
              payment_webhook_event_durability_verified: false,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '11',
              booking_order_id: '22',
              payment_provider_ref: 'PAY_ABC123',
              payment_status: 'initiated',
              payment_amount: '500000',
              payment_currency: 'VND',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM booking_order')) {
        return {
          rows: [
            {
              booking_order_id: '22',
              booking_order_public_id: '11111111-1111-4111-8111-111111111111',
              user_id: '7',
              event_id: '3',
              event_public_id: '22222222-2222-4222-8222-222222222222',
              booking_order_status: 'expired',
              is_hold_expired: true,
              is_payment_deadline_expired: true,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const service = new PaymentService(
      createQueueMock({ enqueuePaymentProcess: vi.fn().mockRejectedValue(new Error('down')) }),
      new MetricsService(),
      {
        query: vi
          .fn()
          .mockResolvedValueOnce({ rows: [{ payment_id: '11' }], rowCount: 1 })
          .mockResolvedValueOnce({ rows: [{ payment_webhook_event_id: '99' }], rowCount: 1 }),
        runTx: (async (fn: (c: PgPoolClient) => Promise<unknown>) =>
          fn({ query: clientQuery } as unknown as PgPoolClient)) as PaymentDbPort['runTx'],
      },
    );

    const payload = makePayload();
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = signWebhookPayload(raw);
    await service.ingestWebhook('mock', payload, raw, sig, 'req-lost');

    expect(executedSql.some((s) => s.includes("booking_order_status = 'payment_received_seat_lost'"))).toBe(true);
    expect(executedSql.some((s) => s.includes("'payment.refund_requested'"))).toBe(true);
  });

  it('releases remaining payment_pending holds, seats, tiers, and quota when payment_deadline expired before sweeper ran', async () => {
    const executedSql: Array<{ sql: string; params?: unknown[] }> = [];
    const clientQuery = vi.fn(async (sql: string, params?: unknown[]) => {
      executedSql.push({ sql, params });
      if (sql.includes('FROM payment_webhook_event')) {
        return {
          rows: [
            {
              payment_webhook_event_id: '99',
              payment_id: '11',
              payment_webhook_event_status: 'received',
              payment_webhook_event_durability_verified: false,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '11',
              booking_order_id: '22',
              payment_provider_ref: 'PAY_ABC123',
              payment_status: 'initiated',
              payment_amount: '500000',
              payment_currency: 'VND',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM booking_order')) {
        return {
          rows: [
            {
              booking_order_id: '22',
              booking_order_public_id: '11111111-1111-4111-8111-111111111111',
              user_id: '7',
              event_id: '3',
              event_public_id: '22222222-2222-4222-8222-222222222222',
              booking_order_status: 'payment_pending',
              is_hold_expired: true,
              is_payment_deadline_expired: true,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM seat_hold')) {
        return {
          rows: [{ seat_hold_id: '301', event_seat_id: '401', seat_hold_status: 'payment_pending' }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM tier_hold')) {
        return {
          rows: [
            {
              tier_hold_id: '501',
              ticket_tier_id: '601',
              tier_hold_qty: 2,
              tier_hold_status: 'payment_pending',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const service = new PaymentService(
      createQueueMock({ enqueuePaymentProcess: vi.fn().mockRejectedValue(new Error('down')) }),
      new MetricsService(),
      {
        query: vi
          .fn()
          .mockResolvedValueOnce({ rows: [{ payment_id: '11' }], rowCount: 1 })
          .mockResolvedValueOnce({ rows: [{ payment_webhook_event_id: '99' }], rowCount: 1 }),
        runTx: (async (fn: (c: PgPoolClient) => Promise<unknown>) =>
          fn({ query: clientQuery } as unknown as PgPoolClient)) as PaymentDbPort['runTx'],
      },
    );

    const payload = makePayload();
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = signWebhookPayload(raw);
    await service.ingestWebhook('mock', payload, raw, sig, 'req-deadline-expired');

    expect(executedSql.some((q) => q.sql.includes("seat_hold_status = 'expired'"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("event_seat_status = 'available'"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("tier_hold_status = 'expired'"))).toBe(true);
    expect(
      executedSql.some((q) =>
        q.sql.includes('ticket_tier_held_qty = GREATEST(0, ticket_tier_held_qty - $2)'),
      ),
    ).toBe(true);
    expect(
      executedSql.some(
        (q) =>
          q.sql.includes('user_event_quota_used_qty = GREATEST(0, user_event_quota_used_qty - $3)') &&
          q.params?.[2] === 3,
      ),
    ).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("'seat.changed'"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("'tier.changed'"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("booking_order_status = 'payment_received_seat_lost'"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("'payment.refund_requested'"))).toBe(true);
  });

  it('records db_commit_status_unknown_total and rethrows CommitStatusUnknownError in inline TX2', async () => {
    const metrics = new MetricsService();
    const service = new PaymentService(
      createQueueMock({ enqueuePaymentProcess: vi.fn().mockRejectedValue(new Error('down')) }),
      metrics,
      {
        query: vi
          .fn()
          .mockResolvedValueOnce({ rows: [{ payment_id: '11' }], rowCount: 1 })
          .mockResolvedValueOnce({ rows: [{ payment_webhook_event_id: '99' }], rowCount: 1 }),
        runTx: vi.fn().mockRejectedValue(
          new CommitStatusUnknownError('sync_wait_canceled', 'standby lag'),
        ) as PaymentDbPort['runTx'],
      },
    );

    const payload = makePayload();
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = signWebhookPayload(raw);

    await expect(service.ingestWebhook('mock', payload, raw, sig, 'req-csu')).rejects.toBeInstanceOf(
      CommitStatusUnknownError,
    );
    const metricsText = await metrics.getMetricsText();
    expect(metricsText).toContain(
      'db_commit_status_unknown_total{scope="payment.webhook.inline",reason="sync_wait_canceled"} 1',
    );
  });

  it('blocks completeMockPayment in production with 403 and signs + ingests in non-production', async () => {
    const queue = createQueueMock();
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [
          {
            payment_id: '11',
            booking_order_id: '22',
            payment_provider_ref: 'PAY_MOCK_1',
            payment_status: 'initiated',
            payment_amount: '250000',
            payment_currency: 'VND',
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [{ payment_id: '11' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ payment_webhook_event_id: '101' }], rowCount: 1 });

    const service = new PaymentService(queue, new MetricsService(), {
      query: queryMock,
      runTx: vi.fn(),
    });

    process.env.NODE_ENV = 'production';
    await expect(
      service.completeMockPayment('PAY_MOCK_1', { status: 'succeeded' }, 'req-prod'),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.status === 403 && err.code === ERROR_CODES.FORBIDDEN,
    );

    process.env.NODE_ENV = 'development';
    const res = await service.completeMockPayment(
      'PAY_MOCK_1',
      { status: 'succeeded', providerEventId: 'mock-evt-1' },
      'req-dev',
    );
    expect(res).toEqual({
      received: true,
      duplicate: false,
      webhookEventId: '101',
      mode: 'queued',
    });
  });
});
