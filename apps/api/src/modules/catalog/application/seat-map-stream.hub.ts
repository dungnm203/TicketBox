import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ERROR_CODES, PUBSUB_CHANNELS, type SeatMapPubSubMessage } from '@ticketbox/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { apiLogger } from '../../../common/context/logger.js';
import type { TicketboxRequestContext } from '../../../common/context/request-context.js';
import { DomainError } from '../../../common/errors/domain.error.js';
import { RedisService } from '../../../common/redis/redis.service.js';

export const DEFAULT_MAX_SSE_CONNECTIONS = 500;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;

interface SseClientEntry {
  id: string;
  channel: string;
  reply: FastifyReply;
  heartbeatTimer: NodeJS.Timeout;
  cleanup: () => void;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isValidPubSubMessage(value: unknown): value is SeatMapPubSubMessage {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const event = record['event'];
  const data = record['data'];
  return (
    (event === 'seat.changed' || event === 'tier.changed') &&
    typeof data === 'object' &&
    data !== null
  );
}

@Injectable()
export class SeatMapStreamHub implements OnModuleDestroy {
  private readonly maxConnections: number;
  private readonly heartbeatIntervalMs: number;
  private readonly channels = new Map<string, Set<SseClientEntry>>();
  private subscriber: Redis | undefined;
  private totalConnections = 0;

  constructor(@Inject(RedisService) private readonly redisService: RedisService) {
    this.maxConnections = parsePositiveInt(
      process.env.SSE_MAX_CONNECTIONS,
      DEFAULT_MAX_SSE_CONNECTIONS,
    );
    this.heartbeatIntervalMs = parsePositiveInt(
      process.env.SSE_HEARTBEAT_INTERVAL_MS,
      DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
  }

  get activeConnectionCount(): number {
    return this.totalConnections;
  }

  get activeChannelCount(): number {
    return this.channels.size;
  }

  async subscribeClient(
    eventPublicId: string,
    request: FastifyRequest,
    reply: FastifyReply,
    ctx: TicketboxRequestContext,
  ): Promise<void> {
    if (this.totalConnections >= this.maxConnections) {
      throw new DomainError(
        ERROR_CODES.SERVICE_BUSY,
        'Số lượng kết nối SSE đã đạt giới hạn trên instance này',
        503,
        undefined,
        { 'Retry-After': '5' },
      );
    }

    const channel = PUBSUB_CHANNELS.seatChanges(eventPublicId);
    await this.ensureChannelSubscribed(channel);

    ctx.dataSource = 'cache';
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'x-request-id': ctx.requestId,
      'x-upstream-instance': ctx.instanceId,
      'x-data-source': 'cache',
    });
    reply.raw.write(': connected\n\n');

    let closed = false;
    const clientId = randomUUID();

    let clients = this.channels.get(channel);
    if (!clients) {
      clients = new Set<SseClientEntry>();
      this.channels.set(channel, clients);
    }

    const entry: SseClientEntry = {
      id: clientId,
      channel,
      reply,
      heartbeatTimer: setInterval(() => {
        if (closed || reply.raw.writableEnded) {
          entry.cleanup();
          return;
        }
        try {
          reply.raw.write(': heartbeat\n\n');
        } catch {
          entry.cleanup();
        }
      }, this.heartbeatIntervalMs),
      cleanup: () => {
        if (closed) {
          return;
        }
        closed = true;
        clearInterval(entry.heartbeatTimer);

        const channelClients = this.channels.get(channel);
        if (channelClients && channelClients.delete(entry)) {
          this.totalConnections = Math.max(0, this.totalConnections - 1);
          if (channelClients.size === 0) {
            this.channels.delete(channel);
            void this.unsubscribeChannel(channel);
          }
        }

        if (!reply.raw.writableEnded) {
          try {
            reply.raw.end();
          } catch {
            // Ignore write stream errors during teardown
          }
        }
      },
    };

    entry.heartbeatTimer.unref?.();
    clients.add(entry);
    this.totalConnections += 1;

    request.raw.on('close', entry.cleanup);
    request.raw.on('error', entry.cleanup);
  }

  private getOrCreateSubscriber(): Redis {
    if (!this.subscriber) {
      const sub = this.redisService.createSubscriber();
      sub.on('message', (channel: string, rawPayload: string) => {
        this.handleRedisMessage(channel, rawPayload);
      });
      sub.on('ready', () => {
        const activeChannels = Array.from(this.channels.keys());
        if (activeChannels.length > 0) {
          void sub.subscribe(...activeChannels).catch((err: unknown) => {
            apiLogger.warn(
              { err: err instanceof Error ? err.message : String(err) },
              'Failed to resubscribe SSE channels on Redis ready',
            );
          });
        }
      });
      this.subscriber = sub;
    }
    return this.subscriber;
  }

  private async ensureChannelSubscribed(channel: string): Promise<void> {
    const existing = this.channels.get(channel);
    if (existing && existing.size > 0) {
      return;
    }

    const sub = this.getOrCreateSubscriber();
    try {
      if (sub.status === 'wait') {
        await sub.connect();
      }
      await sub.subscribe(channel);
    } catch (error) {
      apiLogger.warn(
        {
          channel,
          err: error instanceof Error ? error.message : String(error),
        },
        'Failed to subscribe Redis Pub/Sub channel for SSE stream; stream stays open in degraded mode',
      );
    }
  }

  private async unsubscribeChannel(channel: string): Promise<void> {
    if (!this.subscriber || this.subscriber.status === 'wait' || this.subscriber.status === 'end') {
      return;
    }
    try {
      await this.subscriber.unsubscribe(channel);
    } catch (error) {
      apiLogger.warn(
        {
          channel,
          err: error instanceof Error ? error.message : String(error),
        },
        'Failed to unsubscribe Redis Pub/Sub channel',
      );
    }
  }

  private handleRedisMessage(channel: string, rawPayload: string): void {
    const clients = this.channels.get(channel);
    if (!clients || clients.size === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPayload);
    } catch {
      apiLogger.warn({ channel }, 'Ignoring malformed JSON payload on seat-changes channel');
      return;
    }

    if (!isValidPubSubMessage(parsed)) {
      apiLogger.warn({ channel }, 'Ignoring invalid Pub/Sub message shape on seat-changes channel');
      return;
    }

    const frame = `event: ${parsed.event}\ndata: ${JSON.stringify(parsed.data)}\n\n`;
    for (const client of Array.from(clients)) {
      if (client.reply.raw.writableEnded) {
        client.cleanup();
        continue;
      }
      try {
        client.reply.raw.write(frame);
      } catch {
        client.cleanup();
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    for (const clients of this.channels.values()) {
      for (const client of Array.from(clients)) {
        client.cleanup();
      }
    }
    this.channels.clear();
    this.totalConnections = 0;

    if (this.subscriber) {
      const sub = this.subscriber;
      this.subscriber = undefined;
      if (sub.status === 'wait' || sub.status === 'end') {
        sub.disconnect(false);
      } else {
        try {
          await sub.quit();
        } catch {
          sub.disconnect(false);
        }
      }
    }
  }
}
