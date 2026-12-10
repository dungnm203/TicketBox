import type { ErrorCode } from '@ticketbox/contracts';
import type { SyncCommitMode } from '@ticketbox/database';
import { DomainError } from '../../../common/errors/domain.error.js';

export type IdempotencyScope =
  | 'order.create'
  | 'order.checkout'
  | 'order.cancel'
  | 'order.refund'
  | 'admin.event.create'
  | 'admin.area.create'
  | 'admin.order.refund';

export interface IdempotencyLease {
  recordId: bigint;
  lockToken: string;
  attemptCount: number;
}

export interface StoredErrorResponse {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type AcquireLeaseResult =
  | { kind: 'acquired'; lease: IdempotencyLease }
  | { kind: 'replay_completed'; httpStatus: number; response: unknown }
  | { kind: 'replay_failed'; httpStatus: number; response: StoredErrorResponse };

export interface AcquireLeaseParams {
  scope: IdempotencyScope;
  userId: bigint;
  key: string;
  payload: unknown;
  lockedBy: string;
  syncCommit?: SyncCommitMode;
  leaseSeconds?: number;
}

export class IdempotencyLeaseLostError extends DomainError {
  constructor() {
    super(
      'CONCURRENCY_CONFLICT',
      'Idempotency lease đã bị tiếp quản bởi một lần thử mới hơn',
      409,
    );
    this.name = 'IdempotencyLeaseLostError';
  }
}
