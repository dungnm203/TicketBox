import { EventEmitter } from 'node:events';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { CommitStatusUnknownError, getReplicaLagMs, runCpTransaction } from './pg-pool.js';

interface MockClientHandle {
  client: PoolClient;
  pool: Pick<Pool, 'connect'>;
  queries: string[];
  releaseMock: ReturnType<typeof vi.fn>;
  emitter: EventEmitter;
}

function createMockClient(
  onQuery?: (sql: string, emitter: EventEmitter) => Promise<unknown> | void,
): MockClientHandle {
  const emitter = new EventEmitter();
  const queries: string[] = [];
  const releaseMock = vi.fn();

  const mock = Object.assign(emitter, {
    query: vi.fn(async (sql: string) => {
      queries.push(sql);
      if (onQuery) {
        return await onQuery(sql, emitter);
      }
      return { rows: [], rowCount: 0 };
    }),
    release: releaseMock,
  });

  const client = mock as unknown as PoolClient;
  const pool: Pick<Pool, 'connect'> = {
    connect: vi.fn(async () => client) as unknown as Pool['connect'],
  };

  return { client, pool, queries, releaseMock, emitter };
}

describe('runCpTransaction (unit)', () => {
  it('sets isolation, lock_timeout, statement_timeout, synchronous_commit and commits cleanly', async () => {
    const { pool, queries, releaseMock } = createMockClient();

    const value = await runCpTransaction(
      async (client) => {
        await client.query('SELECT 1');
        return 'ok';
      },
      {
        pool,
        isolation: 'READ COMMITTED',
        lockTimeoutMs: 1500,
        statementTimeoutMs: 4000,
        syncCommit: 'remote_apply',
      },
    );

    expect(value).toBe('ok');
    expect(queries).toEqual([
      'BEGIN ISOLATION LEVEL READ COMMITTED',
      "SET LOCAL lock_timeout = '1500ms'",
      "SET LOCAL statement_timeout = '4000ms'",
      "SET LOCAL synchronous_commit = 'remote_apply'",
      'SELECT 1',
      'COMMIT',
    ]);
    expect(releaseMock).toHaveBeenCalledWith(false);
  });

  it('throws CommitStatusUnknownError (sync_wait_canceled) when PostgreSQL emits sync-cancel WARNING on COMMIT', async () => {
    const { pool, releaseMock } = createMockClient((sql, emitter) => {
      if (sql === 'COMMIT') {
        emitter.emit('notice', {
          message: 'canceling wait for synchronous replication due to user request',
          detail:
            'The transaction has already committed locally, but might not have been replicated to the standby.',
        });
      }
    });

    await expect(
      runCpTransaction(async () => 'order-500', { pool, syncCommit: 'on' }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof CommitStatusUnknownError &&
        err.code === 'COMMIT_STATUS_UNKNOWN' &&
        err.reason === 'sync_wait_canceled'
      );
    });

    expect(releaseMock).toHaveBeenCalledWith(false);
  });

  it('throws CommitStatusUnknownError (commit_timeout_or_disconnect) and destroys connection when COMMIT fails', async () => {
    const { pool, queries, releaseMock } = createMockClient(async (sql) => {
      if (sql === 'COMMIT') {
        throw new Error('Connection terminated unexpectedly');
      }
    });

    await expect(
      runCpTransaction(async () => 'order-500', { pool }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof CommitStatusUnknownError &&
        err.code === 'COMMIT_STATUS_UNKNOWN' &&
        err.reason === 'commit_timeout_or_disconnect'
      );
    });

    expect(queries).not.toContain('ROLLBACK');
    expect(releaseMock).toHaveBeenCalledWith(true);
  });

  it('rolls back and rethrows original error when failure occurs before COMMIT', async () => {
    const { pool, queries, releaseMock } = createMockClient();
    const pgConflict = Object.assign(new Error('lock_not_available'), { code: '55P03' });

    await expect(
      runCpTransaction(
        async () => {
          throw pgConflict;
        },
        { pool },
      ),
    ).rejects.toBe(pgConflict);

    expect(queries).toContain('ROLLBACK');
    expect(queries).not.toContain('COMMIT');
    expect(releaseMock).toHaveBeenCalledWith(false);
  });
});

describe('getReplicaLagMs (unit)', () => {
  it('returns lag_ms when replica query succeeds', async () => {
    const mockPool: Pick<Pool, 'query'> = {
      query: vi.fn(async () => ({
        rows: [{ in_recovery: true, lag_ms: 42 }],
      })) as unknown as Pool['query'],
    };

    await expect(getReplicaLagMs(mockPool)).resolves.toBe(42);
  });

  it('returns null when lag_ms is null or query throws', async () => {
    const nullPool: Pick<Pool, 'query'> = {
      query: vi.fn(async () => ({
        rows: [{ in_recovery: true, lag_ms: null }],
      })) as unknown as Pool['query'],
    };
    await expect(getReplicaLagMs(nullPool)).resolves.toBeNull();

    const failingPool: Pick<Pool, 'query'> = {
      query: vi.fn(async () => {
        throw new Error('timeout');
      }) as unknown as Pool['query'],
    };
    await expect(getReplicaLagMs(failingPool)).resolves.toBeNull();
  });
});
