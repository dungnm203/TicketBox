import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Redis, type RedisOptions } from 'ioredis';
import { apiLogger } from '../context/logger.js';

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly redisUrl: string;
  private readonly client: Redis;
  private readonly subscribers = new Set<Redis>();
  private connectPromise: Promise<void> | undefined;

  constructor() {
    this.redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
    const options: RedisOptions = {
      lazyConnect: true,
      connectTimeout: parsePositiveInt(process.env.REDIS_CONNECT_TIMEOUT_MS, 500),
      commandTimeout: parsePositiveInt(process.env.REDIS_COMMAND_TIMEOUT_MS, 200),
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      retryStrategy: (times: number) => Math.min(times * 100, 1000),
    };

    this.client = new Redis(this.redisUrl, options);
    this.client.on('error', (error: Error) => {
      apiLogger.warn({ err: error.message }, 'Redis client error');
    });
  }

  getRedisUrl(): string {
    return this.redisUrl;
  }

  getClient(): Redis {
    return this.client;
  }

  async ensureConnected(): Promise<Redis> {
    if (this.connectPromise) {
      await this.connectPromise;
      return this.client;
    }

    if (this.client.status === 'wait') {
      this.connectPromise = (async () => {
        try {
          await this.client.connect();
        } finally {
          this.connectPromise = undefined;
        }
      })();
      await this.connectPromise;
    }

    return this.client;
  }

  createSubscriber(): Redis {
    const subscriber = new Redis(this.redisUrl, {
      lazyConnect: true,
      connectTimeout: parsePositiveInt(process.env.REDIS_CONNECT_TIMEOUT_MS, 500),
      enableOfflineQueue: true,
      retryStrategy: (times: number) => Math.min(times * 100, 1000),
    });

    subscriber.on('error', (error: Error) => {
      apiLogger.warn({ err: error.message }, 'Redis subscriber error');
    });

    this.subscribers.add(subscriber);
    return subscriber;
  }

  async ping(): Promise<boolean> {
    try {
      const client = await this.ensureConnected();
      const result = await client.ping();
      return result === 'PONG';
    } catch {
      return false;
    }
  }

  async isHealthy(): Promise<boolean> {
    return this.ping();
  }

  async onModuleDestroy(): Promise<void> {
    const subs = Array.from(this.subscribers);
    this.subscribers.clear();
    await Promise.all([this.closeClient(this.client), ...subs.map((sub) => this.closeClient(sub))]);
  }

  private async closeClient(client: Redis): Promise<void> {
    if (client.status === 'wait' || client.status === 'end') {
      client.disconnect(false);
      return;
    }
    try {
      await client.quit();
    } catch {
      client.disconnect(false);
    }
  }
}
