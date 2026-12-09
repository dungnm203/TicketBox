import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { canonicalizePayload, ERROR_CODES, type ErrorCode } from '@ticketbox/contracts';
import {
  CommitStatusUnknownError,
  getPrimaryPool,
  runCpTransaction,
  type CpTransactionOptions,
  type PgPoolClient,
  type SyncCommitMode,
} from '@ticketbox/database';
import { apiLogger } from '../../../common/context/logger.js';
import {
  DomainError,
  getPgErrorCode,
  isPrimaryUnavailableError,
} from '../../../common/errors/domain.error.js';
import {
  IdempotencyLeaseLostError,
  type AcquireLeaseParams,
  type AcquireLeaseResult,
  type IdempotencyLease,
  type StoredErrorResponse,
} from '../domain/idempotency.types.js';

export const IDEMPOTENCY_DB_PORT = Symbol('IDEMPOTENCY_DB_PORT');

export interface IdempotencyDbPort {
  runTx: <T>(fn: (client: PgPoolClient) => Promise<T>, options?: CpTransactionOptions) => Promise<T>;
  query: <TRow extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: TRow[]; rowCount: number | null }>;
}

interface IdempotencyRow extends Record<string, unknown> {
  idempotency_record_id: string;
  idempotency_record_request_hash: string;
  idempotency_record_status: 'in_progress' | 'completed' | 'failed';
  idempotency_record_lock_token: string;
  idempotency_record_attempt_count: number;
  idempotency_record_durability_verified: boolean;
  idempotency_record_http_status: number | null;
  idempotency_record_response: unknown;
  lease_expired: boolean;
}

interface AcquiredRow extends Record<string, unknown> {
  idempotency_record_id: string;
  idempotency_record_lock_token: string;
  idempotency_record_attempt_count: number;
}

const DEFAULT_LEASE_SECONDS = 30;
const MAX_ACQUIRE_ATTEMPTS = 3;

const TRANSIENT_DOMAIN_ERROR_CODES = new Set<ErrorCode>([
  ERROR_CODES.SEAT_CONFLICT,
  ERROR_CODES.CONCURRENCY_CONFLICT,
  ERROR_CODES.SERVICE_BUSY,
  ERROR_CODES.PRIMARY_UNAVAILABLE,
  ERROR_CODES.RATE_LIMITED,
  ERROR_CODES.COMMIT_STATUS_UNKNOWN,
]);

function isStoredErrorResponse(value: unknown): value is StoredErrorResponse {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record['code'] === 'string' && typeof record['message'] === 'string';
}

@Injectable()
export class IdempotencyService {
  private readonly db: IdempotencyDbPort;

