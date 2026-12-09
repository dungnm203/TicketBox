import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ERROR_CODES } from '@ticketbox/contracts';
import type { FastifyRequest } from 'fastify';
import { getOrInitRequestContext } from '../../../common/context/request-context.js';
import { DomainError } from '../../../common/errors/domain.error.js';
import { JwtTokenService } from '../application/jwt-token.service.js';
import type { AuthenticatedUser, UserRole } from '../domain/authenticated-user.js';
import { IS_PUBLIC_KEY, REQUIRED_ROLES_KEY } from './auth.decorators.js';

const VALID_ROLES = new Set<UserRole>(['customer', 'admin', 'ops']);
const POSITIVE_INT_PATTERN = /^\d+$/;

function parseDevUserHeader(raw: string): AuthenticatedUser {
  const trimmed = raw.trim();
  const [rawId, rawRole] = trimmed.split(':');

  if (!rawId || !POSITIVE_INT_PATTERN.test(rawId)) {
    throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Header x-dev-user không hợp lệ', 401);
  }

  const userId = BigInt(rawId);
  if (userId <= 0n) {
    throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Header x-dev-user không hợp lệ', 401);
  }

  let role: UserRole = 'customer';
  if (rawRole !== undefined) {
    if (!VALID_ROLES.has(rawRole as UserRole)) {
      throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Vai trò trong x-dev-user không hợp lệ', 401);
    }
    role = rawRole as UserRole;
  }

  return { userId, role };
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(JwtTokenService) private readonly jwtTokenService: JwtTokenService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const reqCtx = getOrInitRequestContext(request);
    const user = await this.authenticateRequest(request);

    const requiredRoles = this.reflector.getAllAndOverride<UserRole[] | undefined>(
      REQUIRED_ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (requiredRoles && requiredRoles.length > 0 && !requiredRoles.includes(user.role)) {
      throw new DomainError(ERROR_CODES.FORBIDDEN, 'Không đủ quyền thực hiện thao tác này', 403);
    }

    reqCtx.user = user;
    return true;
  }

  private async authenticateRequest(request: FastifyRequest): Promise<AuthenticatedUser> {
    const authHeader = request.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (!match?.[1]) {
        throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Header Authorization không hợp lệ', 401);
      }
      return this.jwtTokenService.verifyAccessToken(match[1].trim());
    }

    const allowDevAuth =
      process.env.AUTH_MODE === 'dev' && process.env.NODE_ENV !== 'production';
    if (allowDevAuth) {
      const devUser = request.headers['x-dev-user'];
      if (typeof devUser === 'string' && devUser.trim().length > 0) {
        return parseDevUserHeader(devUser);
      }
    }

    throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Yêu cầu xác thực người dùng', 401);
  }
}
