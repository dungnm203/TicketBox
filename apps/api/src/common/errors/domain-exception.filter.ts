import {
  Catch,
  HttpException,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { ERROR_CODES, type ErrorCode } from '@ticketbox/contracts';
import { CommitStatusUnknownError } from '@ticketbox/database';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { apiLogger } from '../context/logger.js';
import {
  applyDiagnosticHeaders,
  getOrInitRequestContext,
} from '../context/request-context.js';
import {
  DomainError,
  isPrimaryUnavailableError,
  isStatementTimeoutError,
} from './domain.error.js';

interface ErrorResponseBody {
  code: string;
  message: string;
  requestId: string;
  instanceId: string;
  details?: Record<string, unknown>;
}

function mapHttpStatusToErrorCode(status: number): ErrorCode {
  switch (status) {
    case 400:
      return ERROR_CODES.VALIDATION_ERROR;
    case 401:
      return ERROR_CODES.UNAUTHENTICATED;
    case 403:
      return ERROR_CODES.FORBIDDEN;
    case 404:
      return ERROR_CODES.NOT_FOUND;
    case 409:
      return ERROR_CODES.CONCURRENCY_CONFLICT;
    case 410:
      return ERROR_CODES.HOLD_EXPIRED;
    case 429:
      return ERROR_CODES.RATE_LIMITED;
    default:
      return ERROR_CODES.SERVICE_BUSY;
  }
}

function isFastifyBadRequestError(exception: unknown): exception is Error & { statusCode: number } {
  return (
    exception instanceof Error &&
    'statusCode' in exception &&
    (exception as { statusCode?: unknown }).statusCode === 400
  );
}

@Catch()
export class DomainExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    const ctx = getOrInitRequestContext(request);

    let status = 500;
    let code: string = 'INTERNAL_SERVER_ERROR';
    let message = 'Internal server error';
    let details: Record<string, unknown> | undefined;
    let headers: Record<string, string> | undefined;

    if (exception instanceof DomainError) {
      status = exception.status;
      code = exception.code;
      message = exception.message;
      details = exception.details;
      headers = exception.headers;
    } else if (exception instanceof CommitStatusUnknownError) {
      status = 503;
      code = ERROR_CODES.COMMIT_STATUS_UNKNOWN;
      message =
        'Trạng thái commit chưa được xác nhận trên standby; vui lòng thử lại với cùng Idempotency-Key';
      details = { reason: exception.reason };
      headers = { 'Retry-After': '2' };
    } else if (isStatementTimeoutError(exception)) {
      status = 503;
      code = ERROR_CODES.SERVICE_BUSY;
      message = 'Hệ thống đang quá tải, vui lòng thử lại sau';
      headers = { 'Retry-After': '1' };
    } else if (isPrimaryUnavailableError(exception)) {
      status = 503;
      code = ERROR_CODES.PRIMARY_UNAVAILABLE;
      message = 'Không thể kết nối tới cơ sở dữ liệu chính';
      headers = { 'Retry-After': '2' };
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = mapHttpStatusToErrorCode(status);
      message = status === 404 ? 'Không tìm thấy tài nguyên yêu cầu' : exception.message;
    } else if (isFastifyBadRequestError(exception)) {
      status = 400;
      code = ERROR_CODES.VALIDATION_ERROR;
      message = 'Dữ liệu JSON không hợp lệ';
    } else {
      apiLogger.error(
        {
          requestId: ctx.requestId,
          instanceId: ctx.instanceId,
          route: request.url,
          method: request.method,
          strategy: ctx.lockStrategy,
          err: exception,
        },
        'Unhandled API exception',
      );
    }

    applyDiagnosticHeaders(reply, ctx, headers);

    const body: ErrorResponseBody = {
      code,
      message,
      requestId: ctx.requestId,
      instanceId: ctx.instanceId,
      ...(details !== undefined ? { details } : {}),
    };

    void reply.code(status).send(body);
  }
}
