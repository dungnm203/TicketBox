import { describe, expect, it, vi } from 'vitest';
import { RedisService } from '../redis/redis.service.js';
import { QueueService } from './queue.service.js';

describe('QueueService (unit)', () => {
  it('closes cleanly in onModuleDestroy even if Redis was never connected', async () => {
    const redisService = new RedisService();
    const queueService = new QueueService(redisService);

    await expect(queueService.onModuleDestroy()).resolves.toBeUndefined();
    await expect(redisService.onModuleDestroy()).resolves.toBeUndefined();
  });

  it('fails fast when BullMQ connection times out', async () => {
    process.env.REDIS_COMMAND_TIMEOUT_MS = '30';
    const redisService = new RedisService();
    const queueService = new QueueService(redisService);

    const internalConn = (
      queueService as unknown as {
        bullMqConnection: { connect: () => Promise<void>; disconnect: () => void };
      }
    ).bullMqConnection;
    vi.spyOn(internalConn, 'connect').mockImplementation(
      () => new Promise(() => undefined), // never resolves
    );
    vi.spyOn(internalConn, 'disconnect').mockImplementation(() => undefined);

    await expect(
      queueService.enqueuePaymentProcess({
        webhookEventId: '1',
        provider: 'mock',
        providerEventId: 'evt:1',
      }),
    ).rejects.toThrow(/timed out/i);

    delete process.env.REDIS_COMMAND_TIMEOUT_MS;
    await queueService.onModuleDestroy();
    await redisService.onModuleDestroy();
  });
});
