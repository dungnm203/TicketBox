import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { ERROR_CODES, IdempotencyKeySchema } from '@ticketbox/contracts';
import type { FastifyRequest } from 'fastify';
import { DomainError } from '../errors/domain.error.js';

export const IdempotencyKey = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const request = ctx.switchToHttp().getRequest<FastifyRequest>();
    const raw = request.headers['idempotency-key'];

    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new DomainError(
        ERROR_CODES.IDEMPOTENCY_KEY_REQUIRED,
        'Header Idempotency-Key là bắt buộc cho thao tác này',
        400,
      );
    }

    const parsed = IdempotencyKeySchema.safeParse(raw);
    if (!parsed.success) {
      throw new DomainError(
        ERROR_CODES.VALIDATION_ERROR,
        parsed.error.issues[0]?.message ?? 'Idempotency-Key không hợp lệ',
        400,
      );
    }

    return parsed.data;
  },
);
