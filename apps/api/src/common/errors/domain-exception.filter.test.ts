import type { ArgumentsHost } from '@nestjs/common';
import { NotFoundException } from '@nestjs/common';
import { ERROR_CODES } from '@ticketbox/contracts';
import { CommitStatusUnknownError } from '@ticketbox/database';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { getOrInitRequestContext } from '../context/request-context.js';
import { DomainExceptionFilter } from './domain-exception.filter.js';
import { DomainError } from './domain.error.js';

function createMockHost(headers: Record<string, string> = {}) {
  const responseHeaders: Record<string, string> = {};
  let statusCode = 200;
  let sentBody: unknown;

  const request = {
    headers,
    url: '/api/v1/orders',
    method: 'POST',
  } as unknown as FastifyRequest;

  const reply = {
    header: vi.fn((key: string, value: string) => {
      responseHeaders[key.toLowerCase()] = value;
      return reply;
    }),
    code: vi.fn((code: number) => {
      statusCode = code;
      return reply;
    }),
    send: vi.fn((body: unknown) => {
      sentBody = body;
      return reply;
    }),
  } as unknown as FastifyReply;

  const host = {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => reply,
    }),
  } as unknown as ArgumentsHost;

  return {
    request,
    host,
    getResult: () => ({ statusCode, body: sentBody, headers: responseHeaders }),
  };
}

describe('DomainExceptionFilter', () => {
  const filter = new DomainExceptionFilter();

  it('formats DomainError with requestId, instanceId, details, and custom headers', () => {
    const { host, getResult } = createMockHost({ 'x-request-id': 'req-123' });

    filter.catch(
      new DomainError(
        ERROR_CODES.IDEMPOTENCY_REQUEST_IN_PROGRESS,
        'Đang xử lý',
        409,
        { scope: 'order.create' },
        { 'Retry-After': '1' },
      ),
      host,
    );

    const res = getResult();
    expect(res.statusCode).toBe(409);
    expect(res.headers['x-request-id']).toBe('req-123');
    expect(res.headers['x-upstream-instance']).toBeTruthy();
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body).toMatchObject({
      code: ERROR_CODES.IDEMPOTENCY_REQUEST_IN_PROGRESS,
      message: 'Đang xử lý',
      requestId: 'req-123',
      details: { scope: 'order.create' },
    });
  });

  it('maps CommitStatusUnknownError to 503 COMMIT_STATUS_UNKNOWN with Retry-After: 2', () => {
    const { host, getResult } = createMockHost();

    filter.catch(
      new CommitStatusUnknownError('sync_wait_canceled', 'canceling wait for sync replication'),
      host,
    );

    const res = getResult();
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('2');
    expect(res.body).toMatchObject({
      code: ERROR_CODES.COMMIT_STATUS_UNKNOWN,
      details: { reason: 'sync_wait_canceled' },
    });
  });

  it('maps PG 57014 statement timeout to 503 SERVICE_BUSY and connection failures to 503 PRIMARY_UNAVAILABLE', () => {
    const { host: h1, getResult: r1 } = createMockHost();
    filter.catch(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }), h1);
    expect(r1().statusCode).toBe(503);
    expect(r1().body).toMatchObject({ code: ERROR_CODES.SERVICE_BUSY });

    const { host: h2, getResult: r2 } = createMockHost();
    filter.catch(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), h2);
    expect(r2().statusCode).toBe(503);
    expect(r2().body).toMatchObject({ code: ERROR_CODES.PRIMARY_UNAVAILABLE });
  });

  it('never leaks raw SQL or stack traces on unexpected errors and preserves Idempotent-Replayed header', () => {
    const { request, host, getResult } = createMockHost();
    const ctx = getOrInitRequestContext(request);
    ctx.idempotentReplayed = true;

    filter.catch(new Error('SELECT secret_column FROM private_table failed'), host);

    const res = getResult();
    expect(res.statusCode).toBe(500);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(JSON.stringify(res.body)).not.toContain('secret_column');
    expect(JSON.stringify(res.body)).not.toContain('SELECT');
  });

  it('maps NestJS NotFoundException to 404 NOT_FOUND', () => {
    const { host, getResult } = createMockHost();
    filter.catch(new NotFoundException('Cannot GET /api/v1/unknown'), host);
    expect(getResult().statusCode).toBe(404);
    expect(getResult().body).toMatchObject({ code: ERROR_CODES.NOT_FOUND });
  });
});
