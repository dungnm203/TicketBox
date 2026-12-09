import { ERROR_CODES } from '@ticketbox/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../../../common/errors/domain.error.js';
import { JwtTokenService } from './jwt-token.service.js';

describe('JwtTokenService (jose)', () => {
  const originalSecret = process.env.JWT_SECRET;
  const service = new JwtTokenService();

  beforeEach(() => {
    process.env.JWT_SECRET = 'unit-test-jwt-secret-key-at-least-32-bytes';
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
  });

  it('signs and verifies valid HS256 JWT tokens', async () => {
    const token = await service.signAccessToken({ userId: 42n, role: 'ops' }, '5m');
    const verified = await service.verifyAccessToken(token);
    expect(verified).toEqual({ userId: 42n, role: 'ops' });
  });

  it('rejects tampered tokens with 401 UNAUTHENTICATED', async () => {
    const token = await service.signAccessToken({ userId: 10n, role: 'customer' }, '5m');
    const tampered = `${token.slice(0, -4)}xxxx`;

    await expect(service.verifyAccessToken(tampered)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.status === 401 && err.code === ERROR_CODES.UNAUTHENTICATED,
    );
  });

  it('rejects expired tokens with 401 UNAUTHENTICATED', async () => {
    const expired = await service.signAccessToken({ userId: 10n, role: 'customer' }, '-10s');

    await expect(service.verifyAccessToken(expired)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.status === 401 && err.code === ERROR_CODES.UNAUTHENTICATED,
    );
  });
});