  constructor(@Optional() @Inject(IDEMPOTENCY_DB_PORT) dbPort?: IdempotencyDbPort) {
    this.db = dbPort ?? {
      runTx: runCpTransaction,
      query: async <TRow extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        const res = await getPrimaryPool().query<TRow>(sql, params);
        return { rows: res.rows, rowCount: res.rowCount };
      },
    };
  }

  computeRequestHash(payload: unknown): string {
    return createHash('sha256').update(canonicalizePayload(payload)).digest('hex');
  }

  isDeterministicFailure(error: DomainError): boolean {
    if (error instanceof IdempotencyLeaseLostError) {
      return false;
    }
    return error.status >= 400 && error.status < 500 && !TRANSIENT_DOMAIN_ERROR_CODES.has(error.code);
  }

  async acquireLease(params: AcquireLeaseParams): Promise<AcquireLeaseResult> {
    const requestHash = this.computeRequestHash(params.payload);
    const leaseSeconds = params.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
    const syncCommit: SyncCommitMode = params.syncCommit ?? 'on';

    for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
      const inserted = await this.tryInsertLease({
        scope: params.scope,
        userId: params.userId,
        key: params.key,
        requestHash,
        lockedBy: params.lockedBy,
        leaseSeconds,
      });

      if (inserted) {
        return { kind: 'acquired', lease: inserted };
      }

      const existing = await this.readExistingRecord(params.scope, params.userId, params.key);
      if (!existing) {
        // Bản ghi vừa bị request lỗi trước đó xóa ngay giữa cửa sổ race; thử lại.
        continue;
      }

      this.assertRequestHashMatches(existing.idempotency_record_request_hash, requestHash);

      if (existing.idempotency_record_status === 'completed') {
        return this.handleCompletedReplay(existing, syncCommit);
      }

      if (existing.idempotency_record_status === 'failed') {
        return this.buildFailedReplay(existing);
      }

      if (!existing.lease_expired) {
        throw this.buildInProgressError();
      }

      const takeoverResult = await this.tryTakeoverExpiredLease({
        scope: params.scope,
        userId: params.userId,
        key: params.key,
        requestHash,
        lockedBy: params.lockedBy,
        leaseSeconds,
        syncCommit,
      });

      if (takeoverResult) {
        return takeoverResult;
      }
    }

    throw this.buildInProgressError();
  }

  async completeInTransaction(
    client: PgPoolClient,
    lease: IdempotencyLease,
    httpStatus: number,
    response: unknown,
  ): Promise<void> {
    const result = await client.query<{ idempotency_record_id: string }>(
      `UPDATE idempotency_record
       SET idempotency_record_status = 'completed',
           idempotency_record_http_status = $3,
           idempotency_record_response = $4::jsonb,
           idempotency_record_durability_verified = false,
           updated_at = NOW()
       WHERE idempotency_record_id = $1
         AND idempotency_record_lock_token = $2
         AND idempotency_record_status = 'in_progress'
       RETURNING idempotency_record_id`,
      [lease.recordId.toString(), lease.lockToken, httpStatus, JSON.stringify(response)],
    );

    if (result.rowCount !== 1) {
      throw new IdempotencyLeaseLostError();
    }
  }

  async finalizeOutsideTransaction(
    lease: IdempotencyLease,
    httpStatus: number,
    response: unknown,
    syncCommit: SyncCommitMode = 'on',
  ): Promise<void> {
    try {
      await this.db.runTx(
        async (client) => {
          await this.completeInTransaction(client, lease, httpStatus, response);
        },
        { syncCommit },
      );
    } catch (error) {
      if (error instanceof CommitStatusUnknownError) {
        throw this.buildCommitStatusUnknownError(error);
      }
      throw error;
    }
  }

  async markFailed(lease: IdempotencyLease, error: DomainError): Promise<void> {
    const snapshot: StoredErrorResponse = {
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    };

    try {
      await this.db.query(
        `UPDATE idempotency_record
         SET idempotency_record_status = 'failed',
             idempotency_record_http_status = $3,
             idempotency_record_response = $4::jsonb,
             updated_at = NOW()
         WHERE idempotency_record_id = $1
           AND idempotency_record_lock_token = $2
           AND idempotency_record_status = 'in_progress'`,
        [lease.recordId.toString(), lease.lockToken, error.status, JSON.stringify(snapshot)],
      );
    } catch (cleanupErr) {
      apiLogger.warn({ err: cleanupErr, recordId: lease.recordId.toString() }, 'Failed to mark idempotency_record failed');
    }
  }

  async releaseLease(lease: IdempotencyLease): Promise<void> {
    try {
      await this.db.query(
        `DELETE FROM idempotency_record
         WHERE idempotency_record_id = $1
           AND idempotency_record_lock_token = $2
           AND idempotency_record_status = 'in_progress'`,
        [lease.recordId.toString(), lease.lockToken],
      );
    } catch (cleanupErr) {
      apiLogger.warn({ err: cleanupErr, recordId: lease.recordId.toString() }, 'Failed to release idempotency lease');
    }
  }

  async handleExecutionError(lease: IdempotencyLease, error: unknown): Promise<never> {
    if (error instanceof CommitStatusUnknownError) {
      // Tuyệt đối KHÔNG xóa hay đánh dấu failed khi trạng thái commit trên standby chưa rõ!
      throw this.buildCommitStatusUnknownError(error);
    }

    if (error instanceof IdempotencyLeaseLostError) {
      // Lease đã thuộc về request mới hơn, không đụng vào record hiện tại.
      throw error;
    }

    if (error instanceof DomainError) {
      if (error.code === ERROR_CODES.COMMIT_STATUS_UNKNOWN) {
        throw error;
      }
      if (this.isDeterministicFailure(error)) {
        await this.markFailed(lease, error);
      } else {
        await this.releaseLease(lease);
      }
      throw error;
    }

    await this.releaseLease(lease);
    throw error;
  }

  buildReplayFailureError(result: Extract<AcquireLeaseResult, { kind: 'replay_failed' }>): DomainError {
    return new DomainError(
      result.response.code,
      result.response.message,
      result.httpStatus,
      result.response.details,
    );
  }

  private async tryInsertLease(params: {
    scope: string;
    userId: bigint;
    key: string;
    requestHash: string;
    lockedBy: string;
    leaseSeconds: number;
  }): Promise<IdempotencyLease | null> {
    const lockToken = randomUUID();
    try {
      return await this.db.runTx(
        async (client) => {
          const res = await client.query<AcquiredRow>(
            `INSERT INTO idempotency_record (
               idempotency_record_scope, user_id, idempotency_record_key,
               idempotency_record_request_hash, idempotency_record_status,
               idempotency_record_lock_token, idempotency_record_locked_by,
               idempotency_record_locked_until, idempotency_record_expires_at
             )
             VALUES (
               $1, $2, $3,
               $4, 'in_progress',
               $5, $6,
               NOW() + make_interval(secs => $7), NOW() + INTERVAL '24 hours'
             )
             ON CONFLICT (idempotency_record_scope, user_id, idempotency_record_key) DO NOTHING
             RETURNING idempotency_record_id, idempotency_record_lock_token, idempotency_record_attempt_count`,
            [
              params.scope,
              params.userId.toString(),
              params.key,
              params.requestHash,
              lockToken,
              params.lockedBy,
              params.leaseSeconds,
            ],
          );

          const row = res.rows[0];
          if (!row) {
            return null;
          }

          return {
            recordId: BigInt(row.idempotency_record_id),
            lockToken: row.idempotency_record_lock_token,
            attemptCount: row.idempotency_record_attempt_count,
          };
        },
        { syncCommit: 'on' },
      );
    } catch (error) {
      // Nếu Primary/Standby đã chết từ trước khi vào TX nghiệp vụ -> fail-fast 503 PRIMARY_UNAVAILABLE (ADR-0001).
      if (error instanceof CommitStatusUnknownError || isPrimaryUnavailableError(error)) {
        throw new DomainError(
          ERROR_CODES.PRIMARY_UNAVAILABLE,
          'Hệ thống cơ sở dữ liệu chính hoặc standby đồng bộ chưa sẵn sàng',
          503,
          undefined,
          { 'Retry-After': '2' },
        );
      }
      throw error;
    }
  }

  private async readExistingRecord(
    scope: string,
    userId: bigint,
    key: string,
  ): Promise<IdempotencyRow | undefined> {
    const res = await this.db.query<IdempotencyRow>(
      `SELECT idempotency_record_id,
              idempotency_record_request_hash,
              idempotency_record_status,
              idempotency_record_lock_token,
              idempotency_record_attempt_count,
              idempotency_record_durability_verified,
              idempotency_record_http_status,
              idempotency_record_response,
              (idempotency_record_locked_until <= NOW()) AS lease_expired
       FROM idempotency_record
       WHERE idempotency_record_scope = $1
         AND user_id = $2
         AND idempotency_record_key = $3`,
      [scope, userId.toString(), key],
    );
    return res.rows[0];
  }

  private async tryTakeoverExpiredLease(params: {
    scope: string;
    userId: bigint;
    key: string;
    requestHash: string;
    lockedBy: string;
    leaseSeconds: number;
    syncCommit: SyncCommitMode;
  }): Promise<AcquireLeaseResult | null> {
    const newLockToken = randomUUID();
    try {
      const outcome = await this.db.runTx<
        | { kind: 'missing' }
        | { kind: 'acquired'; lease: IdempotencyLease }
        | { kind: 'completed'; row: IdempotencyRow }
        | { kind: 'failed'; row: IdempotencyRow }
      >(
        async (client) => {
          const selectRes = await client.query<IdempotencyRow>(
            `SELECT idempotency_record_id,
                    idempotency_record_request_hash,
                    idempotency_record_status,
                    idempotency_record_lock_token,
                    idempotency_record_attempt_count,
                    idempotency_record_durability_verified,
                    idempotency_record_http_status,
                    idempotency_record_response,
                    (idempotency_record_locked_until <= NOW()) AS lease_expired
             FROM idempotency_record
             WHERE idempotency_record_scope = $1
               AND user_id = $2
               AND idempotency_record_key = $3
             FOR UPDATE NOWAIT`,
            [params.scope, params.userId.toString(), params.key],
          );

          const row = selectRes.rows[0];
          if (!row) {
            return { kind: 'missing' };
          }

          this.assertRequestHashMatches(row.idempotency_record_request_hash, params.requestHash);

          if (row.idempotency_record_status === 'completed') {
            return { kind: 'completed', row };
          }

          if (row.idempotency_record_status === 'failed') {
            return { kind: 'failed', row };
          }

          if (!row.lease_expired) {
            throw this.buildInProgressError();
          }

          const updateRes = await client.query<AcquiredRow>(
            `UPDATE idempotency_record
             SET idempotency_record_lock_token = $2,
                 idempotency_record_locked_by = $3,
                 idempotency_record_locked_until = NOW() + make_interval(secs => $4),
                 idempotency_record_attempt_count = idempotency_record_attempt_count + 1,
                 updated_at = NOW()
             WHERE idempotency_record_id = $1
               AND idempotency_record_status = 'in_progress'
               AND idempotency_record_locked_until <= NOW()
             RETURNING idempotency_record_id, idempotency_record_lock_token, idempotency_record_attempt_count`,
            [row.idempotency_record_id, newLockToken, params.lockedBy, params.leaseSeconds],
          );

          const updated = updateRes.rows[0];
          if (!updated) {
            throw this.buildInProgressError();
          }

          return {
            kind: 'acquired',
            lease: {
              recordId: BigInt(updated.idempotency_record_id),
              lockToken: updated.idempotency_record_lock_token,
              attemptCount: updated.idempotency_record_attempt_count,
            },
          };
        },
        { syncCommit: 'on' },
      );

      if (outcome.kind === 'missing') {
        return null;
      }
      if (outcome.kind === 'acquired') {
        return { kind: 'acquired', lease: outcome.lease };
      }
      if (outcome.kind === 'completed') {
        return this.handleCompletedReplay(outcome.row, params.syncCommit);
      }
      return this.buildFailedReplay(outcome.row);
    } catch (error) {
      if (getPgErrorCode(error) === '55P03') {
        // TX cũ vẫn đang giữ row lock (ví dụ đang chờ sync COMMIT) -> yêu cầu client đợi tiếp.
        throw this.buildInProgressError();
      }
      if (error instanceof CommitStatusUnknownError) {
        throw this.buildCommitStatusUnknownError(error);
      }
      throw error;
    }
  }

  private async handleCompletedReplay(
    row: IdempotencyRow,
    syncCommit: SyncCommitMode,
  ): Promise<AcquireLeaseResult> {
    if (!row.idempotency_record_durability_verified) {
      await this.runSyncBarrier(BigInt(row.idempotency_record_id), syncCommit);
    }

    return {
      kind: 'replay_completed',
      httpStatus: row.idempotency_record_http_status ?? 200,
      response: row.idempotency_record_response,
    };
  }

  private async runSyncBarrier(recordId: bigint, syncCommit: SyncCommitMode): Promise<void> {
    try {
      await this.db.runTx(
        async (client) => {
          await client.query(
            `UPDATE idempotency_record
             SET idempotency_record_durability_verified = true,
                 updated_at = NOW()
             WHERE idempotency_record_id = $1
               AND idempotency_record_status = 'completed'`,
            [recordId.toString()],
          );
        },
        { syncCommit },
      );
    } catch (error) {
      if (error instanceof CommitStatusUnknownError) {
        throw this.buildCommitStatusUnknownError(error);
      }
      throw error;
    }
  }

  private buildFailedReplay(row: IdempotencyRow): AcquireLeaseResult {
    const stored = isStoredErrorResponse(row.idempotency_record_response)
      ? row.idempotency_record_response
      : {
          code: ERROR_CODES.CONCURRENCY_CONFLICT,
          message: 'Yêu cầu trước đó đã thất bại',
        };

    return {
      kind: 'replay_failed',
      httpStatus: row.idempotency_record_http_status ?? 409,
      response: stored,
    };
  }

  private assertRequestHashMatches(storedHash: string, expectedHash: string): void {
    if (storedHash !== expectedHash) {
      throw new DomainError(
        ERROR_CODES.IDEMPOTENCY_KEY_PAYLOAD_MISMATCH,
        'Idempotency-Key đã được sử dụng với nội dung yêu cầu khác',
        422,
      );
    }
  }

  private buildInProgressError(): DomainError {
    return new DomainError(
      ERROR_CODES.IDEMPOTENCY_REQUEST_IN_PROGRESS,
      'Yêu cầu với Idempotency-Key này đang được xử lý',
      409,
      undefined,
      { 'Retry-After': '1' },
    );
  }

  private buildCommitStatusUnknownError(error: CommitStatusUnknownError): DomainError {
    return new DomainError(
      ERROR_CODES.COMMIT_STATUS_UNKNOWN,
      'Trạng thái commit trên standby chưa được xác nhận; vui lòng retry với cùng Idempotency-Key',
      503,
      { reason: error.reason },
      { 'Retry-After': '2' },
    );
  }
}
