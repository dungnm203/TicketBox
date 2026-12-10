import { ERROR_CODES } from '@ticketbox/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { DomainError } from '../../../common/errors/domain.error.js';
import { LocalConcurrencyGuard } from './redis-gate.port.js';

describe('LocalConcurrencyGuard', () => {
  const originalMax = process.env.CP_FALLBACK_MAX_CONCURRENCY;

  afterEach(() => {
    if (originalMax === undefined) {
      delete process.env.CP_FALLBACK_MAX_CONCURRENCY;
    } else {
      process.env.CP_FALLBACK_MAX_CONCURRENCY = originalMax;
    }
  });

  it('enforces max concurrency and makes release callbacks idempotent', () => {
    process.env.CP_FALLBACK_MAX_CONCURRENCY = '2';
    const guard = new LocalConcurrencyGuard();

    expect(guard.maxConcurrency).toBe(2);
    expect(guard.activeCount).toBe(0);

    const rel1 = guard.acquireOrThrow();
    const rel2 = guard.acquireOrThrow();
    expect(guard.activeCount).toBe(2);
    expect(guard.tryAcquire()).toBeNull();

    try {
      guard.acquireOrThrow();
      expect.unreachable('Should throw DomainError SERVICE_BUSY');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      const domainError = error as DomainError;
      expect(domainError.code).toBe(ERROR_CODES.SERVICE_BUSY);
      expect(domainError.status).toBe(503);
      expect(domainError.headers).toEqual({ 'Retry-After': '1' });
    }

    // Double release must not underflow activeCount
    rel1();
    rel1();
    expect(guard.activeCount).toBe(1);

    rel2();
    expect(guard.activeCount).toBe(0);
    const rel3 = guard.acquireOrThrow();
    expect(guard.activeCount).toBe(1);
    rel3();
    expect(guard.activeCount).toBe(0);
  });
});
