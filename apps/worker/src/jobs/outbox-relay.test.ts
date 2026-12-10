import type { CpTransactionOptions, PgPoolClient } from '@ticketbox/database';
import { describe, expect, it, vi } from 'vitest';
import { runOutboxRelayOnce } from './outbox-relay.js';

interface TxRecorder {
  phase: number;
  queries: Array<{ sql: string; params: unknown[] | undefined }>;
}

describe('outbox-relay', () => {
  it('uses 3-phase short transactions and never holds PG TX open during Redis or BullMQ dispatch', async () => {
    const timeline: string[] = [];
    const txRecorders: TxRecorder[] = [];
    let currentTxOpen = false;

    const rows = [
      {
        outbox_event_id: '10',
        outbox_event_aggregate_type: 'event',
        outbox_event_aggregate_id: '1',
        outbox_event_type: 'seat.changed',
        outbox_event_payload: {
          eventId: 'evt-uuid-1',
          orderId: 'ord-uuid-1',
          changes: [{ eventSeatId: 5, status: 'sold' }],
        },
        outbox_event_attempt_count: 0,
      },
      {
        outbox_event_id: '11',
        outbox_event_aggregate_type: 'booking_order',
        outbox_event_aggregate_id: '20',
        outbox_event_type: 'order.confirmed',
        outbox_event_payload: {
          orderId: 'ord-uuid-1',
          bookingOrderId: '20',
          eventId: 'evt-uuid-1',
          userId: '7',
        },
        outbox_event_attempt_count: 0,
      },
      {
        outbox_event_id: '12',
        outbox_event_aggregate_type: 'booking_order',
        outbox_event_aggregate_id: '21',
        outbox_event_type: 'payment.refund_requested',
        outbox_event_payload: {
          orderId: 'ord-uuid-2',
          bookingOrderId: '21',
          paymentId: '99',
          providerRef: 'PAY_ABC',
          amount: 500000,
          currency: 'VND',
          reason: 'seat_lost_after_payment',
        },
        outbox_event_attempt_count: 0,
      },
    ];

    let txCount = 0;
    const runTx = vi.fn(
      async <T>(fn: (client: PgPoolClient) => Promise<T>, _options?: CpTransactionOptions) => {
        txCount += 1;
        const phase = txCount;
        const recorder: TxRecorder = { phase, queries: [] };
        txRecorders.push(recorder);
        currentTxOpen = true;
        timeline.push(`tx${phase}:begin`);

        const client = {
          query: vi.fn(async (sql: string, params?: unknown[]) => {
            recorder.queries.push({ sql, params });
            if (sql.includes('FROM outbox_event')) {
              return { rows };
            }
            return { rows: [], rowCount: 1 };
          }),
        } as unknown as PgPoolClient;

        try {
          return await fn(client);
        } finally {
          currentTxOpen = false;
          timeline.push(`tx${phase}:commit`);
        }
      },
    );

    const redis = {
      status: 'ready',
      incr: vi.fn(async () => {
        expect(currentTxOpen).toBe(false);
        timeline.push('redis:incr');
        return 4;
      }),
      del: vi.fn(async () => {
        expect(currentTxOpen).toBe(false);
        timeline.push('redis:del');
        return 1;
      }),
      publish: vi.fn(async () => {
        expect(currentTxOpen).toBe(false);
        timeline.push('redis:publish');
        return 1;
      }),
    };

    const ticketQueue = {
      add: vi.fn(async () => {
        expect(currentTxOpen).toBe(false);
        timeline.push('bullmq:ticket');
        return { id: 'outbox-11' };
      }),
    };

    const refundQueue = {
      add: vi.fn(async () => {
        expect(currentTxOpen).toBe(false);
        timeline.push('bullmq:refund');
        return { id: 'outbox-12' };
      }),
    };

    const result = await runOutboxRelayOnce({
      redis: redis as never,
      ticketQueue: ticketQueue as never,
      refundQueue: refundQueue as never,
      runTx: runTx as never,
    });

    expect(result).toEqual({ dispatched: 3, failed: 0 });
    expect(txRecorders).toHaveLength(2);

    // Phase 1 claimed & bumped lease
    expect(txRecorders[0]?.queries[0]?.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(txRecorders[0]?.queries[1]?.sql).toContain("INTERVAL '30 seconds'");

    // Redis & BullMQ strictly occurred between TX1 commit and TX2 begin
    expect(timeline).toEqual([
      'tx1:begin',
      'tx1:commit',
      'redis:incr',
      'redis:del',
      'redis:publish',
      'bullmq:ticket',
      'bullmq:refund',
      'tx2:begin',
      'tx2:commit',
    ]);

    expect(redis.publish).toHaveBeenCalledWith(
      'seat-changes:evt-uuid-1',
      JSON.stringify({
        event: 'seat.changed',
        version: 4,
        data: {
          version: 4,
          eventId: 'evt-uuid-1',
          orderId: 'ord-uuid-1',
          changes: [{ eventSeatId: 5, status: 'sold' }],
        },
      }),
    );

    expect(ticketQueue.add).toHaveBeenCalledWith(
      'ticket.issue',
      {
        outboxEventId: '11',
        orderId: 'ord-uuid-1',
        bookingOrderId: '20',
        eventId: 'evt-uuid-1',
        userId: '7',
      },
      expect.objectContaining({ jobId: 'outbox-11' }),
    );

    expect(refundQueue.add).toHaveBeenCalledWith(
      'refund.process',
      {
        outboxEventId: '12',
        orderId: 'ord-uuid-2',
        bookingOrderId: '21',
        paymentId: '99',
        providerRef: 'PAY_ABC',
        amount: 500000,
        currency: 'VND',
        reason: 'seat_lost_after_payment',
      },
      expect.objectContaining({ jobId: 'outbox-12' }),
    );

    // Phase 3 marked all 3 dispatched
    expect(txRecorders[1]?.queries[0]?.sql).toContain("outbox_event_status = 'dispatched'");
    expect(txRecorders[1]?.queries[0]?.params).toEqual([['10', '11', '12']]);
  });

  it('schedules backoff retry in phase 3 when dispatch fails', async () => {
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    let txIndex = 0;

    const runTx = vi.fn(async <T>(fn: (client: PgPoolClient) => Promise<T>) => {
      txIndex += 1;
      const current = txIndex;
      const client = {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          queries.push({ sql, params });
          if (current === 1 && sql.includes('FROM outbox_event')) {
            return {
              rows: [
                {
                  outbox_event_id: '55',
                  outbox_event_aggregate_type: 'event',
                  outbox_event_aggregate_id: '1',
                  outbox_event_type: 'tier.changed',
                  outbox_event_payload: {
                    eventId: 'evt-uuid-2',
                    changes: [{ ticketTierId: 2, heldDelta: -1 }],
                  },
                  outbox_event_attempt_count: 9,
                },
              ],
            };
          }
          return { rows: [], rowCount: 1 };
        }),
      } as unknown as PgPoolClient;
      return fn(client);
    });

    const redis = {
      status: 'ready',
      incr: vi.fn(async () => {
        throw new Error('Redis timeout');
      }),
      del: vi.fn(),
      publish: vi.fn(),
    };

    const result = await runOutboxRelayOnce({
      redis: redis as never,
      ticketQueue: { add: vi.fn() } as never,
      refundQueue: { add: vi.fn() } as never,
      runTx: runTx as never,
    });

    expect(result).toEqual({ dispatched: 0, failed: 1 });
    const backoffUpdate = queries.find((q) =>
      q.sql.includes('outbox_event_attempt_count = outbox_event_attempt_count + 1'),
    );
    expect(backoffUpdate).toBeDefined();
    expect(backoffUpdate?.params).toEqual([['55']]);
  });
});
