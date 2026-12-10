import { ERROR_CODES, REDIS_KEYS } from '@ticketbox/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import type { RedisService } from '../../../common/redis/redis.service.js';
import { WaitingRoomService } from './waiting-room.service.js';

function createMockRedis() {
  const zsets = new Map<string, string[]>();
  const kv = new Map<string, string>();
  let failRedis = false;

  const client = {
    zadd: vi.fn(async (key: string, _nx: string, _score: number, member: string) => {
      if (failRedis) throw new Error('Redis timeout');
      const list = zsets.get(key) ?? [];
      if (!list.includes(member)) {
        list.push(member);
        zsets.set(key, list);
        return 1;
      }
      return 0;
    }),
    zrank: vi.fn(async (key: string, member: string) => {
      if (failRedis) throw new Error('Redis timeout');
      const list = zsets.get(key) ?? [];
      const idx = list.indexOf(member);
      return idx >= 0 ? idx : null;
    }),
    zrem: vi.fn(async (key: string, member: string) => {
      if (failRedis) throw new Error('Redis timeout');
      const list = zsets.get(key) ?? [];
      const next = list.filter((m) => m !== member);
      zsets.set(key, next);
      return list.length - next.length;
    }),
    set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
      if (failRedis) throw new Error('Redis timeout');
      if (args.includes('NX') && kv.has(key)) {
        return null;
      }
      kv.set(key, value);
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
    zsets,
    kv,
    client,
    redisService,
    setFailRedis: (flag: boolean) => {
      failRedis = flag;
    },
  };
}

describe('WaitingRoomService (unit)', () => {
  const eventId = '11111111-1111-4111-8111-111111111111';
  const originalJwtSecret = process.env.JWT_SECRET;
  const originalWrSecret = process.env.WR_JWT_SECRET;
  const originalWindow = process.env.WR_ADMIT_WINDOW;

  beforeEach(() => {
    process.env.JWT_SECRET = 'waiting-room-test-secret-key-at-least-32-chars';
    delete process.env.WR_JWT_SECRET;
    delete process.env.WR_ADMIT_WINDOW;
  });

  afterEach(() => {
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;

    if (originalWrSecret === undefined) delete process.env.WR_JWT_SECRET;
    else process.env.WR_JWT_SECRET = originalWrSecret;

    if (originalWindow === undefined) delete process.env.WR_ADMIT_WINDOW;
    else process.env.WR_ADMIT_WINDOW = originalWindow;
  });

  it('joins queue with ZADD NX + ZRANK and calculates estimated wait time', async () => {
    process.env.WR_ADMIT_WINDOW = '10';
    const { redisService, client } = createMockRedis();
    const metrics = new MetricsService();
    const service = new WaitingRoomService(redisService, metrics);

    const res1 = await service.joinQueue(eventId, 101n);
    const res2 = await service.joinQueue(eventId, 102n);

    expect(client.zadd).toHaveBeenCalledWith(
      REDIS_KEYS.waitingRoomQueue(eventId),
      'NX',
      expect.any(Number),
      '101',
    );
    expect(res1).toEqual({ position: 1, estimatedWaitSeconds: 1 });
    expect(res2).toEqual({ position: 2, estimatedWaitSeconds: 1 });
  });

  it('returns waiting position=null without inserting or admitting when GET status is called before join', async () => {
    const { redisService, client } = createMockRedis();
    const metrics = new MetricsService();
    const service = new WaitingRoomService(redisService, metrics);

    const status = await service.getStatus(eventId, 999n);
    expect(status).toEqual({ status: 'waiting', position: null });
    expect(client.zadd).not.toHaveBeenCalled();
    expect(client.zrem).not.toHaveBeenCalled();
  });

  it('returns waiting position when rank >= WR_ADMIT_WINDOW and admits with single-use JWT when rank < window', async () => {
    process.env.WR_ADMIT_WINDOW = '1';
    const { redisService, client } = createMockRedis();
    const metrics = new MetricsService();
    const service = new WaitingRoomService(redisService, metrics);

    await service.joinQueue(eventId, 101n);
    await service.joinQueue(eventId, 102n);

    // User 102 at rank 1 >= window 1 -> still waiting
    const waiting = await service.getStatus(eventId, 102n);
    expect(waiting).toEqual({ status: 'waiting', position: 2 });

    // User 101 at rank 0 < window 1 -> admitted + ZREM + valid single-use JWT
    const admitted = await service.getStatus(eventId, 101n);
    expect(admitted.status).toBe('admitted');
    if (admitted.status !== 'admitted') {
      expect.unreachable('Expected admitted response');
    }
    expect(client.zrem).toHaveBeenCalledWith(REDIS_KEYS.waitingRoomQueue(eventId), '101');

    // First consumption succeeds
    await service.verifyAndConsumeAdmissionToken(admitted.admissionToken, 101n, eventId);

    // Replay with same single-use token -> 403 ADMISSION_REQUIRED
    await expect(
      service.verifyAndConsumeAdmissionToken(admitted.admissionToken, 101n, eventId),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 403 &&
        err.code === ERROR_CODES.ADMISSION_REQUIRED,
    );

    // Wrong user or wrong event -> 403 ADMISSION_REQUIRED
    const admitted2 = await service.getStatus(eventId, 102n);
    if (admitted2.status !== 'admitted') {
      expect.unreachable('Expected admitted2 response');
    }
    await expect(
      service.verifyAndConsumeAdmissionToken(admitted2.admissionToken, 999n, eventId),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 403 &&
        err.code === ERROR_CODES.ADMISSION_REQUIRED,
    );
    await expect(
      service.verifyAndConsumeAdmissionToken(
        admitted2.admissionToken,
        102n,
        '22222222-2222-4222-8222-222222222222',
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 403 &&
        err.code === ERROR_CODES.ADMISSION_REQUIRED,
    );
  });

  it('degrades gracefully when Redis is unavailable on join, status, and JTI consumption while still enforcing JWT validity', async () => {
    const { redisService, setFailRedis } = createMockRedis();
    const metrics = new MetricsService();
    const service = new WaitingRoomService(redisService, metrics);

    await service.joinQueue(eventId, 55n);
    const admitted = await service.getStatus(eventId, 55n);
    if (admitted.status !== 'admitted') {
      expect.unreachable('Expected admitted');
    }

    setFailRedis(true);

    const joinFallback = await service.joinQueue(eventId, 56n);
    expect(joinFallback).toEqual({ position: 1, estimatedWaitSeconds: 0, degraded: true });

    const statusFallback = await service.getStatus(eventId, 56n);
    expect(statusFallback).toEqual({ status: 'waiting', position: null, degraded: true });

    // Valid JWT passes with CP fallback counter when Redis JTI SET NX is unavailable
    await expect(
      service.verifyAndConsumeAdmissionToken(admitted.admissionToken, 55n, eventId),
    ).resolves.toBeUndefined();

    // Missing or invalid JWT STILL fails closed with 403 even when Redis is down
    await expect(
      service.verifyAndConsumeAdmissionToken('invalid.jwt.token', 55n, eventId),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 403 &&
        err.code === ERROR_CODES.ADMISSION_REQUIRED,
    );

    const metricsText = await metrics.getMetricsText();
    expect(metricsText).toContain('redis_fallback_total{path="ap",reason="waiting_room_join_fallback"} 1');
    expect(metricsText).toContain('redis_fallback_total{path="ap",reason="waiting_room_status_fallback"} 1');
    expect(metricsText).toContain('redis_fallback_total{path="cp",reason="waiting_room_jti_fallback"} 1');
  });
});
