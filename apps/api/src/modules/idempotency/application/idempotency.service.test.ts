import { ERROR_CODES } from '@ticketbox/contracts';
import { CommitStatusUnknownError, type PgPoolClient } from '@ticketbox/database';
import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '../../../common/errors/domain.error.js';
import { IdempotencyLeaseLostError } from '../domain/idempotency.types.js';
import { IdempotencyService, type IdempotencyDbPort } from './idempotency.service.js';

function createMockDb(overrides: Partial<IdempotencyDbPort> = {}): IdempotencyDbPort {
  return {
    runTx: vi.fn(async (fn) => {
      const client = {
        query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      } as unknown as PgPoolClient;
      return fn(client);
    }),
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    ...overrides,
  };
}

describe('IdempotencyService (unit)', () => {
  it('computes deterministic SHA-256 hash independent of key order and bigint/string forms', () => {
    const service = new IdempotencyService(createMockDb());
    const h1 = service.computeRequestHash({
      eventId: 'e1',
      seats: [10n, 20n],
      tiers: [{ ticketTierId: 3n, quantity: 2 }],
    });
    const h2 = service.computeRequestHash({
      tiers: [{ quantity: 2, ticketTierId: '3' }],
      seats: ['10', '20'],
      eventId: 'e1',
    });
    expect(h1).toBe(h2);
  });

  it('throws IdempotencyLeaseLostError when fenced UPDATE returns 0 rows', async () => {
    const service = new IdempotencyService(createMockDb());
    const client = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    } as unknown as PgPoolClient;

    await expect(
      service.completeInTransaction(
        client,
        { recordId: 1n, lockToken: 'old-token', attemptCount: 1 },
        201,
        { orderId: 'o1' },
      ),
    ).rejects.toBeInstanceOf(IdempotencyLeaseLostError);
  });

  it('maps CommitStatusUnknownError to 503 COMMIT_STATUS_UNKNOWN without deleting or failing the lease', async () => {
    const queryMock = vi.fn();
    const service = new IdempotencyService(createMockDb({ query: queryMock }));

    await expect(
      service.handleExecutionError(
        { recordId: 5n, lockToken: 'tok-5', attemptCount: 1 },
        new CommitStatusUnknownError('sync_wait_canceled', 'sync wait canceled'),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === ERROR_CODES.COMMIT_STATUS_UNKNOWN &&
        err.headers?.['Retry-After'] === '2',
    );

    expect(queryMock).not.toHaveBeenCalled();
  });

  it('deletes lease on transient conflicts and marks failed on deterministic business rejections', async () => {
    const queryMock = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const service = new IdempotencyService(createMockDb({ query: queryMock }));
    const lease = { recordId: 7n, lockToken: 'tok-7', attemptCount: 1 };

    await expect(
      service.handleExecutionError(
        lease,
        new DomainError(ERROR_CODES.SEAT_CONFLICT, 'lock conflict', 409),
      ),
    ).rejects.toBeInstanceOf(DomainError);
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM idempotency_record'),
      ['7', 'tok-7'],
    );

    queryMock.mockClear();
    await expect(
      service.handleExecutionError(lease, new DomainError(ERROR_CODES.SOLD_OUT, 'sold out', 409)),
    ).rejects.toBeInstanceOf(DomainError);
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("idempotency_record_status = 'failed'"),
      expect.arrayContaining(['7', 'tok-7', 409]),
    );
  });

  it('runs sync barrier when replaying a completed record with durability_verified=false', async () => {
    const executedSql: string[] = [];
    const expectedHash = new IdempotencyService(createMockDb()).computeRequestHash({
      orderId: 'o1',
    });
    const service = new IdempotencyService(
      createMockDb({
        runTx: vi.fn(async (fn) => {
          const client = {
            query: vi.fn(async (sql: string) => {
              executedSql.push(sql);
              return { rows: [], rowCount: 0 };
            }),
          } as unknown as PgPoolClient;
          return fn(client);
        }),
        query: vi.fn(async () => ({
          rows: [
            {
              idempotency_record_id: '10',
              idempotency_record_request_hash: expectedHash,
              idempotency_record_status: 'completed',
              idempotency_record_lock_token: 'tok-10',
              idempotency_record_attempt_count: 1,
              idempotency_record_durability_verified: false,
              idempotency_record_http_status: 201,
              idempotency_record_response: { orderId: 'o1' },
              lease_expired: false,
            },
          ],
          rowCount: 1,
        })) as unknown as IdempotencyDbPort['query'],
      }),
    );

    const res = await service.acquireLease({
      scope: 'order.create',
      userId: 1n,
      key: 'idem-barrier-1234',
      payload: { orderId: 'o1' },
      lockedBy: 'api-1:req-1',
    });

    expect(res).toEqual({
      kind: 'replay_completed',
      httpStatus: 201,
      response: { orderId: 'o1' },
    });
    expect(
      executedSql.some((sql) => sql.includes('idempotency_record_durability_verified = true')),
    ).toBe(true);
  });

  it('fails fast with 503 PRIMARY_UNAVAILABLE if initial lease INSERT fails due to standby/primary outage', async () => {
    const service = new IdempotencyService(
      createMockDb({
        runTx: vi.fn(async () => {
          throw new CommitStatusUnknownError('sync_wait_canceled', 'standby down');
        }),
      }),
    );

    await expect(
      service.acquireLease({
        scope: 'order.create',
        userId: 1n,
        key: 'idem-down-123456',
        payload: { eventId: 'e1' },
        lockedBy: 'api-1:req-1',
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === ERROR_CODES.PRIMARY_UNAVAILABLE,
    );
  });
});
