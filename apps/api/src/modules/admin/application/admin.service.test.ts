import { ERROR_CODES, REDIS_KEYS } from '@ticketbox/contracts';
import type { PgPoolClient } from '@ticketbox/database';
import { describe, expect, it, vi } from 'vitest';
import type { TicketboxRequestContext } from '../../../common/context/request-context.js';
import { DomainError } from '../../../common/errors/domain.error.js';
import type { QueueService } from '../../../common/queue/queue.service.js';
import type { RedisService } from '../../../common/redis/redis.service.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import type { IdempotencyService } from '../../idempotency/application/idempotency.service.js';
import { AdminService, type AdminDbPort } from './admin.service.js';

const ADMIN_USER: AuthenticatedUser = { userId: 1n, role: 'admin' };

function makeCtx(): TicketboxRequestContext {
  return {
    requestId: 'req-admin-1',
    instanceId: 'api-1',
    startedAtMs: Date.now(),
  };
}

function makeIdempotencyMock(overrides: Partial<IdempotencyService> = {}): IdempotencyService {
  return {
    acquireLease: vi.fn(async () => ({
      kind: 'acquired' as const,
      lease: { recordId: 50n, lockToken: 'tok-50', attemptCount: 1 },
    })),
    completeInTransaction: vi.fn(async () => undefined),
    handleExecutionError: vi.fn(async (_lease, err) => {
      throw err;
    }),
    buildReplayFailureError: vi.fn(),
    ...overrides,
  } as unknown as IdempotencyService;
}

function makeRedisMock(overrides: Record<string, unknown> = {}): RedisService {
  const client = {
    set: vi.fn(async () => 'OK'),
    del: vi.fn(async () => 1),
    ...overrides,
  };
  return {
    ensureConnected: vi.fn(async () => client),
  } as unknown as RedisService;
}

function makeQueueMock(overrides: Partial<QueueService> = {}): QueueService {
  return {
    enqueueReconciliation: vi.fn(async () => 'recon-job-1'),
    ...overrides,
  } as unknown as QueueService;
}

