import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import { ERROR_CODES } from '@ticketbox/contracts';
import type { FastifyRequest } from 'fastify';
import { getOrInitRequestContext } from '../../../common/context/request-context.js';
import { DomainError } from '../../../common/errors/domain.error.js';
import type { AuthenticatedUser, UserRole } from '../domain/authenticated-user.js';

export const IS_PUBLIC_KEY = 'ticketbox:is_public';
export const REQUIRED_ROLES_KEY = 'ticketbox:required_roles';

export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const RequireRoles = (...roles: UserRole[]) => SetMetadata(REQUIRED_ROLES_KEY, roles);

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedUser => {
    const request = ctx.switchToHttp().getRequest<FastifyRequest>();
    const user = getOrInitRequestContext(request).user;
    if (!user) {
      throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Yêu cầu đăng nhập', 401);
    }
    return user;
  },
);
