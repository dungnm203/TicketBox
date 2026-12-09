import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  getOrInitRequestContext,
  type TicketboxRequestContext,
} from '../context/request-context.js';

export const ReqContext = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): TicketboxRequestContext => {
    const request = ctx.switchToHttp().getRequest<FastifyRequest>();
    return getOrInitRequestContext(request);
  },
);
