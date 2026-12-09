import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { ERROR_CODES } from '@ticketbox/contracts';
import type { FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrInitRequestContext } from '../../../common/context/request-context.js';
import { DomainError } from '../../../common/errors/domain.error.js';
import { JwtTokenService } from '../application/jwt-token.service.js';
import type { UserRole } from '../domain/authenticated-user.js';
import { IS_PUBLIC_KEY, REQUIRED_ROLES_KEY } from './auth.decorators.js';
import { AuthGuard } from './auth.guard.js';

function createContext(
  headers: Record<string, string>,
  metadata: { isPublic?: boolean; roles?: UserRole[] } = {},
) {
  const request = { headers } as unknown as FastifyRequest;
  const reflector = {
    getAllAndOverride: vi.fn((key: string) => {
      if (key === IS_PUBLIC_KEY) return metadata.isPublic ?? false;
      if (key === REQUIRED_ROLES_KEY) return metadata.roles;
      return undefined;
    }),
  } as unknown as Reflector;

  const execCtx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;

  return { request, reflector, execCtx };
}

describe('AuthGuard', () => {
  const jwtService = new JwtTokenService();
  const originalEnv = {
    AUTH_MODE: process.env.AUTH_MODE,
    NODE_ENV: process.env.NODE_ENV,
    JWT_SECRET: process.env.JWT_SECRET,
  };

  beforeEach(() => {
    process.env.JWT_SECRET = 'unit-test-auth-guard-secret-at-least-32-chars';
    process.env.AUTH_MODE = 'dev';
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    process.env.AUTH_MODE = originalEnv.AUTH_MODE;
    process.env.NODE_ENV = originalEnv.NODE_ENV;
    process.env.JWT_SECRET = originalEnv.JWT_SECRET;
  });

  it('allows @Public() routes without auth headers', async () => {
    const { reflector, execCtx } = createContext({}, { isPublic: true });
    const guard = new AuthGuard(reflector, jwtService);
    await expect(guard.canActivate(execCtx)).resolves.toBe(true);
  });

  it('authenticates x-dev-user when AUTH_MODE=dev and NODE_ENV!=production', async () => {
    const { request, reflector, execCtx } = createContext({ 'x-dev-user': '123' });
    const guard = new AuthGuard(reflector, jwtService);

    await expect(guard.canActivate(execCtx)).resolves.toBe(true);
    expect(getOrInitRequestContext(request).user).toEqual({ userId: 123n, role: 'customer' });
  });

  it('rejects x-dev-user in production or jwt mode', async () => {
    process.env.NODE_ENV = 'production';
    const { reflector, execCtx } = createContext({ 'x-dev-user': '123' });
    const guard = new AuthGuard(reflector, jwtService);

    await expect(guard.canActivate(execCtx)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.status === 401 && err.code === ERROR_CODES.UNAUTHENTICATED,
    );
  });

  it('authenticates valid Bearer JWT and enforces @RequireRoles', async () => {
    process.env.AUTH_MODE = 'jwt';
    const token = await jwtService.signAccessToken({ userId: 99n, role: 'customer' }, '5m');

    const { request, reflector, execCtx } = createContext(
      { authorization: `Bearer ${token}` },
      { roles: ['admin'] },
    );
    const guard = new AuthGuard(reflector, jwtService);

    await expect(guard.canActivate(execCtx)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.status === 403 && err.code === ERROR_CODES.FORBIDDEN,
    );
    expect(getOrInitRequestContext(request).user).toBeUndefined();

    const okCtx = createContext({ authorization: `Bearer ${token}` }, { roles: ['customer'] });
    const okGuard = new AuthGuard(okCtx.reflector, jwtService);
    await expect(okGuard.canActivate(okCtx.execCtx)).resolves.toBe(true);
    expect(getOrInitRequestContext(okCtx.request).user).toEqual({ userId: 99n, role: 'customer' });
  });
});
