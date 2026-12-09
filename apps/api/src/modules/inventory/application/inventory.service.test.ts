import { ERROR_CODES } from '@ticketbox/contracts';
import type { PgPoolClient } from '@ticketbox/database';
import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '../../../common/errors/domain.error.js';
import { InventoryService } from './inventory.service.js';

describe('InventoryService (unit)', () => {
  const service = new InventoryService();

  it('retries 40P01 and 40001 up to maxRetries using backoff and succeeds when subsequent attempt passes', async () => {
    const delays: number[] = [];
    let calls = 0;

    const result = await service.executeWithConcurrencyRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('deadlock'), { code: '40P01' });
        if (calls === 2) throw Object.assign(new Error('serialization'), { code: '40001' });
        return 'ok';
      },
      {
        maxRetries: 3,
        baseDelayMs: 20,
        maxDelayMs: 100,
        randomFn: () => 0.5,
        sleepFn: async (ms) => {
          delays.push(ms);
        },
      },
    );

    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(delays).toEqual([10, 20]);
  });

  it('maps exhausted 40001 retries to 409 CONCURRENCY_CONFLICT', async () => {
    let calls = 0;
    await expect(
      service.executeWithConcurrencyRetry(
        async () => {
          calls += 1;
          throw Object.assign(new Error('serialization failure'), { code: '40001' });
        },
        {
          maxRetries: 2,
          sleepFn: async () => undefined,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 409 &&
        err.code === ERROR_CODES.CONCURRENCY_CONFLICT,
    );
    expect(calls).toBe(3);
  });

  it('sorts seat IDs strictly ascending before issuing FOR UPDATE OF s NOWAIT', async () => {
    const capturedParams: unknown[][] = [];
    const client = {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        capturedParams.push(params);
        if (sql.includes('SELECT')) {
          return {
            rows: [
              {
                event_seat_id: '5',
                event_area_id: '1',
                event_seat_row: 'A',
                event_seat_number: 5,
                event_seat_status: 'available',
                event_seat_version: 1,
                event_area_name: 'VIP',
                event_area_price_amount: '1000000',
                event_area_currency: 'VND',
              },
              {
                event_seat_id: '12',
                event_area_id: '1',
                event_seat_row: 'A',
                event_seat_number: 12,
                event_seat_status: 'available',
                event_seat_version: 1,
                event_area_name: 'VIP',
                event_area_price_amount: '1000000',
                event_area_currency: 'VND',
              },
            ],
            rowCount: 2,
          };
        }
        return { rows: [{ event_seat_id: '5' }, { event_seat_id: '12' }], rowCount: 2 };
      }),
    } as unknown as PgPoolClient;

    const seats = await service.reserveSeats(client, 1n, [12n, 5n], 'pessimistic_nowait');
    expect(capturedParams[0]?.[1]).toEqual(['5', '12']);
    expect(seats.map((s) => s.eventSeatId)).toEqual([5n, 12n]);
  });

  it('maps 55P03 lock_not_available under pessimistic_nowait to 409 SEAT_CONFLICT', async () => {
    const client = {
      query: vi.fn(async () => {
        throw Object.assign(new Error('could not obtain lock'), { code: '55P03' });
      }),
    } as unknown as PgPoolClient;

    await expect(
      service.reserveSeats(client, 1n, [7n], 'pessimistic_nowait'),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 409 &&
        err.code === ERROR_CODES.SEAT_CONFLICT,
    );
  });

  it('maps 23514 on user_event_quota upsert to 409 TICKET_LIMIT_EXCEEDED', async () => {
    const client = {
      query: vi.fn(async () => {
        throw Object.assign(new Error('check constraint violated'), {
          code: '23514',
          constraint: 'ck_user_event_quota__within_limit',
        });
      }),
    } as unknown as PgPoolClient;

    await expect(service.reserveUserQuota(client, 1n, 2n, 2, 4)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 409 &&
        err.code === ERROR_CODES.TICKET_LIMIT_EXCEEDED,
    );
  });
});
