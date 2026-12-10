import { Inject, Injectable, Optional } from '@nestjs/common';
import { ERROR_CODES, REDIS_KEYS } from '@ticketbox/contracts';
import {
  getDirectPrimaryPool,
  getPrimaryPool,
  runCpTransaction,
  type CpTransactionOptions,
  type PgPoolClient,
} from '@ticketbox/database';
import { apiLogger } from '../../../common/context/logger.js';
import { DomainError, isPrimaryUnavailableError } from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import { RedisService } from '../../../common/redis/redis.service.js';

export const LAB_DB_PORT = Symbol('LAB_DB_PORT');

export interface LabDbPort {
  runTx: <T>(fn: (client: PgPoolClient) => Promise<T>, options?: CpTransactionOptions) => Promise<T>;
  query: <TRow extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: TRow[]; rowCount: number | null }>;
  directQuery: <TRow extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: TRow[]; rowCount: number | null }>;
}

export interface InvariantsReport {
  ok: boolean;
  checkedAt: string;
  violations: {
    seatMultiHold: Array<{ eventSeatId: number; activeCount: number }>;
    tierOverCapacity: Array<{
      ticketTierId: number;
      capacity: number;
      soldQty: number;
      heldQty: number;
    }>;
    seatHoldMismatch: Array<{ eventSeatId: number; seatStatus: string }>;
  };
}

export interface ReplicationStatusResponse {
  synchronousCommit: string;
  synchronousStandbyNames: string;
  replicas: Array<{
    applicationName: string;
    state: string;
    syncState: string;
    replayLagMs: number;
  }>;
}

export interface ResetEventResponse {
  eventId: string;
  reset: true;
  resetSeats: number;
  resetTiers: number;
}

interface SeatMultiHoldRow extends Record<string, unknown> {
  event_seat_id: string;
  active_count: number;
}

interface TierOverCapacityRow extends Record<string, unknown> {
  ticket_tier_id: string;
  ticket_tier_capacity: number;
  ticket_tier_sold_qty: number;
  ticket_tier_held_qty: number;
}

interface SeatHoldMismatchRow extends Record<string, unknown> {
  event_seat_id: string;
  event_seat_status: string;
}

interface PgReplicationRow extends Record<string, unknown> {
  application_name: string;
  state: string;
  sync_state: string;
  replay_lag_ms: number;
}

interface ResetTierRow extends Record<string, unknown> {
  ticket_tier_id: string;
  ticket_tier_capacity: number;
}

@Injectable()
export class LabService {
  private readonly db: LabDbPort;