describe('AdminService (unit)', () => {
  it('creates an event idempotently and completes lease with 201', async () => {
    const idempotency = makeIdempotencyMock();
    const clientQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ venue_id: '1' }], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [
          {
            event_id: '10',
            event_public_id: '11111111-1111-4111-8111-111111111111',
            event_name: 'Concert Night',
            event_status: 'draft',
            event_starts_at: new Date('2026-12-20T12:00:00.000Z'),
            event_sale_starts_at: new Date('2026-12-01T12:00:00.000Z'),
            event_max_tickets_per_user: 4,
            event_hold_ttl_seconds: 600,
            event_waiting_room_enabled: true,
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const db: AdminDbPort = {
      query: vi.fn(),
      runTx: vi.fn(async (fn) => fn({ query: clientQuery } as unknown as PgPoolClient)),
    };
    const service = new AdminService(idempotency, makeRedisMock(), makeQueueMock(), db);

    const res = await service.createEvent(
      ADMIN_USER,
      {
        venueId: 1n,
        name: 'Concert Night',
        startsAt: '2026-12-20T12:00:00.000Z',
        saleStartsAt: '2026-12-01T12:00:00.000Z',
        maxTicketsPerUser: 4,
        holdTtlSeconds: 600,
        waitingRoomEnabled: true,
      },
      'idem-create-event-1',
      makeCtx(),
    );

    expect(res.status).toBe('draft');
    expect(res.venueId).toBe(1);
    expect(res.waitingRoomEnabled).toBe(true);
    expect(idempotency.completeInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ recordId: 50n }),
      201,
      res,
    );
  });

  it('creates seated and standing areas inside transaction', async () => {
    const executedSql: string[] = [];
    const clientQuery = vi.fn(async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes('FROM event')) {
        return {
          rows: [
            {
              event_id: '10',
              event_public_id: '11111111-1111-4111-8111-111111111111',
              event_name: 'Concert',
              event_status: 'draft',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO event_area')) {
        return { rows: [{ event_area_id: '21' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO ticket_tier')) {
        return { rows: [{ ticket_tier_id: '31' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });

    const db: AdminDbPort = {
      query: vi.fn(),
      runTx: vi.fn(async (fn) => fn({ query: clientQuery } as unknown as PgPoolClient)),
    };
    const service = new AdminService(makeIdempotencyMock(), makeRedisMock(), makeQueueMock(), db);

    const seated = await service.createEventArea(
      ADMIN_USER,
      '11111111-1111-4111-8111-111111111111',
      {
        name: 'VIP',
        type: 'seated',
        priceAmount: 1000000,
        currency: 'VND',
        rows: [
          { row: 'A', seats: 10 },
          { row: 'B', seats: 5 },
        ],
      },
      'idem-area-seated',
      makeCtx(),
    );
    expect(seated.seatCount).toBe(15);
    expect(executedSql.some((s) => s.includes('generate_series'))).toBe(true);

    const standing = await service.createEventArea(
      ADMIN_USER,
      '11111111-1111-4111-8111-111111111111',
      {
        name: 'GA',
        type: 'standing',
        priceAmount: 500000,
        currency: 'VND',
        capacity: 500,
      },
      'idem-area-standing',
      makeCtx(),
    );
    expect(standing.ticketTierId).toBe(31);
    expect(standing.capacity).toBe(500);
  });

  it('publishes draft event, warms Redis tier gates, and degrades cleanly if Redis is down', async () => {
    const clientQuery = vi.fn(async (sql: string) => {
      if (sql.includes('FROM event')) {
        return {
          rows: [
            {
              event_id: '10',
              event_public_id: '11111111-1111-4111-8111-111111111111',
              event_name: 'Concert',
              event_status: 'draft',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM ticket_tier')) {
        return { rows: [{ ticket_tier_id: '77', remaining: 250 }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });

    const redisSet = vi.fn(async () => 'OK');
    const redisDel = vi.fn(async () => 1);
    const redis = makeRedisMock({ set: redisSet, del: redisDel });
    const db: AdminDbPort = {
      query: vi.fn(),
      runTx: vi.fn(async (fn) => fn({ query: clientQuery } as unknown as PgPoolClient)),
    };

    const service = new AdminService(makeIdempotencyMock(), redis, makeQueueMock(), db);
    const eventId = '11111111-1111-4111-8111-111111111111';
    const res = await service.publishEvent(ADMIN_USER, eventId, makeCtx());

    expect(res).toEqual({ eventId, status: 'on_sale', warmedTiers: 1 });
    expect(redisSet).toHaveBeenCalledWith(REDIS_KEYS.tierGate(eventId, '77'), '250');
    expect(redisDel).toHaveBeenCalledWith(REDIS_KEYS.seatMapLatest(eventId));

    // Also survives Redis outage without failing the publish
    const brokenRedis = {
      ensureConnected: vi.fn().mockRejectedValue(new Error('Redis down')),
    } as unknown as RedisService;
    const service2 = new AdminService(makeIdempotencyMock(), brokenRedis, makeQueueMock(), db);
    const res2 = await service2.publishEvent(ADMIN_USER, eventId, makeCtx());
    expect(res2.status).toBe('on_sale');
  });

  it('refunds confirmed order with remote_apply, releasing seat_hold before event_seat and emitting outbox events', async () => {
    const executedSql: string[] = [];
    const clientQuery = vi.fn(async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes('FROM booking_order')) {
        return {
          rows: [
            {
              booking_order_id: '44',
              booking_order_public_id: '33333333-3333-4333-8333-333333333333',
              user_id: '9',
              event_id: '10',
              event_public_id: '11111111-1111-4111-8111-111111111111',
              booking_order_status: 'confirmed',
              booking_order_total_amount: '1500000',
              booking_order_currency: 'VND',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM seat_hold')) {
        return {
          rows: [{ seat_hold_id: '100', event_seat_id: '200', seat_hold_status: 'confirmed' }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM tier_hold')) {
        return {
          rows: [
            { tier_hold_id: '300', ticket_tier_id: '400', tier_hold_qty: 2, tier_hold_status: 'confirmed' },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM payment')) {
        return {
          rows: [
            {
              payment_id: '500',
              payment_provider_ref: 'PAY_XYZ',
              payment_status: 'succeeded',
              payment_amount: '1500000',
              payment_currency: 'VND',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const idempotency = makeIdempotencyMock();
    const db: AdminDbPort = {
      query: vi.fn(),
      runTx: vi.fn(async (fn, opts) => {
        expect(opts?.syncCommit).toBe('remote_apply');
        return fn({ query: clientQuery } as unknown as PgPoolClient);
      }),
    };

    const service = new AdminService(idempotency, makeRedisMock(), makeQueueMock(), db);
    const res = await service.refundOrder(
      ADMIN_USER,
      '33333333-3333-4333-8333-333333333333',
      { reason: 'Customer requested refund' },
      'idem-refund-1',
      makeCtx(),
    );

    expect(res).toEqual({
      orderId: '33333333-3333-4333-8333-333333333333',
      status: 'refunded',
    });

    const seatHoldReleaseIdx = executedSql.findIndex((s) => s.includes("seat_hold_status = 'released'"));
    const seatResetIdx = executedSql.findIndex((s) => s.includes("event_seat_status = 'available'"));
    expect(seatHoldReleaseIdx).toBeGreaterThan(-1);
    expect(seatResetIdx).toBeGreaterThan(seatHoldReleaseIdx);
    expect(executedSql.some((s) => s.includes("ticket_status = 'void'"))).toBe(true);
    expect(executedSql.some((s) => s.includes("payment_status = 'refunded'"))).toBe(true);
    expect(executedSql.some((s) => s.includes("'payment.refund_requested'"))).toBe(true);
    expect(executedSql.some((s) => s.includes("'seat.changed'"))).toBe(true);
    expect(executedSql.some((s) => s.includes("'tier.changed'"))).toBe(true);
  });

  it('returns event inventory summary and enqueues reconciliation job', async () => {
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [
          {
            event_id: '10',
            event_public_id: '11111111-1111-4111-8111-111111111111',
            event_name: 'Concert',
            event_status: 'on_sale',
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            event_area_id: '1',
            event_area_name: 'VIP',
            event_area_type: 'seated',
            event_area_price_amount: '1000000',
            event_area_currency: 'VND',
            available_seats: 10,
            held_seats: 2,
            sold_seats: 3,
            blocked_seats: 0,
            ticket_tier_id: null,
            ticket_tier_capacity: null,
            ticket_tier_held_qty: null,
            ticket_tier_sold_qty: null,
          },
          {
            event_area_id: '2',
            event_area_name: 'GA',
            event_area_type: 'standing',
            event_area_price_amount: '500000',
            event_area_currency: 'VND',
            available_seats: 0,
            held_seats: 0,
            sold_seats: 0,
            blocked_seats: 0,
            ticket_tier_id: '9',
            ticket_tier_capacity: 100,
            ticket_tier_held_qty: 5,
            ticket_tier_sold_qty: 20,
          },
        ],
        rowCount: 2,
      });

    const queue = makeQueueMock();
    const service = new AdminService(makeIdempotencyMock(), makeRedisMock(), queue, {
      query: queryMock,
      runTx: vi.fn(),
    });

    const inv = await service.getEventInventory('11111111-1111-4111-8111-111111111111');
    expect(inv.areas).toHaveLength(2);
    expect(inv.areas[0]?.seated).toEqual({ available: 10, held: 2, sold: 3, blocked: 0 });
    expect(inv.areas[1]?.standing).toEqual({
      ticketTierId: 9,
      capacity: 100,
      heldQty: 5,
      soldQty: 20,
      remaining: 75,
    });

    const recon = await service.triggerReconciliation(
      { userId: 2n, role: 'ops' },
      { scope: 'redis_gate' },
      makeCtx(),
    );
    expect(recon).toEqual({ jobId: 'recon-job-1' });

    const failingQueue = makeQueueMock({
      enqueueReconciliation: vi.fn().mockRejectedValue(new Error('Redis down')),
    });
    const service2 = new AdminService(makeIdempotencyMock(), makeRedisMock(), failingQueue, {
      query: queryMock,
      runTx: vi.fn(),
    });
    await expect(
      service2.triggerReconciliation({ userId: 2n, role: 'ops' }, { scope: 'payments' }, makeCtx()),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.status === 503 && err.code === ERROR_CODES.SERVICE_BUSY,
    );
  });
});
