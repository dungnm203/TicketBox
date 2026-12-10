import type { CpTransactionOptions, PgPoolClient } from '@ticketbox/database';
import { describe, expect, it, vi } from 'vitest';
import { runHoldSweeperOnce } from './hold-sweeper.js';

interface RecordedQuery {
  sql: string;
  params: unknown[] | undefined;
}

function createMockTxRunner(
  responder: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number },
) {
  const queries: RecordedQuery[] = [];
  let capturedOptions: CpTransactionOptions | undefined;

  const mockClient = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      return responder(sql, params);
    }),
  } as unknown as PgPoolClient;

  const runTx = vi.fn(
    async <T>(fn: (client: PgPoolClient) => Promise<T>, options?: CpTransactionOptions) => {
      capturedOptions = options;
      return fn(mockClient);
    },
  );

  return {
    queries,
    runTx,
    getCapturedOptions: () => capturedOptions,
  };
}

describe('hold-sweeper', () => {
  it('claims expired orders using FOR UPDATE OF o SKIP LOCKED LIMIT 100 and returns zeroes when empty', async () => {
    const { queries, runTx, getCapturedOptions } = createMockTxRunner(() => ({ rows: [] }));

    const result = await runHoldSweeperOnce({ runTx: runTx as never });

    expect(result).toEqual({ releasedOrders: 0, releasedSeats: 0, releasedTiers: 0 });
    expect(getCapturedOptions()?.syncCommit).toBe('on');
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('FOR UPDATE OF o SKIP LOCKED');
    expect(queries[0]?.sql).toContain('LIMIT 100');
  });

  it('releases expired seats, tiers, quota, updates order, and writes outbox + audit_log', async () => {
    const { queries, runTx } = createMockTxRunner((sql) => {
      if (sql.includes('FROM booking_order o')) {
        return {
          rows: [
            {
              booking_order_id: '101',
              booking_order_public_id: '11111111-1111-4111-8111-111111111111',
              booking_order_status: 'payment_pending',
              user_id: '7',
              event_id: '42',
              event_public_id: '22222222-2222-4222-8222-222222222222',
            },
          ],
        };
      }
      if (sql.includes('FROM seat_hold')) {
        return {
          rows: [
            { seat_hold_id: '501', event_seat_id: '11' },
            { seat_hold_id: '502', event_seat_id: '12' },
          ],
        };
      }
      if (sql.includes('FROM tier_hold')) {
        return {
          rows: [{ tier_hold_id: '601', ticket_tier_id: '5', tier_hold_qty: 2 }],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const result = await runHoldSweeperOnce({ runTx: runTx as never });

    expect(result).toEqual({ releasedOrders: 1, releasedSeats: 2, releasedTiers: 2 });

    const seatUpdate = queries.find((q) => q.sql.includes('UPDATE event_seat'));
    expect(seatUpdate?.params?.[0]).toEqual(['11', '12']);

    const tierUpdate = queries.find((q) => q.sql.includes('UPDATE ticket_tier'));
    expect(tierUpdate?.params).toEqual(['5', 2]);

    const quotaUpdate = queries.find((q) => q.sql.includes('UPDATE user_event_quota'));
    expect(quotaUpdate?.params).toEqual(['7', '42', 4]);

    const orderUpdate = queries.find((q) => q.sql.includes('UPDATE booking_order'));
    expect(orderUpdate?.sql).toContain("booking_order_status = 'expired'");

    const seatOutbox = queries.find((q) => q.sql.includes("'seat.changed'"));
    expect(seatOutbox).toBeDefined();
    expect(JSON.parse(String(seatOutbox?.params?.[1]))).toEqual({
      eventId: '22222222-2222-4222-8222-222222222222',
      orderId: '11111111-1111-4111-8111-111111111111',
      changes: [
        { eventSeatId: 11, status: 'available' },
        { eventSeatId: 12, status: 'available' },
      ],
    });

    const tierOutbox = queries.find((q) => q.sql.includes("'tier.changed'"));
    expect(tierOutbox).toBeDefined();
    expect(JSON.parse(String(tierOutbox?.params?.[1]))).toEqual({
      eventId: '22222222-2222-4222-8222-222222222222',
      orderId: '11111111-1111-4111-8111-111111111111',
      changes: [{ ticketTierId: 5, heldDelta: -2 }],
    });

    const auditInsert = queries.find((q) => q.sql.includes('INSERT INTO audit_log'));
    expect(auditInsert?.params?.[0]).toBe('101');
    expect(auditInsert?.params?.[1]).toBe('payment_pending');
  });
});
