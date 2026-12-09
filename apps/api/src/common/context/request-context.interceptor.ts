import {
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { tap, type Observable } from 'rxjs';
import { apiLogger } from './logger.js';
import {
  applyDiagnosticHeaders,
  DATA_SOURCE_METADATA_KEY,
  getOrInitRequestContext,
  type DataSourceKind,
} from './request-context.js';

@Injectable()
export class RequestContextInterceptor implements NestInterceptor {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    const ctx = getOrInitRequestContext(request);

    const metadataSource = this.reflector.getAllAndOverride<DataSourceKind | undefined>(
      DATA_SOURCE_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (metadataSource && !ctx.dataSource) {
      ctx.dataSource = metadataSource;
    }

    return next.handle().pipe(
      tap(() => {
        if (ctx.overrideStatusCode !== undefined) {
          reply.code(ctx.overrideStatusCode);
        }
        applyDiagnosticHeaders(reply, ctx);
        apiLogger.info({
          requestId: ctx.requestId,
          instanceId: ctx.instanceId,
          method: request.method,
          route: request.url,
          statusCode: reply.statusCode,
          durationMs: Date.now() - ctx.startedAtMs,
          strategy: ctx.lockStrategy,
          dataSource: ctx.dataSource,
        });
      }),
    );
  }
}
