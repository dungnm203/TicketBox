import type { CpTransactionOptions, PgPoolClient } from '@ticketbox/database';
import { describe, expect, it, vi } from 'vitest';
import { processRefundJob } from './refund-processor.js';

describe('refund-processor', () => {
  const basePayload = {
    outboxEventId: '401',
    orderId: 'ord-uuid-1',
    bookingOrderId: '88',
    paymentId: '555',
    providerRef: 'PAY_XYZ',
    amount: 1000000,
    currency: 'VND',
    reason: 'seat_lost_after_payment',
  };

  it('transitions payment_received_seat_lost order and payment to refunded in remote_apply TX', async () => {
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    let capturedOptions: CpTransactionOptions | undefined;

    const runTx = vi.fn(
      async <T>(fn: (client: PgPoolClient) => Promise<T>, options?: CpTransactionOptions) => {
        capturedOptions = options;
        const client = {
          query: vi.fn(async (sql: string, params?: unknown[]) => {
            queries.push({ sql, params });
            if (sql.includes('INSERT INTO processed_event')) {
              return { rows: [{ outbox_event_id: '401' }] };
            }
            if (sql.includes('FROM booking_order')) {
              return {
                rows: [
                  {
                    booking_order_id: '88',
                    booking_order_public_id: 'ord-uuid-1',
                    booking_order_status: 'payment_received_seat_lost',
                    user_id: '5',
                    event_id: '12',
                    event_public_id: 'evt-uuid-12',
                  },
                ],
              };
            }
            return { rows: [], rowCount: 1 };
          }),
        } as unknown as PgPoolClient;
        return fn(client);
      },
    );

    const outcome = await processRefundJob(basePayload, { runTx: runTx as never });
    expect(outcome).toBe('refunded');
    expect(capturedOptions?.syncCommit).toBe('remote_apply');
    expect(queries.some((q) => q.sql.includes("booking_order_status = 'refunded'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("payment_status = 'refunded'"))).toBe(true);
  });

  it('releases un-swept active/payment_pending seat and tier holds, quota, and outbox on payment_received_seat_lost', async () => {
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];

    const runTx = vi.fn(async <T>(fn: (client: PgPoolClient) => Promise<T>) => {
      const client = {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('INSERT INTO processed_event')) {
            return { rows: [{ outbox_event_id: '401' }] };
          }
          if (sql.includes('FROM booking_order')) {
            return {
              rows: [
                {
                  booking_order_id: '88',
                  booking_order_public_id: 'ord-uuid-1',
                  booking_order_status: 'payment_received_seat_lost',
                  user_id: '5',
                  event_id: '12',
                  event_public_id: 'evt-uuid-12',
                },
              ],
            };
          }
          if (sql.includes('FROM seat_hold')) {
            return { rows: [{ seat_hold_id: '310', event_seat_id: '91' }] };
          }
          if (sql.includes('FROM tier_hold')) {
            return {
              rows: [
                {
                  tier_hold_id: '410',
                  ticket_tier_id: '9',
                  tier_hold_qty: 2,
                  tier_hold_status: 'payment_pending',
                },
              ],
            };
          }
          return { rows: [], rowCount: 1 };
        }),
      } as unknown as PgPoolClient;
      return fn(client);
    });

    const outcome = await processRefundJob(basePayload, { runTx: runTx as never });
    expect(outcome).toBe('refunded');
    expect(queries.some((q) => q.sql.includes("seat_hold_status = 'released'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("event_seat_status = 'available'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("tier_hold_status = 'released'"))).toBe(true);

    const tierUpdate = queries.find((q) => q.sql.includes('UPDATE ticket_tier'));
    expect(tierUpdate?.params).toEqual(['9', 0, 2]);

    const quotaUpdate = queries.find((q) => q.sql.includes('UPDATE user_event_quota'));
    expect(quotaUpdate?.params).toEqual(['5', '12', 3]);

    expect(queries.some((q) => q.sql.includes("'seat.changed'"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("'tier.changed'"))).toBe(true);
  });

  it('treats already refunded order (e.g. from AdminService.refundOrder) as idempotent success', async () => {
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const runTx = vi.fn(async <T>(fn: (client: PgPoolClient) => Promise<T>) => {
      const client = {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('INSERT INTO processed_event')) {
            return { rows: [{ outbox_event_id: '401' }] };
          }
          if (sql.includes('FROM booking_order')) {
            return {
              rows: [
                {
                  booking_order_id: '88',
                  booking_order_public_id: 'ord-uuid-1',
                  booking_order_status: 'refunded',
                  user_id: '5',
                  event_id: '12',
                },
              ],
            };
          }
          return { rows: [], rowCount: 1 };
        }),
      } as unknown as PgPoolClient;
      return fn(client);
    });

    const outcome = await processRefundJob(basePayload, { runTx: runTx as never });
    expect(outcome).toBe('already_refunded');
    expect(queries.some((q) => q.sql.includes('UPDATE booking_order'))).toBe(false);
    expect(queries.some((q) => q.sql.includes('INSERT INTO audit_log'))).toBe(true);
  });

  it('returns duplicate when processed_event already recorded', async () => {
    const runTx = vi.fn(async <T>(fn: (client: PgPoolClient) => Promise<T>) => {
      const client = {
        query: vi.fn(async () => ({ rows: [] })),
      } as unknown as PgPoolClient;
      return fn(client);
    });

    const outcome = await processRefundJob(basePayload, { runTx: runTx as never });
    expect(outcome).toBe('duplicate');
  });
});
