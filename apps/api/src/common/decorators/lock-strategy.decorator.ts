import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import {
  DEFAULT_LOCK_STRATEGY,
  ERROR_CODES,
  LockStrategySchema,
  type LockStrategy,
} from '@ticketbox/contracts';
import type { FastifyRequest } from 'fastify';
import { getOrInitRequestContext } from '../context/request-context.js';
import { DomainError } from '../errors/domain.error.js';

export const LockStrategyHeader = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): LockStrategy => {
    const request = ctx.switchToHttp().getRequest<FastifyRequest>();
    const reqCtx = getOrInitRequestContext(request);
    const raw = request.headers['x-lock-strategy'];

    let strategy: LockStrategy = DEFAULT_LOCK_STRATEGY;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = LockStrategySchema.safeParse(raw.trim());
      if (!parsed.success) {
        throw new DomainError(
          ERROR_CODES.VALIDATION_ERROR,
          'Header x-lock-strategy không hợp lệ',
          400,
          { value: raw.trim() },
        );
      }
      strategy = parsed.data;
    }

    reqCtx.lockStrategy = strategy;
    return strategy;
  },
);
