import { describe, expect, it } from 'vitest';
import { canonicalizePayload, computeRetryDelayMs } from './idempotency.js';

describe('idempotency & retry helpers', () => {
  it('canonicalizes payloads deterministically regardless of key order or bigint/string representation', () => {
    const c1 = canonicalizePayload({
      eventId: '0193a100-1111-7000-8000-000000000001',
      seats: [1012n, 1013n],
      tiers: [{ ticketTierId: 3n, quantity: 2 }],
    });
    const c2 = canonicalizePayload({
      tiers: [{ quantity: 2, ticketTierId: '3' }],
      seats: ['1012', '1013'],
      eventId: '0193a100-1111-7000-8000-000000000001',
    });

    expect(c1).toBe(c2);
  });

  it('produces different canonical strings when payload differs', () => {
    const c1 = canonicalizePayload({ eventId: 'e1', seats: [1n], tiers: [] });
    const c2 = canonicalizePayload({ eventId: 'e1', seats: [2n], tiers: [] });
    expect(c1).not.toBe(c2);
  });

  it('computes bounded exponential backoff with full jitter', () => {
    expect(
      computeRetryDelayMs({ attempt: 1, baseDelayMs: 25, maxDelayMs: 400, randomFn: () => 0.5 }),
    ).toBe(12);
    expect(
      computeRetryDelayMs({ attempt: 2, baseDelayMs: 25, maxDelayMs: 400, randomFn: () => 0.99 }),
    ).toBe(49);
    expect(
      computeRetryDelayMs({ attempt: 10, baseDelayMs: 25, maxDelayMs: 400, randomFn: () => 0.99 }),
    ).toBe(396);
    expect(
      computeRetryDelayMs({ attempt: 3, baseDelayMs: 25, maxDelayMs: 400, randomFn: () => 0 }),
    ).toBe(0);
  });
});
