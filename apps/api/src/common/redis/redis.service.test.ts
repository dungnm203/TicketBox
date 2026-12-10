import { describe, expect, it, vi } from 'vitest';
import { RedisService } from './redis.service.js';

describe('RedisService (unit)', () => {
  it('shares a single inflight connectPromise on concurrent ensureConnected() calls and closes cleanly', async () => {
    const service = new RedisService();
    const client = service.getClient();

    let statusValue = 'wait';
    Object.defineProperty(client, 'status', {
      configurable: true,
      get: () => statusValue,
    });

    const connectSpy = vi.spyOn(client, 'connect').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      statusValue = 'ready';
    });
    const pingSpy = vi.spyOn(client, 'ping').mockResolvedValue('PONG');
    const quitSpy = vi.spyOn(client, 'quit').mockImplementation(async () => {
      statusValue = 'end';
      return 'OK';
    });

    const [c1, c2] = await Promise.all([service.ensureConnected(), service.ensureConnected()]);
    expect(c1).toBe(client);
    expect(c2).toBe(client);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    await expect(service.isHealthy()).resolves.toBe(true);
    expect(pingSpy).toHaveBeenCalledTimes(1);

    await service.onModuleDestroy();
    expect(quitSpy).toHaveBeenCalledTimes(1);
  });

  it('returns false from ping/isHealthy when connect fails and destroys cleanly when never connected', async () => {
    const service = new RedisService();
    const client = service.getClient();

    vi.spyOn(client, 'connect').mockRejectedValue(new Error('ECONNREFUSED'));
    const disconnectSpy = vi.spyOn(client, 'disconnect').mockImplementation(() => undefined);

    await expect(service.isHealthy()).resolves.toBe(false);
    await expect(service.onModuleDestroy()).resolves.toBeUndefined();
    expect(disconnectSpy).toHaveBeenCalled();
  });
});