  constructor(
    @Inject(MetricsService) private readonly metricsService: MetricsService,
    @Inject(RedisService) private readonly redisService: RedisService,
    @Optional() @Inject(LAB_DB_PORT) dbPort?: LabDbPort,
  ) {
    this.db = dbPort ?? {
      runTx: runCpTransaction,
      query: async <TRow extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        const res = await getPrimaryPool().query<TRow>(sql, params);
        return { rows: res.rows, rowCount: res.rowCount };
      },
      directQuery: async <TRow extends Record<string, unknown>>(
        sql: string,
        params?: unknown[],
      ) => {
        const res = await getDirectPrimaryPool().query<TRow>(sql, params);
        return { rows: res.rows, rowCount: res.rowCount };
      },
    };
  }

  async checkInvariants(): Promise<InvariantsReport> {
    try {
      const [seatMultiHoldRes, tierOverCapRes, seatMismatchRes] = await Promise.all([
        this.db.query<SeatMultiHoldRow>(
          `SELECT event_seat_id, COUNT(*)::int AS active_count
           FROM seat_hold
           WHERE seat_hold_status IN ('active', 'payment_pending', 'confirmed')
           GROUP BY event_seat_id
           HAVING COUNT(*) > 1`,
        ),
        this.db.query<TierOverCapacityRow>(
          `SELECT ticket_tier_id, ticket_tier_capacity, ticket_tier_sold_qty, ticket_tier_held_qty
           FROM ticket_tier
           WHERE ticket_tier_sold_qty + ticket_tier_held_qty > ticket_tier_capacity`,
        ),
        this.db.query<SeatHoldMismatchRow>(
          `SELECT s.event_seat_id, s.event_seat_status
           FROM event_seat s
           LEFT JOIN seat_hold h
             ON h.event_seat_id = s.event_seat_id
            AND h.seat_hold_status IN ('active', 'payment_pending', 'confirmed')
           WHERE (s.event_seat_status IN ('held', 'sold')) <> (h.seat_hold_id IS NOT NULL)`,
        ),
      ]);

      const seatMultiHold = seatMultiHoldRes.rows.map((r) => ({
        eventSeatId: Number(r.event_seat_id),
        activeCount: Number(r.active_count),
      }));
      const tierOverCapacity = tierOverCapRes.rows.map((r) => ({
        ticketTierId: Number(r.ticket_tier_id),
        capacity: Number(r.ticket_tier_capacity),
        soldQty: Number(r.ticket_tier_sold_qty),
        heldQty: Number(r.ticket_tier_held_qty),
      }));
      const seatHoldMismatch = seatMismatchRes.rows.map((r) => ({
        eventSeatId: Number(r.event_seat_id),
        seatStatus: r.event_seat_status,
      }));

      const totalViolations =
        seatMultiHold.length + tierOverCapacity.length + seatHoldMismatch.length;
      if (totalViolations > 0) {
        this.metricsService.incOversellDetected(totalViolations);
      }

      return {
        ok: totalViolations === 0,
        checkedAt: new Date().toISOString(),
        violations: {
          seatMultiHold,
          tierOverCapacity,
          seatHoldMismatch,
        },
      };
    } catch (error) {
      if (isPrimaryUnavailableError(error)) {
        throw new DomainError(
          ERROR_CODES.PRIMARY_UNAVAILABLE,
          'Hệ thống cơ sở dữ liệu chính chưa sẵn sàng',
          503,
          undefined,
          { 'Retry-After': '2' },
        );
      }
      throw error;
    }
  }

  async getReplicationStatus(): Promise<ReplicationStatusResponse> {
    try {
      const [syncCommitRes, standbyNamesRes, replRes] = await Promise.all([
        this.db.directQuery<{ synchronous_commit: string }>('SHOW synchronous_commit'),
        this.db.directQuery<{ synchronous_standby_names: string }>(
          'SHOW synchronous_standby_names',
        ),
        this.db.directQuery<PgReplicationRow>(
          `SELECT application_name, state, sync_state,
                  COALESCE(ROUND(EXTRACT(EPOCH FROM replay_lag) * 1000)::int, 0) AS replay_lag_ms
           FROM pg_stat_replication`,
        ),
      ]);

      return {
        synchronousCommit: syncCommitRes.rows[0]?.synchronous_commit ?? 'unknown',
        synchronousStandbyNames: standbyNamesRes.rows[0]?.synchronous_standby_names ?? '',
        replicas: replRes.rows.map((row) => ({
          applicationName: row.application_name,
          state: row.state,
          syncState: row.sync_state,
          replayLagMs: Number(row.replay_lag_ms),
        })),
      };
    } catch (error) {
      if (isPrimaryUnavailableError(error)) {
        throw new DomainError(
          ERROR_CODES.PRIMARY_UNAVAILABLE,
          'Hệ thống cơ sở dữ liệu chính chưa sẵn sàng',
          503,
          undefined,
          { 'Retry-After': '2' },
        );
      }
      throw error;
    }
  }

  async resetEvent(eventPublicId: string): Promise<ResetEventResponse> {
    if (process.env.NODE_ENV === 'production') {
      throw new DomainError(
        ERROR_CODES.FORBIDDEN,
        'Reset sự kiện bị vô hiệu hóa trong môi trường production',
        403,
      );
    }

    const txSummary = await this.db.runTx(
      async (client) => {
        const eventRes = await client.query<{ event_id: string; event_public_id: string }>(
          `SELECT event_id, event_public_id
           FROM event
           WHERE event_public_id = $1
           FOR UPDATE`,
          [eventPublicId],
        );

        const event = eventRes.rows[0];
        if (!event) {
          throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy sự kiện', 404);
        }

        const eventId = event.event_id;

        // Xóa theo đúng thứ tự phụ thuộc FK để tránh vi phạm khóa ngoại:
        // 1. audit_log
        await client.query(
          `DELETE FROM audit_log
           WHERE (audit_log_entity_type = 'event' AND audit_log_entity_id = $1)
              OR (audit_log_entity_type = 'booking_order'
                  AND audit_log_entity_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1))
              OR (audit_log_entity_type = 'payment'
                  AND audit_log_entity_id IN (
                    SELECT p.payment_id
                    FROM payment p
                    JOIN booking_order o ON o.booking_order_id = p.booking_order_id
                    WHERE o.event_id = $1
                  ))`,
          [eventId],
        );

        // 2. outbox_event
        await client.query(
          `DELETE FROM outbox_event
           WHERE outbox_event_aggregate_id = $1
              OR outbox_event_payload->>'eventId' = $2
              OR (outbox_event_aggregate_type = 'booking_order'
                  AND outbox_event_aggregate_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1))
              OR (outbox_event_aggregate_type = 'payment'
                  AND outbox_event_aggregate_id IN (
                    SELECT p.payment_id
                    FROM payment p
                    JOIN booking_order o ON o.booking_order_id = p.booking_order_id
                    WHERE o.event_id = $1
                  ))`,
          [eventId, eventPublicId],
        );

        // 3. ticket
        await client.query(
          `DELETE FROM ticket
           WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
          [eventId],
        );

        // 4. payment_webhook_event
        await client.query(
          `DELETE FROM payment_webhook_event
           WHERE payment_id IN (
             SELECT p.payment_id
             FROM payment p
             JOIN booking_order o ON o.booking_order_id = p.booking_order_id
             WHERE o.event_id = $1
           )`,
          [eventId],
        );

        // 5. payment
        await client.query(
          `DELETE FROM payment
           WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
          [eventId],
        );

        // 6. seat_hold
        await client.query(
          `DELETE FROM seat_hold
           WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
          [eventId],
        );

        // 7. tier_hold
        await client.query(
          `DELETE FROM tier_hold
           WHERE booking_order_id IN (SELECT booking_order_id FROM booking_order WHERE event_id = $1)`,
          [eventId],
        );

        // 8. booking_order
        await client.query(`DELETE FROM booking_order WHERE event_id = $1`, [eventId]);

        // 9. user_event_quota
        await client.query(`DELETE FROM user_event_quota WHERE event_id = $1`, [eventId]);

        // 10. Reset event_seat & ticket_tier
        const seatResetRes = await client.query(
          `UPDATE event_seat
           SET event_seat_status = 'available',
               event_seat_version = 1,
               updated_at = NOW()
           WHERE event_id = $1
             AND event_seat_status <> 'blocked'`,
          [eventId],
        );

        const tierResetRes = await client.query<ResetTierRow>(
          `UPDATE ticket_tier
           SET ticket_tier_held_qty = 0,
               ticket_tier_sold_qty = 0,
               ticket_tier_version = 1,
               updated_at = NOW()
           WHERE event_id = $1
           RETURNING ticket_tier_id, ticket_tier_capacity`,
          [eventId],
        );

        return {
          resetSeats: seatResetRes.rowCount ?? 0,
          tiers: tierResetRes.rows,
        };
      },
      { syncCommit: 'on' },
    );

    try {
      const redis = await this.redisService.ensureConnected();
      await Promise.all([
        redis.del(
          REDIS_KEYS.seatMapLatest(eventPublicId),
          REDIS_KEYS.seatMapVersion(eventPublicId),
          REDIS_KEYS.waitingRoomQueue(eventPublicId),
        ),
        ...txSummary.tiers.map((tier) =>
          redis.set(
            REDIS_KEYS.tierGate(eventPublicId, tier.ticket_tier_id),
            String(Math.max(0, tier.ticket_tier_capacity)),
          ),
        ),
      ]);
    } catch (redisErr) {
      apiLogger.warn(
        {
          err: redisErr instanceof Error ? redisErr.message : String(redisErr),
          eventId: eventPublicId,
        },
        'Best-effort Redis cleanup/rewarm failed during lab event reset',
      );
    }

    return {
      eventId: eventPublicId,
      reset: true,
      resetSeats: txSummary.resetSeats,
      resetTiers: txSummary.tiers.length,
    };
  }
}
