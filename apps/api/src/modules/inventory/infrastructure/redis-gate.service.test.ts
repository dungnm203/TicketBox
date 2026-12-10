import { REDIS_KEYS } from '@ticketbox/contracts';
import { describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import type { RedisService } from '../../../common/redis/redis.service.js';
import { DECR_TIER_LUA_SCRIPT, RedisGateService } from './redis-gate.service.js';

function createGateRedisMock() {
  const kv = new Map<string, number>();
  let forceNoScript = false;
  let failRedis = false;

  const evalScript = (key: string, qtyRaw: string): number => {
    const val = kv.get(key);
    if (val === undefined) {
      return -2;
    }
    const qty = Number.parseInt(qtyRaw, 10);
    if (!Number.isFinite(qty) || qty <= 0) {
      return -2;
    }
    if (val < qty) {
      return -1;
    }
    const next = val - qty;
    kv.set(key, next);
    return next;
  };

  const client = {
    script: vi.fn(async () => {
      if (failRedis) throw new Error('Redis down');
      return 'sha1-decr-tier';
    }),
    evalsha: vi.fn(async (_sha: string, _numKeys: number, key: string, qty: string) => {
      if (failRedis) throw new Error('Redis down');
      if (forceNoScript) {
        throw new Error('NOSCRIPT No matching script. Please use EVAL.');
      }
      return evalScript(key, qty);
    }),
    eval: vi.fn(async (_script: string, _numKeys: number, key: string, qty: string) => {
      if (failRedis) throw new Error('Redis down');
      return evalScript(key, qty);
    }),
    incrby: vi.fn(async (key: string, qty: number) => {
      if (failRedis) throw new Error('Redis down');
      const next = (kv.get(key) ?? 0) + qty;
      kv.set(key, next);
      return next;
    }),
    set: vi.fn(async (key: string, value: string) => {
      if (failRedis) throw new Error('Redis down');
      kv.set(key, Number.parseInt(value, 10));
      return 'OK';
    }),
  };

  const redisService = {
    ensureConnected: vi.fn(async () => {
      if (failRedis) throw new Error('Redis connect timeout');
      return client;
    }),
  } as unknown as RedisService;

  return {
    kv,
    client,
    redisService,
    setForceNoScript: (val: boolean) => {
      forceNoScript = val;
    },
    setFailRedis: (val: boolean) => {
      failRedis = val;
    },
  };
}

describe('RedisGateService (unit)', () => {
  const eventId = '11111111-1111-4111-8111-111111111111';

  it('warms gate, loads Lua script, and atomically decrements multiple tiers in ascending order', async () => {
    const { kv, client, redisService } = createGateRedisMock();
    const metrics = new MetricsService();
    const service = new RedisGateService(redisService, metrics);

    await service.warmEventGate(eventId, [
      { ticketTierId: 2n, remaining: 5 },
      { ticketTierId: 1n, remaining: 10 },
    ]);

    expect(kv.get(REDIS_KEYS.tierGate(eventId, 1n))).toBe(10);
    expect(kv.get(REDIS_KEYS.tierGate(eventId, 2n))).toBe(5);

    const res = await service.acquireTiers(eventId, [
      { ticketTierId: 2n, quantity: 3 },
      { ticketTierId: 1n, quantity: 4 },
    ]);

    expect(res).toEqual({ status: 'acquired' });
    expect(client.script).toHaveBeenCalledWith('LOAD', DECR_TIER_LUA_SCRIPT);
    expect(kv.get(REDIS_KEYS.tierGate(eventId, 1n))).toBe(6);
    expect(kv.get(REDIS_KEYS.tierGate(eventId, 2n))).toBe(2);
  });

  it('falls back to EVAL when Redis returns NOSCRIPT on EVALSHA', async () => {
    const { kv, client, redisService, setForceNoScript } = createGateRedisMock();
    const metrics = new MetricsService();
    const service = new RedisGateService(redisService, metrics);

    await service.warmEventGate(eventId, [{ ticketTierId: 1n, remaining: 5 }]);
    setForceNoScript(true);

    const res = await service.acquireTiers(eventId, [{ ticketTierId: 1n, quantity: 2 }]);
    expect(res).toEqual({ status: 'acquired' });
    expect(client.eval).toHaveBeenCalledTimes(1);
    expect(kv.get(REDIS_KEYS.tierGate(eventId, 1n))).toBe(3);
  });

  it('compensates already acquired tiers when a subsequent tier is sold out', async () => {
    const { kv, redisService } = createGateRedisMock();
    const metrics = new MetricsService();
    const service = new RedisGateService(redisService, metrics);

    await service.warmEventGate(eventId, [
      { ticketTierId: 1n, remaining: 10 },
      { ticketTierId: 2n, remaining: 1 },
    ]);

    const res = await service.acquireTiers(eventId, [
      { ticketTierId: 1n, quantity: 3 },
      { ticketTierId: 2n, quantity: 2 },
    ]);

    expect(res).toEqual({ status: 'sold_out', ticketTierId: 2n });
    // Tier 1 must be rolled back to 10 via INCRBY
    expect(kv.get(REDIS_KEYS.tierGate(eventId, 1n))).toBe(10);
    expect(kv.get(REDIS_KEYS.tierGate(eventId, 2n))).toBe(1);
  });

  it('returns fallback gate_not_warmed when gate key is missing and compensates prior acquired tiers', async () => {
    const { kv, redisService } = createGateRedisMock();
    const metrics = new MetricsService();
    const service = new RedisGateService(redisService, metrics);

    await service.warmEventGate(eventId, [{ ticketTierId: 1n, remaining: 8 }]);

    const res = await service.acquireTiers(eventId, [
      { ticketTierId: 1n, quantity: 2 },
      { ticketTierId: 99n, quantity: 1 },
    ]);

    expect(res).toEqual({ status: 'fallback', reason: 'gate_not_warmed' });
    expect(kv.get(REDIS_KEYS.tierGate(eventId, 1n))).toBe(8);
  });

  it('records CP redis fallback metric and returns fallback when Redis errors or disconnects', async () => {
    const { redisService, setFailRedis } = createGateRedisMock();
    const metrics = new MetricsService();
    const service = new RedisGateService(redisService, metrics);

    setFailRedis(true);
    const res = await service.acquireTiers(eventId, [{ ticketTierId: 1n, quantity: 1 }]);

    expect(res).toEqual({ status: 'fallback', reason: 'redis_unavailable' });
    const metricsText = await metrics.getMetricsText();
    expect(metricsText).toContain('redis_fallback_total{path="cp",reason="redis_gate_error"} 1');
  });
});
