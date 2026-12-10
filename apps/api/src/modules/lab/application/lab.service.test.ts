import { ERROR_CODES, REDIS_KEYS } from '@ticketbox/contracts';
import type { PgPoolClient } from '@ticketbox/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import type { RedisService } from '../../../common/redis/redis.service.js';
import { LabChaosController } from '../api/lab-chaos.controller.js';
import { LabController } from '../api/lab.controller.js';
import { LabModule } from '../lab.module.js';
import { LabService, type LabDbPort } from './lab.service.js';
import { ToxiproxyClient } from './toxiproxy.client.js';

function makeRedisMock(overrides: Record<string, unknown> = {}): RedisService {
  const client = {
    del: vi.fn(async () => 1),
    set: vi.fn(async () => 'OK'),
    ...overrides,
  };
  return {
    ensureConnected: vi.fn(async () => client),
  } as unknown as RedisService;
}

describe('LabService & LabModule (unit)', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
  });

  it('checkInvariants returns ok=true when all 3 queries return 0 violations', async () => {
    const metrics = new MetricsService();
    const db: LabDbPort = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      directQuery: vi.fn(),
      runTx: vi.fn(),
    };
    const service = new LabService(metrics, makeRedisMock(), db);

    const report = await service.checkInvariants();
    expect(report.ok).toBe(true);
    expect(report.violations).toEqual({
      seatMultiHold: [],
      tierOverCapacity: [],
      seatHoldMismatch: [],
    });

    const text = await metrics.getMetricsText();
    expect(text).toContain('booking_oversell_detected_total 0');
  });

  it('checkInvariants increments booking_oversell_detected_total when violations exist', async () => {
    const metrics = new MetricsService();
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ event_seat_id: '12', active_count: 2 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            ticket_tier_id: '5',
            ticket_tier_capacity: 10,
            ticket_tier_sold_qty: 8,
            ticket_tier_held_qty: 4,
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [{ event_seat_id: '13', event_seat_status: 'sold' }],
        rowCount: 1,
      });

    const service = new LabService(metrics, makeRedisMock(), {
      query,
      directQuery: vi.fn(),
      runTx: vi.fn(),
    });

    const report = await service.checkInvariants();
    expect(report.ok).toBe(false);
    expect(report.violations.seatMultiHold).toEqual([{ eventSeatId: 12, activeCount: 2 }]);
    expect(report.violations.tierOverCapacity).toEqual([
      { ticketTierId: 5, capacity: 10, soldQty: 8, heldQty: 4 },
    ]);
    expect(report.violations.seatHoldMismatch).toEqual([{ eventSeatId: 13, seatStatus: 'sold' }]);

    const text = await metrics.getMetricsText();
    expect(text).toContain('booking_oversell_detected_total 3');
  });

  it('getReplicationStatus queries direct primary pool for sync settings and pg_stat_replication', async () => {
    const directQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ synchronous_commit: 'on' }], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [{ synchronous_standby_names: 'ANY 1 (replica_1)' }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            application_name: 'replica_1',
            state: 'streaming',
            sync_state: 'sync',
            replay_lag_ms: 4,
          },
        ],
        rowCount: 1,
      });

    const service = new LabService(new MetricsService(), makeRedisMock(), {
      query: vi.fn(),
      directQuery,
      runTx: vi.fn(),
    });

    const status = await service.getReplicationStatus();
    expect(status).toEqual({
      synchronousCommit: 'on',
      synchronousStandbyNames: 'ANY 1 (replica_1)',
      replicas: [
        {
          applicationName: 'replica_1',
          state: 'streaming',
          syncState: 'sync',
          replayLagMs: 4,
        },
      ],
    });
  });

  it('resetEvent blocks production and deletes in FK-safe order + resets Redis in non-prod', async () => {
    process.env.NODE_ENV = 'production';
    const serviceProd = new LabService(new MetricsService(), makeRedisMock(), {
      query: vi.fn(),
      directQuery: vi.fn(),
      runTx: vi.fn(),
    });
    await expect(
      serviceProd.resetEvent('11111111-1111-4111-8111-111111111111'),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.status === 403 && err.code === ERROR_CODES.FORBIDDEN,
    );

    process.env.NODE_ENV = 'development';
    const executedSql: string[] = [];
    const clientQuery = vi.fn(async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes('FROM event')) {
        return {
          rows: [{ event_id: '10', event_public_id: '11111111-1111-4111-8111-111111111111' }],
          rowCount: 1,
        };
      }
      if (sql.includes('UPDATE event_seat')) {
        return { rows: [], rowCount: 50 };
      }
      if (sql.includes('UPDATE ticket_tier')) {
        return { rows: [{ ticket_tier_id: '3', ticket_tier_capacity: 200 }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const redisDel = vi.fn(async () => 3);
    const redisSet = vi.fn(async () => 'OK');
    const service = new LabService(new MetricsService(), makeRedisMock({ del: redisDel, set: redisSet }), {
      query: vi.fn(),
      directQuery: vi.fn(),
      runTx: vi.fn(async (fn) => fn({ query: clientQuery } as unknown as PgPoolClient)),
    });

    const eventId = '11111111-1111-4111-8111-111111111111';
    const res = await service.resetEvent(eventId);
    expect(res).toEqual({
      eventId,
      reset: true,
      resetSeats: 50,
      resetTiers: 1,
    });

    const deleteOrder = [
      /DELETE FROM audit_log\b/,
      /DELETE FROM outbox_event\b/,
      /DELETE FROM ticket\b/,
      /DELETE FROM payment_webhook_event\b/,
      /DELETE FROM payment\b/,
      /DELETE FROM seat_hold\b/,
      /DELETE FROM tier_hold\b/,
      /DELETE FROM booking_order\b/,
      /DELETE FROM user_event_quota\b/,
      /UPDATE event_seat\b/,
      /UPDATE ticket_tier\b/,
    ];
    let lastIdx = -1;
    for (const pattern of deleteOrder) {
      const idx = executedSql.findIndex((s) => pattern.test(s));
      expect(idx).toBeGreaterThan(lastIdx);
      lastIdx = idx;
    }

    const outboxDeleteSql = executedSql.find((s) => /DELETE FROM outbox_event\b/.test(s)) ?? '';
    expect(outboxDeleteSql).toContain("outbox_event_aggregate_type = 'booking_order'");
    expect(outboxDeleteSql).toContain("outbox_event_aggregate_type = 'payment'");

    expect(redisDel).toHaveBeenCalledWith(
      REDIS_KEYS.seatMapLatest(eventId),
      REDIS_KEYS.seatMapVersion(eventId),
      REDIS_KEYS.waitingRoomQueue(eventId),
    );
    expect(redisSet).toHaveBeenCalledWith(REDIS_KEYS.tierGate(eventId, '3'), '200');
  });

  it('registers LabChaosController ONLY when NODE_ENV != production and ENABLE_CHAOS_ENDPOINTS === true', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.ENABLE_CHAOS_ENDPOINTS;
    expect(LabModule.register().controllers).toEqual([LabController]);

    process.env.ENABLE_CHAOS_ENDPOINTS = 'true';
    expect(LabModule.register().controllers).toEqual([LabController, LabChaosController]);

    process.env.NODE_ENV = 'production';
    expect(LabModule.register().controllers).toEqual([LabController]);
  });

  it('ToxiproxyClient forwards requests with User-Agent: ticketbox-lab and clears toxics cleanly', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ name: 'latency_downstream' }]), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    process.env.TOXIPROXY_URL = 'http://toxiproxy:8474/';
    const client = new ToxiproxyClient();
    const res = await client.clearToxics('pg_replication');

    expect(res).toEqual({ proxy: 'pg_replication', cleared: ['latency_downstream'] });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://toxiproxy:8474/proxies/pg_replication/toxics',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ 'User-Agent': 'ticketbox-lab' }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://toxiproxy:8474/proxies/pg_replication/toxics/latency_downstream',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});
