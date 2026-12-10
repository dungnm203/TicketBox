import type { CpTransactionOptions, PgPoolClient } from '@ticketbox/database';
import { describe, expect, it, vi } from 'vitest';
import { processTicketIssueJob } from './ticket-issuer.js';

describe('ticket-issuer', () => {
  const payload = {
    outboxEventId: '301',
    orderId: 'ord-uuid-1',
    bookingOrderId: '77',
    eventId: 'evt-uuid-1',
    userId: '5',
  };

  it('dedupes via processed_event and writes audit_log on first execution', async () => {
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const runTx = vi.fn(
      async <T>(fn: (client: PgPoolClient) => Promise<T>, _options?: CpTransactionOptions) => {
        const client = {
          query: vi.fn(async (sql: string, params?: unknown[]) => {
            queries.push({ sql, params });
            if (sql.includes('INSERT INTO processed_event')) {
              return { rows: [{ outbox_event_id: '301' }] };
            }
            if (sql.includes('FROM ticket')) {
              return { rows: [{ ticket_code: 'TKT-AAA111' }] };
            }
            return { rows: [], rowCount: 1 };
          }),
        } as unknown as PgPoolClient;
        return fn(client);
      },
    );

    const outcome = await processTicketIssueJob(payload, { runTx: runTx as never });
    expect(outcome).toBe('issued');
    expect(queries.some((q) => q.sql.includes('INSERT INTO processed_event'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT INTO audit_log'))).toBe(true);
  });

  it('returns duplicate without writing audit_log when processed_event already exists', async () => {
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const runTx = vi.fn(async <T>(fn: (client: PgPoolClient) => Promise<T>) => {
      const client = {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('INSERT INTO processed_event')) {
            return { rows: [] };
          }
          return { rows: [] };
        }),
      } as unknown as PgPoolClient;
      return fn(client);
    });

    const outcome = await processTicketIssueJob(payload, { runTx: runTx as never });
    expect(outcome).toBe('duplicate');
    expect(queries).toHaveLength(1);
  });
});
