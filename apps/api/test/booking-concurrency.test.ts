import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { ERROR_CODES, type LockStrategy } from '@ticketbox/contracts';
import { disconnectDatabase } from '@ticketbox/database';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../src/app.factory.js';
import {
  assertZeroOversellInvariants,
  createBookingFixture,
  injectCreateOrder,
  loadTestEnv,
  type BookingFixture,
} from './helpers/booking-test-fixture.js';

describe('Core Booking API — Race Conditions, Deadlocks & Zero Overselling (TDD)', () => {
  let app: NestFastifyApplication;
  let activeFixture: BookingFixture | undefined;

  beforeAll(async () => {
    loadTestEnv();
    app = await createApiApp();
  });

  afterAll(async () => {
    await app.close();
    await disconnectDatabase();
  });

  afterEach(async () => {
    if (activeFixture) {
      await activeFixture.cleanup();
      activeFixture = undefined;
    }
  });

  describe.each<LockStrategy>(['pessimistic_nowait', 'optimistic_cas', 'serializable_ssi'])(
    'Hot-seat contention (50 concurrent users -> 1 seat) [%s]',
    (strategy) => {
      it('grants exactly 1 booking (201), rejects 49 with 409, zero 500s, zero oversell', async () => {
        const N = 50;
        activeFixture = await createBookingFixture({
          seatCount: 1,
          tierCapacity: 1,
          userCount: N,
        });
        const targetSeatId = Number(activeFixture.seatIds[0]);

        const responses = await Promise.all(
          activeFixture.users.map((user) =>
            injectCreateOrder(app, {
              userId: user.userId,
              idempotencyKey: `hot-${strategy}-${randomUUID()}`,
              lockStrategy: strategy,
              payload: {
                eventId: activeFixture!.eventPublicId,
                seats: [targetSeatId],
              },
            }),
          ),
        );

        const created = responses.filter((r) => r.statusCode === 201);
        const conflicts = responses.filter((r) => r.statusCode === 409);
        const serverErrors = responses.filter((r) => r.statusCode >= 500);

        expect(serverErrors).toHaveLength(0);
        expect(created).toHaveLength(1);
        expect(conflicts).toHaveLength(N - 1);

        await assertZeroOversellInvariants(activeFixture.client, activeFixture.eventId);
      }, 30_000);
    },
  );

  it('prevents circular deadlocks when 20 concurrent requests lock overlapping seats [A, B] vs [B, A]', async () => {
    const N = 20;
    activeFixture = await createBookingFixture({
      seatCount: 2,
      tierCapacity: 1,
      userCount: N,
    });
    const seatA = Number(activeFixture.seatIds[0]);
    const seatB = Number(activeFixture.seatIds[1]);

    const responses = await Promise.all(
      activeFixture.users.map((user, idx) =>
        injectCreateOrder(app, {
          userId: user.userId,
          idempotencyKey: `deadlock-${idx}-${randomUUID()}`,
          lockStrategy: 'pessimistic_nowait',
          payload: {
            eventId: activeFixture!.eventPublicId,
            seats: idx % 2 === 0 ? [seatA, seatB] : [seatB, seatA],
          },
        }),
      ),
    );

    const created = responses.filter((r) => r.statusCode === 201);
    const conflicts = responses.filter((r) => r.statusCode === 409);
    const serverErrors = responses.filter((r) => r.statusCode >= 500);

    expect(serverErrors).toHaveLength(0);
    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(N - 1);

    await assertZeroOversellInvariants(activeFixture.client, activeFixture.eventId);
  }, 30_000);

  it('prevents standing tier (General Admission) overselling under 30 concurrent buyers for capacity=5', async () => {
    const CAPACITY = 5;
    const BUYERS = 30;
    activeFixture = await createBookingFixture({
      seatCount: 1,
      tierCapacity: CAPACITY,
      userCount: BUYERS,
    });
    const tierId = Number(activeFixture.tierId);

    const responses = await Promise.all(
      activeFixture.users.map((user) =>
        injectCreateOrder(app, {
          userId: user.userId,
          idempotencyKey: `ga-${randomUUID()}`,
          payload: {
            eventId: activeFixture!.eventPublicId,
            tiers: [{ ticketTierId: tierId, quantity: 1 }],
          },
        }),
      ),
    );

    const created = responses.filter((r) => r.statusCode === 201);
    const soldOut = responses.filter(
      (r) => r.statusCode === 409 && r.json<{ code: string }>().code === ERROR_CODES.SOLD_OUT,
    );
    const serverErrors = responses.filter((r) => r.statusCode >= 500);

    expect(serverErrors).toHaveLength(0);
    expect(created).toHaveLength(CAPACITY);
    expect(soldOut).toHaveLength(BUYERS - CAPACITY);

    const tier = await activeFixture.client.query<{ ticket_tier_held_qty: number }>(
      `SELECT ticket_tier_held_qty FROM ticket_tier WHERE ticket_tier_id = $1`,
      [activeFixture.tierId],
    );
    expect(tier.rows[0]?.ticket_tier_held_qty).toBe(CAPACITY);

    await assertZeroOversellInvariants(activeFixture.client, activeFixture.eventId);
  }, 30_000);

  it('prevents per-user quota write skew when 1 user fires 10 concurrent 2-seat orders (limit=4)', async () => {
    activeFixture = await createBookingFixture({
      seatCount: 20,
      tierCapacity: 10,
      userCount: 1,
      maxTicketsPerUser: 4,
    });
    const user = activeFixture.users[0]!;

    // 10 parallel requests, each requesting 2 distinct seats (20 seats total)
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        injectCreateOrder(app, {
          userId: user.userId,
          idempotencyKey: `quota-skew-${idx}-${randomUUID()}`,
          payload: {
            eventId: activeFixture!.eventPublicId,
            seats: [
              Number(activeFixture!.seatIds[idx * 2]),
              Number(activeFixture!.seatIds[idx * 2 + 1]),
            ],
          },
        }),
      ),
    );

    const created = responses.filter((r) => r.statusCode === 201);
    const quotaRejected = responses.filter(
      (r) =>
        r.statusCode === 409 &&
        r.json<{ code: string }>().code === ERROR_CODES.TICKET_LIMIT_EXCEEDED,
    );
    const serverErrors = responses.filter((r) => r.statusCode >= 500);

    expect(serverErrors).toHaveLength(0);
    expect(created.length).toBeLessThanOrEqual(2); // 2 * 2 seats = 4 max
    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(created.length + quotaRejected.length).toBe(10);

    const quota = await activeFixture.client.query<{ user_event_quota_used_qty: number }>(
      `SELECT user_event_quota_used_qty FROM user_event_quota WHERE user_id = $1 AND event_id = $2`,
      [user.userId, activeFixture.eventId],
    );
    expect(quota.rows[0]?.user_event_quota_used_qty).toBe(created.length * 2);
    expect(quota.rows[0]?.user_event_quota_used_qty).toBeLessThanOrEqual(4);

    await assertZeroOversellInvariants(activeFixture.client, activeFixture.eventId);
  }, 30_000);
});
