import { EventEmitter } from 'node:events';
import { ERROR_CODES, PUBSUB_CHANNELS } from '@ticketbox/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TicketboxRequestContext } from '../../../common/context/request-context.js';
import { DomainError } from '../../../common/errors/domain.error.js';
import type { RedisService } from '../../../common/redis/redis.service.js';
import { SeatMapStreamHub } from './seat-map-stream.hub.js';

class MockSubscriber extends EventEmitter {
  status = 'wait';
  connect = vi.fn(async () => {
    this.status = 'ready';
  });
  subscribe = vi.fn(async () => 1);
  unsubscribe = vi.fn(async () => 0);
  quit = vi.fn(async () => 'OK');
  disconnect = vi.fn();
}

function createMockConnection() {
  const rawReq = new EventEmitter();
  const written: string[] = [];
  const rawReply = {
    writableEnded: false,
    writeHead: vi.fn(),
    write: vi.fn((chunk: string) => {
      written.push(chunk);
      return true;
    }),
    end: vi.fn(() => {
      rawReply.writableEnded = true;
    }),
  };

  const request = { raw: rawReq } as unknown as FastifyRequest;
  const reply = {
    hijack: vi.fn(),
    raw: rawReply,
  } as unknown as FastifyReply;
  const ctx: TicketboxRequestContext = {
    requestId: 'req-sse',
    instanceId: 'api-1',
    startedAtMs: Date.now(),
  };

  return { rawReq, rawReply, written, request, reply, ctx };
}

describe('SeatMapStreamHub (unit)', () => {
  const originalMax = process.env.SSE_MAX_CONNECTIONS;

  afterEach(() => {
    if (originalMax === undefined) {
      delete process.env.SSE_MAX_CONNECTIONS;
    } else {
      process.env.SSE_MAX_CONNECTIONS = originalMax;
    }
  });

  it('uses a single reference-counted Redis subscriber, forwards Pub/Sub frames, and unsubscribes on last close', async () => {
    const sub = new MockSubscriber();
    const redisService = {
      createSubscriber: vi.fn(() => sub),
    } as unknown as RedisService;

    const hub = new SeatMapStreamHub(redisService);
    const eventId = '11111111-1111-4111-8111-111111111111';
    const channel = PUBSUB_CHANNELS.seatChanges(eventId);

    const c1 = createMockConnection();
    const c2 = createMockConnection();

    await hub.subscribeClient(eventId, c1.request, c1.reply, c1.ctx);
    await hub.subscribeClient(eventId, c2.request, c2.reply, c2.ctx);

    expect(redisService.createSubscriber).toHaveBeenCalledTimes(1);
    expect(sub.subscribe).toHaveBeenCalledTimes(1);
    expect(sub.subscribe).toHaveBeenCalledWith(channel);
    expect(c1.reply.hijack).toHaveBeenCalledTimes(1);
    expect(c1.rawReply.writeHead).toHaveBeenCalledWith(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'x-request-id': 'req-sse',
      'x-upstream-instance': 'api-1',
      'x-data-source': 'cache',
    });
    expect(hub.activeConnectionCount).toBe(2);

    sub.emit(
      'message',
      channel,
      JSON.stringify({
        event: 'seat.changed',
        version: 4,
        data: {
          version: 4,
          eventId,
          changes: [{ eventSeatId: 12, status: 'held' }],
        },
      }),
    );

    const expectedFrame =
      `event: seat.changed\n` +
      `data: {"version":4,"eventId":"${eventId}","changes":[{"eventSeatId":12,"status":"held"}]}\n\n`;
    expect(c1.written).toContain(expectedFrame);
    expect(c2.written).toContain(expectedFrame);

    // First client closes -> channel remains subscribed
    c1.rawReq.emit('close');
    expect(hub.activeConnectionCount).toBe(1);
    expect(sub.unsubscribe).not.toHaveBeenCalled();

    // Last client closes -> channel unsubscribed
    c2.rawReq.emit('close');
    expect(hub.activeConnectionCount).toBe(0);
    expect(sub.unsubscribe).toHaveBeenCalledWith(channel);

    await hub.onModuleDestroy();
  });

  it('rejects connections over max capacity with 503 SERVICE_BUSY before hijacking', async () => {
    process.env.SSE_MAX_CONNECTIONS = '1';
    const sub = new MockSubscriber();
    const redisService = {
      createSubscriber: vi.fn(() => sub),
    } as unknown as RedisService;

    const hub = new SeatMapStreamHub(redisService);
    const eventId = '11111111-1111-4111-8111-111111111111';
    const c1 = createMockConnection();
    const c2 = createMockConnection();

    await hub.subscribeClient(eventId, c1.request, c1.reply, c1.ctx);

    await expect(hub.subscribeClient(eventId, c2.request, c2.reply, c2.ctx)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === ERROR_CODES.SERVICE_BUSY &&
        err.headers?.['Retry-After'] === '5',
    );
    expect(c2.reply.hijack).not.toHaveBeenCalled();

    await hub.onModuleDestroy();
  });
});
