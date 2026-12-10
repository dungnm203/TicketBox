import {
  HttpException,
  Inject,
  Injectable,
  Optional,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CommitStatusUnknownError } from '@ticketbox/database';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { catchError, tap, throwError, type Observable } from 'rxjs';
import {
  DomainError,
  isPrimaryUnavailableError,
  isStatementTimeoutError,
} from '../errors/domain.error.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { apiLogger } from './logger.js';
import {
  applyDiagnosticHeaders,
  DATA_SOURCE_METADATA_KEY,
  getOrInitRequestContext,
  type DataSourceKind,
} from './request-context.js';

function resolveErrorStatusCode(error: unknown): number {
  if (error instanceof DomainError) {
    return error.status;
  }
  if (error instanceof CommitStatusUnknownError) {
    return 503;
  }
  if (isStatementTimeoutError(error) || isPrimaryUnavailableError(error)) {
    return 503;
  }
  if (error instanceof HttpException) {
    return error.getStatus();
  }
  if (
    error instanceof Error &&
    'statusCode' in error &&
    typeof (error as { statusCode?: unknown }).statusCode === 'number'
  ) {
    return (error as { statusCode: number }).statusCode;
  }
  return 500;
}

@Injectable()
export class RequestContextInterceptor implements NestInterceptor {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Optional() @Inject(MetricsService) private readonly metricsService?: MetricsService,
  ) {}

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

    const routeLabel = request.routeOptions?.url ?? request.url.split('?')[0] ?? request.url;

    return next.handle().pipe(
      tap(() => {
        if (!reply.sent && !reply.raw.headersSent) {
          if (ctx.overrideStatusCode !== undefined) {
            reply.code(ctx.overrideStatusCode);
          }
          applyDiagnosticHeaders(reply, ctx);
        }

        const durationMs = Date.now() - ctx.startedAtMs;
        this.metricsService?.observeHttpRequest(
          request.method,
          routeLabel,
          reply.statusCode,
          ctx.instanceId,
          durationMs / 1000,
        );

        apiLogger.info({
          requestId: ctx.requestId,
          instanceId: ctx.instanceId,
          method: request.method,
          route: request.url,
          statusCode: reply.statusCode,
          durationMs,
          strategy: ctx.lockStrategy,
          dataSource: ctx.dataSource,
        });
      }),
      catchError((error: unknown) => {
        const statusCode = resolveErrorStatusCode(error);
        const durationMs = Date.now() - ctx.startedAtMs;
        this.metricsService?.observeHttpRequest(
          request.method,
          routeLabel,
          statusCode,
          ctx.instanceId,
          durationMs / 1000,
        );
        return throwError(() => error);
      }),
    );
  }
}
