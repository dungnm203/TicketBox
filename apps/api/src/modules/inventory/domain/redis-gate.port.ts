import { Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@ticketbox/contracts';
import { DomainError } from '../../../common/errors/domain.error.js';
import type { TierRequestItem } from './inventory.types.js';

export const REDIS_GATE_PORT = Symbol('REDIS_GATE_PORT');

export type RedisGateAcquireResult =
  | { status: 'acquired' }
  | { status: 'sold_out'; ticketTierId: bigint }
  | { status: 'fallback'; reason: string };

export interface RedisGatePort {
  acquireTiers(
    eventPublicId: string,
    tiers: readonly TierRequestItem[],
  ): Promise<RedisGateAcquireResult>;
  compensateTiers(eventPublicId: string, tiers: readonly TierRequestItem[]): Promise<void>;
  warmEventGate(
    eventPublicId: string,
    tiers: ReadonlyArray<{ ticketTierId: bigint; remaining: number }>,
  ): Promise<void>;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

@Injectable()
export class LocalConcurrencyGuard {
  private readonly maxConcurrent: number;
  private active = 0;

  constructor() {
    this.maxConcurrent = parsePositiveInt(process.env.CP_FALLBACK_MAX_CONCURRENCY, 20);
  }

  get maxConcurrency(): number {
    return this.maxConcurrent;
  }

  get activeCount(): number {
    return this.active;
  }

  tryAcquire(): (() => void) | null {
    if (this.active >= this.maxConcurrent) {
      return null;
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }

  acquireOrThrow(): () => void {
    const release = this.tryAcquire();
    if (!release) {
      throw new DomainError(
        ERROR_CODES.SERVICE_BUSY,
        'Hệ thống đang quá tải ở chế độ dự phòng, vui lòng thử lại sau',
        503,
        undefined,
        { 'Retry-After': '1' },
      );
    }
    return release;
  }
}
