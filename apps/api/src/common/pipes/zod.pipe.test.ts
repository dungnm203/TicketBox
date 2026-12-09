import { CreateOrderSchema, ERROR_CODES } from '@ticketbox/contracts';
import { describe, expect, it } from 'vitest';
import { DomainError } from '../errors/domain.error.js';
import { ZodPipe } from './zod.pipe.js';

describe('ZodPipe', () => {
  const pipe = new ZodPipe(CreateOrderSchema);

  it('parses valid payloads and coerces types', () => {
    const output = pipe.transform({
      eventId: '0193a100-1111-7000-8000-000000000001',
      seats: [10, '11'],
    });
    expect(output).toEqual({
      eventId: '0193a100-1111-7000-8000-000000000001',
      seats: [10n, 11n],
      tiers: [],
    });
  });

  it('throws 400 DomainError(VALIDATION_ERROR) on invalid payload', () => {
    let caught: unknown;
    try {
      pipe.transform({ eventId: 'invalid', seats: [] });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DomainError);
    const domainErr = caught as DomainError;
    expect(domainErr.status).toBe(400);
    expect(domainErr.code).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(domainErr.details?.['issues']).toBeDefined();
  });
});
