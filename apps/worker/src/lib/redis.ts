import { Redis, type RedisOptions } from 'ioredis';
import { workerLogger } from './logger.js';

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getRedisUrl(): string {
  return process.env.REDIS_URL ?? 'redis://localhost:6379';
}

export function createWorkerRedisClient(url: string = getRedisUrl()): Redis {
  const options: RedisOptions = {
    lazyConnect: true,
    connectTimeout: parsePositiveInt(process.env.REDIS_CONNECT_TIMEOUT_MS, 500),
    commandTimeout: parsePositiveInt(process.env.REDIS_COMMAND_TIMEOUT_MS, 1000),
    maxRetriesPerRequest: 1,
    enableOfflineQueue: true,
    retryStrategy: (times: number) => Math.min(times * 100, 2000),
  };

  const client = new Redis(url, options);
  client.on('error', (err: Error) => {
    workerLogger.warn({ err: err.message }, 'Worker Redis client error');
  });
  return client;
}

export async function ensureWorkerRedisConnected(client: Redis): Promise<Redis> {
  if (client.status === 'wait') {
    await client.connect();
  }
  return client;
}

/**
 * Kết nối Redis riêng cho BullMQ Worker/Queue:
 * - maxRetriesPerRequest: null (yêu cầu bắt buộc của BullMQ v5)
 * - enableReadyCheck: false
 * - KHÔNG đặt commandTimeout ngắn vì BullMQ Worker dùng lệnh blocking (BZPOPMIN/BRPOPLPUSH)
 */
export function createBullMqConnection(url: string = getRedisUrl()): Redis {
  const options: RedisOptions = {
    lazyConnect: true,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    connectTimeout: parsePositiveInt(process.env.REDIS_BULLMQ_CONNECT_TIMEOUT_MS, 2000),
    retryStrategy: (times: number) => Math.min(times * 200, 3000),
  };

  const client = new Redis(url, options);
  client.on('error', (err: Error) => {
    workerLogger.warn({ err: err.message }, 'BullMQ Redis connection error');
  });
  return client;
}
