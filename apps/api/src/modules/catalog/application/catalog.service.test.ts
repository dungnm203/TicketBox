import { ERROR_CODES, REDIS_KEYS } from '@ticketbox/contracts';
import type { FastifyReply } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TicketboxRequestContext } from '../../../common/context/request-context.js';
import { DomainError } from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import type { RedisService } from '../../../common/redis/redis.service.js';
import {
  CatalogService,
  type CatalogDbPort,
  type CatalogQueryablePool,
} from './catalog.service.js';

function createQueryPool(
  fn: (
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>,
): CatalogQueryablePool {
  return {
    query: vi.fn(fn) as unknown as CatalogQueryablePool['query'],
  };
}

function createContext(): TicketboxRequestContext {
  return {
    requestId: 'req-1',
    instanceId: 'api-1',
    startedAtMs: Date.now(),
  };
}

function createMockRedis() {
  const store = new Map<string, string>();
  const client = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => {
      store.delete(key);
      return 1;
    }),
    incr: vi.fn(async (key: string) => {
      const next = Number.parseInt(store.get(key) ?? '0', 10) + 1;
      store.set(key, String(next));
      return next;
    }),
  };

  const redisService = {
    ensureConnected: vi.fn(async () => client),
  } as unknown as RedisService;

  return { store, client, redisService };
}

