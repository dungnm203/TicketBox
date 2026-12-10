import { Client, Pool, type PoolClient } from 'pg';

export type DirectPgClient = Client;
export type PgPoolClient = PoolClient;

export function createDirectPgClient(connectionString?: string): DirectPgClient {
  const url = connectionString ?? process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_DIRECT_URL or DATABASE_URL is required');
  }
  return new Client({ connectionString: url });
}

interface PgNotice {
  message?: string;
  detail?: string;
}

export type SyncCommitMode = 'on' | 'remote_apply' | 'local';
export type IsolationMode = 'READ COMMITTED' | 'SERIALIZABLE';

export interface CpTransactionOptions {
  syncCommit?: SyncCommitMode;
  isolation?: IsolationMode;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  pool?: Pick<Pool, 'connect'>;
}

export class CommitStatusUnknownError extends Error {
  readonly code = 'COMMIT_STATUS_UNKNOWN' as const;
  readonly reason: 'sync_wait_canceled' | 'commit_timeout_or_disconnect';

  constructor(
    reason: 'sync_wait_canceled' | 'commit_timeout_or_disconnect',
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'CommitStatusUnknownError';
    this.reason = reason;
  }
}

const SYNC_WAIT_CANCELED_PATTERN = /canceling wait for synchronous replication/i;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

let primaryPool: Pool | undefined;
let directPool: Pool | undefined;
let replicaPool: Pool | undefined;

export function getPrimaryPool(): Pool {
  if (!primaryPool) {
    const connectionString = process.env.DATABASE_URL ?? process.env.DATABASE_DIRECT_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL or DATABASE_DIRECT_URL is required');
    }
    primaryPool = new Pool({
      connectionString,
      max: parsePositiveInt(process.env.DB_POOL_MAX, 15),
      connectionTimeoutMillis: parsePositiveInt(process.env.DB_CONNECT_TIMEOUT_MS, 3000),
      idleTimeoutMillis: 30_000,
    });
  }
  return primaryPool;
}

export function getDirectPrimaryPool(): Pool {
  if (!directPool) {
    const connectionString = process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_DIRECT_URL or DATABASE_URL is required');
    }
    directPool = new Pool({
      connectionString,
      max: 5,
      connectionTimeoutMillis: parsePositiveInt(process.env.DB_CONNECT_TIMEOUT_MS, 3000),
      idleTimeoutMillis: 15_000,
    });
  }
  return directPool;
}

export function getReplicaPool(): Pool {
  if (!replicaPool) {
    const connectionString =
      process.env.DATABASE_REPLICA_URL ?? process.env.DATABASE_URL ?? process.env.DATABASE_DIRECT_URL;
    if (!connectionString) {
      throw new Error('DATABASE_REPLICA_URL, DATABASE_URL, or DATABASE_DIRECT_URL is required');
    }
    replicaPool = new Pool({
      connectionString,
      max: parsePositiveInt(process.env.DB_REPLICA_POOL_MAX ?? process.env.DB_POOL_MAX, 15),
      connectionTimeoutMillis: parsePositiveInt(process.env.DB_REPLICA_CONNECT_TIMEOUT_MS, 1500),
      idleTimeoutMillis: 30_000,
    });
  }
  return replicaPool;
}

interface ReplicaLagRow {
  in_recovery: boolean;
  lag_ms: number | null;
}

export async function getReplicaLagMs(pool?: Pick<Pool, 'query'>): Promise<number | null> {
  try {
    const targetPool = pool ?? getReplicaPool();
    const res = await targetPool.query<ReplicaLagRow>(
      `SELECT
         pg_is_in_recovery() AS in_recovery,
         CASE
           WHEN NOT pg_is_in_recovery() THEN 0
           WHEN pg_last_xact_replay_timestamp() IS NULL THEN NULL
           ELSE GREATEST(0, ROUND(EXTRACT(EPOCH FROM (NOW() - pg_last_xact_replay_timestamp())) * 1000))::int
         END AS lag_ms`,
    );
    const row = res.rows[0];
    if (!row || row.lag_ms === null || row.lag_ms === undefined) {
      return null;
    }
    return Number(row.lag_ms);
  } catch {
    return null;
  }
}

/**
 * Chạy CP transaction trực tiếp trên `pg` với:
 * - SET LOCAL lock_timeout & statement_timeout (tương thích PgBouncer transaction mode)
 * - SET LOCAL synchronous_commit ('on' mặc định, hoặc 'remote_apply' cho confirm/webhook/cancel/refund)
 * - Gắn listener `notice` để bắt `WARNING: canceling wait for synchronous replication`
 *   và ném CommitStatusUnknownError (503 COMMIT_STATUS_UNKNOWN).
 */
export async function runCpTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  options: CpTransactionOptions = {},
): Promise<T> {
  const pool = options.pool ?? getPrimaryPool();
  const client = await pool.connect();

  const lockTimeoutMs =
    options.lockTimeoutMs ?? parsePositiveInt(process.env.DB_LOCK_TIMEOUT_MS, 2000);
  const statementTimeoutMs =
    options.statementTimeoutMs ?? parsePositiveInt(process.env.DB_STATEMENT_TIMEOUT_MS, 5000);
  const syncCommit: SyncCommitMode = options.syncCommit ?? 'on';
  const isolation: IsolationMode = options.isolation ?? 'READ COMMITTED';

  let syncWaitCanceled = false;
  const onNotice = (msg: PgNotice): void => {
    const text = `${msg.message ?? ''} ${msg.detail ?? ''}`;
    if (SYNC_WAIT_CANCELED_PATTERN.test(text)) {
      syncWaitCanceled = true;
    }
  };

  client.on('notice', onNotice);
  let commitIssued = false;
  let connectionBroken = false;

  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`);
    await client.query(`SET LOCAL synchronous_commit = '${syncCommit}'`);

    const result = await fn(client);

    commitIssued = true;
    await client.query('COMMIT');

    if (syncWaitCanceled) {
      throw new CommitStatusUnknownError(
        'sync_wait_canceled',
        'PostgreSQL canceled wait for synchronous replication; transaction committed locally on primary but standby durability is unverified',
      );
    }

    return result;
  } catch (error) {
    if (error instanceof CommitStatusUnknownError) {
      throw error;
    }

    if (commitIssued) {
      connectionBroken = true;
      throw new CommitStatusUnknownError(
        'commit_timeout_or_disconnect',
        'Connection interrupted or timed out while committing transaction; retry with the same Idempotency-Key',
        error,
      );
    }

    try {
      await client.query('ROLLBACK');
    } catch {
      connectionBroken = true;
    }
    throw error;
  } finally {
    client.off('notice', onNotice);
    client.release(connectionBroken);
  }
}

export async function closePgPools(): Promise<void> {
  await Promise.all([
    primaryPool?.end().then(() => {
      primaryPool = undefined;
    }),
    directPool?.end().then(() => {
      directPool = undefined;
    }),
    replicaPool?.end().then(() => {
      replicaPool = undefined;
    }),
  ]);
}
