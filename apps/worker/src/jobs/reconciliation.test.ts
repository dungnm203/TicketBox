import { describe, expect, it, vi } from 'vitest';
import { runReconciliationJob } from './reconciliation.js';

describe('reconciliation', () => {
  it('syncs on_sale tier remaining counts to Redis gate keys', async () => {
    const pool = {
      query: vi.fn(async () => ({
        rows: [
          { ticket_tier_id: '10', event_public_id: 'evt-1', remaining: 42 },
          { ticket_tier_id: '11', event_public_id: 'evt-1', remaining: 0 },
        ],
      })),
    };
    const redis = {
      status: 'ready',
      set: vi.fn(async () => 'OK'),
    };

    const result = await runReconciliationJob(
      { scope: 'redis_gate', requestedBy: 'admin:1', requestId: 'req-1' },
      { pool: pool as never, redis: redis as never },
    );

    expect(result).toEqual({ scope: 'redis_gate', syncedTiers: 2 });
    expect(redis.set).toHaveBeenCalledWith('gate:evt-1:tier:10', '42');
    expect(redis.set).toHaveBeenCalledWith('gate:evt-1:tier:11', '0');
  });

  it('re-enqueues stuck payment_webhook_event rows older than 30s with sanitized jobId', async () => {
    const pool = {
      query: vi.fn(async () => ({
        rows: [
          {
            payment_webhook_event_id: '701',
            payment_webhook_event_provider: 'vnpay',
            payment_webhook_event_provider_event_id: 'evt:123',
          },
        ],
      })),
    };
    const paymentQueue = {
      add: vi.fn(async () => ({ id: 'vnpay-evt_123' })),
    };

    const result = await runReconciliationJob(
      { scope: 'payments', requestedBy: 'worker:reconcile', requestId: 'req-2' },
      { pool: pool as never, paymentQueue: paymentQueue as never },
    );

    expect(result).toEqual({ scope: 'payments', reEnqueuedWebhooks: 1 });
    expect(paymentQueue.add).toHaveBeenCalledWith(
      'payment.process',
      {
        webhookEventId: '701',
        provider: 'vnpay',
        providerEventId: 'evt:123',
      },
      expect.objectContaining({ jobId: 'vnpay-evt_123' }),
    );
  });
});