describe('CatalogService (unit)', () => {
  const eventUuid = '11111111-1111-4111-8111-111111111111';
  let metrics: MetricsService;

  beforeEach(() => {
    metrics = new MetricsService();
    delete process.env.REPLICA_MAX_LAG_MS;
  });

  it('lists events from healthy replica with keyset pagination and updates replica lag gauge', async () => {
    const { redisService } = createMockRedis();
    const replicaPool = createQueryPool(async () => ({
      rows: [
        {
          event_id: '10',
          event_public_id: eventUuid,
          event_name: 'Concert A',
          event_starts_at: new Date('2026-10-01T12:00:00Z'),
          event_sale_starts_at: new Date('2026-09-01T12:00:00Z'),
          event_status: 'on_sale',
          event_max_tickets_per_user: 4,
          event_hold_ttl_seconds: 600,
          event_waiting_room_enabled: true,
          venue_id: '1',
          venue_name: 'My Dinh',
          venue_address: 'Ha Noi',
        },
        {
          event_id: '11',
          event_public_id: '22222222-2222-4222-8222-222222222222',
          event_name: 'Concert B',
          event_starts_at: new Date('2026-10-02T12:00:00Z'),
          event_sale_starts_at: new Date('2026-09-01T12:00:00Z'),
          event_status: 'on_sale',
          event_max_tickets_per_user: 2,
          event_hold_ttl_seconds: 300,
          event_waiting_room_enabled: false,
          venue_id: '1',
          venue_name: 'My Dinh',
          venue_address: 'Ha Noi',
        },
      ],
      rowCount: 2,
    }));
    const primaryPool: CatalogQueryablePool = { query: vi.fn() };
    const dbPort: CatalogDbPort = {
      getPrimaryPool: () => primaryPool,
      getReplicaPool: () => replicaPool,
      getReplicaLagMs: vi.fn(async () => 120),
    };

    const service = new CatalogService(redisService, metrics, dbPort);
    const ctx = createContext();
    const res = await service.listEvents({ cursor: undefined, limit: 1 }, ctx);

    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.eventId).toBe(eventUuid);
    expect(res.items[0]?.waitingRoomEnabled).toBe(true);
    expect(res.nextCursor).toBe('10');
    expect(ctx.dataSource).toBe('replica');
    expect(ctx.replicaLagMs).toBe(120);
    expect(primaryPool.query).not.toHaveBeenCalled();

    const metricsText = await metrics.getMetricsText();
    expect(metricsText).toContain('db_replica_lag_seconds 0.12');
  });

  it('falls back to primary when replica lag exceeds REPLICA_MAX_LAG_MS', async () => {
    process.env.REPLICA_MAX_LAG_MS = '1500';
    const { redisService } = createMockRedis();
    const replicaPool: CatalogQueryablePool = { query: vi.fn() };
    const primaryPool: CatalogQueryablePool = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    };
    const dbPort: CatalogDbPort = {
      getPrimaryPool: () => primaryPool,
      getReplicaPool: () => replicaPool,
      getReplicaLagMs: vi.fn(async () => 2500),
    };

    const service = new CatalogService(redisService, metrics, dbPort);
    const ctx = createContext();
    const res = await service.listEvents({ cursor: undefined, limit: 20 }, ctx);

    expect(res).toEqual({ items: [], nextCursor: null });
    expect(ctx.dataSource).toBe('primary');
    expect(ctx.replicaLagMs).toBe(2500);
    expect(replicaPool.query).not.toHaveBeenCalled();
    expect(primaryPool.query).toHaveBeenCalledTimes(1);

    const metricsText = await metrics.getMetricsText();
    expect(metricsText).toContain('redis_fallback_total{path="ap",reason="replica_lag_or_unavailable"} 1');
  });

  it('returns 404 NOT_FOUND on missing event detail without falling back to primary', async () => {
    const { redisService } = createMockRedis();
    const replicaPool: CatalogQueryablePool = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    };
    const primaryPool: CatalogQueryablePool = { query: vi.fn() };
    const dbPort: CatalogDbPort = {
      getPrimaryPool: () => primaryPool,
      getReplicaPool: () => replicaPool,
      getReplicaLagMs: vi.fn(async () => 20),
    };

    const service = new CatalogService(redisService, metrics, dbPort);
    const ctx = createContext();

    await expect(service.getEventDetail(eventUuid, ctx)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.status === 404 && err.code === ERROR_CODES.NOT_FOUND,
    );
    expect(primaryPool.query).not.toHaveBeenCalled();
  });

  it('serves seat-map directly from Redis cache on hit', async () => {
    const { store, redisService } = createMockRedis();
    const cachedSnapshot = {
      eventId: eventUuid,
      version: 3,
      generatedAt: '2026-09-01T00:00:00.000Z',
      areas: [],
    };
    store.set(REDIS_KEYS.seatMapLatest(eventUuid), JSON.stringify(cachedSnapshot));

    const dbPort: CatalogDbPort = {
      getPrimaryPool: () => ({ query: vi.fn() }),
      getReplicaPool: () => ({ query: vi.fn() }),
      getReplicaLagMs: vi.fn(async () => 0),
    };

    const service = new CatalogService(redisService, metrics, dbPort);
    const ctx = createContext();
    const result = await service.getSeatMap(eventUuid, ctx);

    expect(result).toEqual(cachedSnapshot);
    expect(ctx.dataSource).toBe('cache');
  });

  it('rebuilds seat-map from replica on cache miss, stores cache + stale snapshot, and returns stale-cache with Warning 110 when both DBs fail', async () => {
    const { store, redisService } = createMockRedis();
    let failDb = false;

    const replicaPool = createQueryPool(async (sql: string) => {
      if (failDb) {
        throw new Error('replica connection refused');
      }
      if (sql.includes('FROM event\n')) {
        return { rows: [{ event_id: '1', event_public_id: eventUuid }], rowCount: 1 };
      }
      if (sql.includes('FROM event_area')) {
        return {
          rows: [
            {
              event_area_id: '10',
              event_area_name: 'VIP',
              event_area_type: 'seated',
              event_area_price_amount: '2000000',
              event_area_currency: 'VND',
              ticket_tier_id: null,
              ticket_tier_capacity: null,
              ticket_tier_held_qty: null,
              ticket_tier_sold_qty: null,
            },
            {
              event_area_id: '11',
              event_area_name: 'GA',
              event_area_type: 'standing',
              event_area_price_amount: '800000',
              event_area_currency: 'VND',
              ticket_tier_id: '5',
              ticket_tier_capacity: 500,
              ticket_tier_held_qty: 10,
              ticket_tier_sold_qty: 40,
            },
          ],
          rowCount: 2,
        };
      }
      return {
        rows: [
          {
            event_seat_id: '100',
            event_area_id: '10',
            event_seat_row: 'A',
            event_seat_number: 1,
            event_seat_status: 'available',
          },
        ],
        rowCount: 1,
      };
    });

    const primaryPool: CatalogQueryablePool = {
      query: vi.fn(async () => {
        throw new Error('primary connection refused');
      }),
    };

    const dbPort: CatalogDbPort = {
      getPrimaryPool: () => primaryPool,
      getReplicaPool: () => replicaPool,
      getReplicaLagMs: vi.fn(async () => (failDb ? null : 45)),
    };

    const service = new CatalogService(redisService, metrics, dbPort);
    const ctx1 = createContext();
    const fresh = await service.getSeatMap(eventUuid, ctx1);

    expect(ctx1.dataSource).toBe('replica');
    expect(fresh.areas).toHaveLength(2);
    expect(fresh.areas[0]?.seats).toEqual([
      { eventSeatId: 100, row: 'A', seatNumber: 1, status: 'available' },
    ]);
    expect(fresh.areas[1]?.tier).toEqual({
      ticketTierId: 5,
      capacity: 500,
      heldQty: 10,
      soldQty: 40,
      remainingApprox: 450,
    });
    expect(store.has(REDIS_KEYS.seatMapLatest(eventUuid))).toBe(true);

    // Simulate cache expiry + total DB partition -> stale-cache fallback with Warning 110
    store.delete(REDIS_KEYS.seatMapLatest(eventUuid));
    failDb = true;
    const reply = { header: vi.fn() } as unknown as FastifyReply;
    const ctx2 = createContext();
    const stale = await service.getSeatMap(eventUuid, ctx2, reply);

    expect(ctx2.dataSource).toBe('stale-cache');
    expect(stale.areas).toHaveLength(2);
    expect(reply.header).toHaveBeenCalledWith('Warning', '110 - "Response is Stale"');
  });

  it('throws 503 SERVICE_BUSY when both DBs fail and no stale snapshot exists', async () => {
    const { redisService } = createMockRedis();
    const failingPool: CatalogQueryablePool = {
      query: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    };
    const dbPort: CatalogDbPort = {
      getPrimaryPool: () => failingPool,
      getReplicaPool: () => failingPool,
      getReplicaLagMs: vi.fn(async () => null),
    };

    const service = new CatalogService(redisService, metrics, dbPort);
    const ctx = createContext();

    await expect(service.getSeatMap(eventUuid, ctx)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === ERROR_CODES.SERVICE_BUSY &&
        err.headers?.['Retry-After'] === '2',
    );
  });
});
