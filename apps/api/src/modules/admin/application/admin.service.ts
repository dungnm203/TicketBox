import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  ERROR_CODES,
  REDIS_KEYS,
  sortLockIdsAscending,
  type BookingOrderStatus,
  type CreateEventAreaInput,
  type CreateEventInput,
  type RefundOrderInput,
  type TriggerReconciliationInput,
} from '@ticketbox/contracts';
import {
  getPrimaryPool,
  runCpTransaction,
  type CpTransactionOptions,
  type PgPoolClient,
} from '@ticketbox/database';
import { apiLogger } from '../../../common/context/logger.js';
import type { TicketboxRequestContext } from '../../../common/context/request-context.js';
import {
  DomainError,
  getPgErrorCode,
  isPrimaryUnavailableError,
} from '../../../common/errors/domain.error.js';
import { QueueService } from '../../../common/queue/queue.service.js';
import { RedisService } from '../../../common/redis/redis.service.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import type { IdempotencyScope } from '../../idempotency/domain/idempotency.types.js';
import { IdempotencyService } from '../../idempotency/application/idempotency.service.js';

export const ADMIN_DB_PORT = Symbol('ADMIN_DB_PORT');

export interface AdminDbPort {
  runTx: <T>(fn: (client: PgPoolClient) => Promise<T>, options?: CpTransactionOptions) => Promise<T>;
  query: <TRow extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: TRow[]; rowCount: number | null }>;
}

export interface CreateEventResponse {
  eventId: string;
  venueId: number;
  name: string;
  status: 'draft';
  startsAt: string;
  saleStartsAt: string;
  maxTicketsPerUser: number;
  holdTtlSeconds: number;
  waitingRoomEnabled: boolean;
}

export interface CreateEventAreaResponse {
  areaId: number;
  eventId: string;
  name: string;
  type: 'seated' | 'standing';
  priceAmount: number;
  currency: string;
  seatCount?: number;
  ticketTierId?: number;
  capacity?: number;
}

export interface PublishEventResponse {
  eventId: string;
  status: 'on_sale';
  warmedTiers: number;
}

export interface RefundOrderResponse {
  orderId: string;
  status: 'refunded';
}

export interface EventInventoryAreaSummary {
  areaId: number;
  name: string;
  type: 'seated' | 'standing';
  priceAmount: number;
  currency: string;
  seated?: {
    available: number;
    held: number;
    sold: number;
    blocked: number;
  };
  standing?: {
    ticketTierId: number;
    capacity: number;
    heldQty: number;
    soldQty: number;
    remaining: number;
  };
}

export interface EventInventoryResponse {
  eventId: string;
  name: string;
  status: string;
  areas: EventInventoryAreaSummary[];
}

interface InsertedEventRow extends Record<string, unknown> {
  event_id: string;
  event_public_id: string;
  event_name: string;
  event_status: 'draft';
  event_starts_at: Date;
  event_sale_starts_at: Date;
  event_max_tickets_per_user: number;
  event_hold_ttl_seconds: number;
  event_waiting_room_enabled: boolean;
}

interface LockedEventRow extends Record<string, unknown> {
  event_id: string;
  event_public_id: string;
  event_name: string;
  event_status: string;
}

interface TierWarmRow extends Record<string, unknown> {
  ticket_tier_id: string;
  remaining: number;
}

interface LockedRefundOrderRow extends Record<string, unknown> {
  booking_order_id: string;
  booking_order_public_id: string;
  user_id: string;
  event_id: string;
  event_public_id: string;
  booking_order_status: BookingOrderStatus;
  booking_order_total_amount: string;
  booking_order_currency: string;
}

interface RefundSeatHoldRow extends Record<string, unknown> {
  seat_hold_id: string;
  event_seat_id: string;
  seat_hold_status: string;
}

interface RefundTierHoldRow extends Record<string, unknown> {
  tier_hold_id: string;
  ticket_tier_id: string;
  tier_hold_qty: number;
  tier_hold_status: string;
}

interface RefundPaymentRow extends Record<string, unknown> {
  payment_id: string;
  payment_provider_ref: string;
  payment_status: string;
  payment_amount: string;
  payment_currency: string;
}

interface InventoryRow extends Record<string, unknown> {
  event_area_id: string;
  event_area_name: string;
  event_area_type: 'seated' | 'standing';
  event_area_price_amount: string;
  event_area_currency: string;
  available_seats: number;
  held_seats: number;
  sold_seats: number;
  blocked_seats: number;
  ticket_tier_id: string | null;
  ticket_tier_capacity: number | null;
  ticket_tier_held_qty: number | null;
  ticket_tier_sold_qty: number | null;
}

@Injectable()
export class AdminService {
  private readonly db: AdminDbPort;

  constructor(
    @Inject(IdempotencyService) private readonly idempotencyService: IdempotencyService,
    @Inject(RedisService) private readonly redisService: RedisService,
    @Inject(QueueService) private readonly queueService: QueueService,
    @Optional() @Inject(ADMIN_DB_PORT) dbPort?: AdminDbPort,
  ) {
    this.db = dbPort ?? {
      runTx: runCpTransaction,
      query: async <TRow extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        const res = await getPrimaryPool().query<TRow>(sql, params);
        return { rows: res.rows, rowCount: res.rowCount };
      },
    };
  }

  async createEvent(
    user: AuthenticatedUser,
    input: CreateEventInput,
    idempotencyKey: string,
    ctx: TicketboxRequestContext,
  ): Promise<CreateEventResponse> {
    const leaseResult = await this.idempotencyService.acquireLease({
      scope: 'admin.event.create' as unknown as IdempotencyScope,
      userId: user.userId,
      key: idempotencyKey,
      payload: input,
      lockedBy: `${ctx.instanceId}:${ctx.requestId}`,
      syncCommit: 'on',
    });

    if (leaseResult.kind === 'replay_completed') {
      ctx.idempotentReplayed = true;
      ctx.overrideStatusCode = leaseResult.httpStatus;
      return leaseResult.response as CreateEventResponse;
    }

    if (leaseResult.kind === 'replay_failed') {
      ctx.idempotentReplayed = true;
      throw this.idempotencyService.buildReplayFailureError(leaseResult);
    }

    const { lease } = leaseResult;

    try {
      return await this.db.runTx(
        async (client) => {
          const venueRes = await client.query<{ venue_id: string }>(
            `SELECT venue_id FROM venue WHERE venue_id = $1`,
            [input.venueId.toString()],
          );
          if (venueRes.rows.length === 0) {
            throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy địa điểm tổ chức', 404);
          }

          const eventPublicId = randomUUID();
          const insertRes = await client.query<InsertedEventRow>(
            `INSERT INTO event (
               event_public_id, venue_id, event_name,
               event_starts_at, event_sale_starts_at, event_status,
               event_max_tickets_per_user, event_hold_ttl_seconds, event_waiting_room_enabled
             )
             VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7, $8)
             RETURNING event_id, event_public_id, event_name, event_status,
                       event_starts_at, event_sale_starts_at,
                       event_max_tickets_per_user, event_hold_ttl_seconds, event_waiting_room_enabled`,
            [
              eventPublicId,
              input.venueId.toString(),
              input.name,
              input.startsAt,
              input.saleStartsAt,
              input.maxTicketsPerUser,
              input.holdTtlSeconds,
              input.waitingRoomEnabled,
            ],
          );

          const row = insertRes.rows[0]!;
          await client.query(
            `INSERT INTO audit_log (
               audit_log_entity_type, audit_log_entity_id,
               audit_log_from_status, audit_log_to_status,
               audit_log_actor, audit_log_request_id, audit_log_metadata
             )
             VALUES ('event', $1, NULL, 'draft', $2, $3, $4::jsonb)`,
            [
              row.event_id,
              `admin:${user.userId.toString()}`,
              ctx.requestId,
              JSON.stringify({ eventPublicId: row.event_public_id }),
            ],
          );

          const response: CreateEventResponse = {
            eventId: row.event_public_id,
            venueId: Number(input.venueId),
            name: row.event_name,
            status: row.event_status,
            startsAt: new Date(row.event_starts_at).toISOString(),
            saleStartsAt: new Date(row.event_sale_starts_at).toISOString(),
            maxTicketsPerUser: row.event_max_tickets_per_user,
            holdTtlSeconds: row.event_hold_ttl_seconds,
            waitingRoomEnabled: row.event_waiting_room_enabled,
          };

          await this.idempotencyService.completeInTransaction(client, lease, 201, response);
          return response;
        },
        { syncCommit: 'on' },
      );
    } catch (error) {
      return this.idempotencyService.handleExecutionError(lease, error);
    }
  }

  async createEventArea(
    user: AuthenticatedUser,
    eventPublicId: string,
    input: CreateEventAreaInput,
    idempotencyKey: string,
    ctx: TicketboxRequestContext,
  ): Promise<CreateEventAreaResponse> {
    const leaseResult = await this.idempotencyService.acquireLease({
      scope: 'admin.area.create' as unknown as IdempotencyScope,
      userId: user.userId,
      key: idempotencyKey,
      payload: { eventId: eventPublicId, ...input },
      lockedBy: `${ctx.instanceId}:${ctx.requestId}`,
      syncCommit: 'on',
    });

    if (leaseResult.kind === 'replay_completed') {
      ctx.idempotentReplayed = true;
      ctx.overrideStatusCode = leaseResult.httpStatus;
      return leaseResult.response as CreateEventAreaResponse;
    }

    if (leaseResult.kind === 'replay_failed') {
      ctx.idempotentReplayed = true;
      throw this.idempotencyService.buildReplayFailureError(leaseResult);
    }

    const { lease } = leaseResult;

    try {
      return await this.db.runTx(
        async (client) => {
          const eventRes = await client.query<LockedEventRow>(
            `SELECT event_id, event_public_id, event_name, event_status
             FROM event
             WHERE event_public_id = $1`,
            [eventPublicId],
          );
          const event = eventRes.rows[0];
          if (!event) {
            throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy sự kiện', 404);
          }

          let areaId: string;
          try {
            const areaRes = await client.query<{ event_area_id: string }>(
              `INSERT INTO event_area (
                 event_id, event_area_name, event_area_type,
                 event_area_price_amount, event_area_currency
               )
               VALUES ($1, $2, $3, $4, $5)
               RETURNING event_area_id`,
              [
                event.event_id,
                input.name,
                input.type,
                input.priceAmount.toString(),
                input.currency,
              ],
            );
            areaId = areaRes.rows[0]!.event_area_id;
          } catch (error) {
            if (getPgErrorCode(error) === '23505') {
              throw new DomainError(
                ERROR_CODES.CONCURRENCY_CONFLICT,
                'Tên khu vực đã tồn tại trong sự kiện',
                409,
              );
            }
            throw error;
          }

          let response: CreateEventAreaResponse;
          if (input.type === 'seated') {
            try {
              await client.query(
                `INSERT INTO event_seat (
                   event_area_id, event_id, event_seat_row, event_seat_number
                 )
                 SELECT $1, $2, r.row_label, gs.seat_num
                 FROM unnest($3::text[], $4::int[]) AS r(row_label, seat_count)
                 CROSS JOIN LATERAL generate_series(1, r.seat_count) AS gs(seat_num)`,
                [
                  areaId,
                  event.event_id,
                  input.rows.map((r) => r.row),
                  input.rows.map((r) => r.seats),
                ],
              );
            } catch (error) {
              if (getPgErrorCode(error) === '23505') {
                throw new DomainError(
                  ERROR_CODES.VALIDATION_ERROR,
                  'Danh sách hàng ghế chứa hàng bị trùng lặp',
                  400,
                );
              }
              throw error;
            }

            const seatCount = input.rows.reduce((sum, r) => sum + r.seats, 0);
            response = {
              areaId: Number(areaId),
              eventId: eventPublicId,
              name: input.name,
              type: 'seated',
              priceAmount: input.priceAmount,
              currency: input.currency,
              seatCount,
            };
          } else {
            const tierRes = await client.query<{ ticket_tier_id: string }>(
              `INSERT INTO ticket_tier (
                 event_area_id, event_id, ticket_tier_capacity
               )
               VALUES ($1, $2, $3)
               RETURNING ticket_tier_id`,
              [areaId, event.event_id, input.capacity],
            );
            const ticketTierId = Number(tierRes.rows[0]!.ticket_tier_id);
            response = {
              areaId: Number(areaId),
              ticketTierId,
              eventId: eventPublicId,
              name: input.name,
              type: 'standing',
              priceAmount: input.priceAmount,
              currency: input.currency,
              capacity: input.capacity,
            };
          }

          await this.idempotencyService.completeInTransaction(client, lease, 201, response);
          return response;
        },
        { syncCommit: 'on' },
      );
    } catch (error) {
      return this.idempotencyService.handleExecutionError(lease, error);
    }
  }

  async publishEvent(
    user: AuthenticatedUser,
    eventPublicId: string,
    ctx: TicketboxRequestContext,
  ): Promise<PublishEventResponse> {
    const tiers = await this.db.runTx(
      async (client) => {
        const eventRes = await client.query<LockedEventRow>(
          `SELECT event_id, event_public_id, event_name, event_status
           FROM event
           WHERE event_public_id = $1
           FOR UPDATE`,
          [eventPublicId],
        );

        const event = eventRes.rows[0];
        if (!event) {
          throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy sự kiện', 404);
        }

        if (event.event_status !== 'draft') {
          throw new DomainError(
            ERROR_CODES.INVALID_STATE_TRANSITION,
            `Không thể mở bán sự kiện đang ở trạng thái ${event.event_status}`,
            409,
            { currentStatus: event.event_status },
          );
        }

        await client.query(
          `UPDATE event
           SET event_status = 'on_sale',
               updated_at = NOW()
           WHERE event_id = $1`,
          [event.event_id],
        );

        const tierRes = await client.query<TierWarmRow>(
          `SELECT ticket_tier_id,
                  GREATEST(0, ticket_tier_capacity - ticket_tier_sold_qty - ticket_tier_held_qty)::int AS remaining
           FROM ticket_tier
           WHERE event_id = $1
           ORDER BY ticket_tier_id ASC`,
          [event.event_id],
        );

        await client.query(
          `INSERT INTO audit_log (
             audit_log_entity_type, audit_log_entity_id,
             audit_log_from_status, audit_log_to_status,
             audit_log_actor, audit_log_request_id, audit_log_metadata
           )
           VALUES ('event', $1, 'draft', 'on_sale', $2, $3, $4::jsonb)`,
          [
            event.event_id,
            `admin:${user.userId.toString()}`,
            ctx.requestId,
            JSON.stringify({ eventPublicId, tierCount: tierRes.rows.length }),
          ],
        );

        return tierRes.rows;
      },
      { syncCommit: 'on' },
    );

    try {
      const redis = await this.redisService.ensureConnected();
      await Promise.all([
        ...tiers.map((tier) =>
          redis.set(REDIS_KEYS.tierGate(eventPublicId, tier.ticket_tier_id), String(tier.remaining)),
        ),
        redis.del(REDIS_KEYS.seatMapLatest(eventPublicId)),
      ]);
    } catch (redisErr) {
      apiLogger.warn(
        {
          err: redisErr instanceof Error ? redisErr.message : String(redisErr),
          eventId: eventPublicId,
          requestId: ctx.requestId,
        },
        'Best-effort Redis warm/cache invalidation failed during event publish',
      );
    }

    return {
      eventId: eventPublicId,
      status: 'on_sale',
      warmedTiers: tiers.length,
    };
  }

  async refundOrder(
    user: AuthenticatedUser,
    orderPublicId: string,
    input: RefundOrderInput,
    idempotencyKey: string,
    ctx: TicketboxRequestContext,
  ): Promise<RefundOrderResponse> {
    const leaseResult = await this.idempotencyService.acquireLease({
      scope: 'admin.order.refund' as unknown as IdempotencyScope,
      userId: user.userId,
      key: idempotencyKey,
      payload: { orderId: orderPublicId, reason: input.reason },
      lockedBy: `${ctx.instanceId}:${ctx.requestId}`,
      syncCommit: 'remote_apply',
    });

    if (leaseResult.kind === 'replay_completed') {
      ctx.idempotentReplayed = true;
      ctx.overrideStatusCode = leaseResult.httpStatus;
      return leaseResult.response as RefundOrderResponse;
    }

    if (leaseResult.kind === 'replay_failed') {
      ctx.idempotentReplayed = true;
      throw this.idempotencyService.buildReplayFailureError(leaseResult);
    }

    const { lease } = leaseResult;

    try {
      return await this.db.runTx(
        async (client) => {
          const orderRes = await client.query<LockedRefundOrderRow>(
            `SELECT o.booking_order_id, o.booking_order_public_id, o.user_id, o.event_id,
                    e.event_public_id, o.booking_order_status,
                    o.booking_order_total_amount, o.booking_order_currency
             FROM booking_order o
             JOIN event e ON e.event_id = o.event_id
             WHERE o.booking_order_public_id = $1
             FOR UPDATE OF o`,
            [orderPublicId],
          );

          const order = orderRes.rows[0];
          if (!order) {
            throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy đơn hàng', 404);
          }

          const response: RefundOrderResponse = {
            orderId: orderPublicId,
            status: 'refunded',
          };

          if (order.booking_order_status === 'refunded') {
            await this.idempotencyService.completeInTransaction(client, lease, 200, response);
            return response;
          }

          if (
            order.booking_order_status !== 'confirmed' &&
            order.booking_order_status !== 'payment_received_seat_lost'
          ) {
            throw new DomainError(
              ERROR_CODES.INVALID_STATE_TRANSITION,
              `Không thể hoàn tiền đơn đang ở trạng thái ${order.booking_order_status}`,
              409,
              { currentStatus: order.booking_order_status },
            );
          }

          const [seatHoldsRes, tierHoldsRes, paymentRes] = await Promise.all([
            client.query<RefundSeatHoldRow>(
              `SELECT seat_hold_id, event_seat_id, seat_hold_status
               FROM seat_hold
               WHERE booking_order_id = $1
               ORDER BY event_seat_id ASC
               FOR UPDATE`,
              [order.booking_order_id],
            ),
            client.query<RefundTierHoldRow>(
              `SELECT tier_hold_id, ticket_tier_id, tier_hold_qty, tier_hold_status
               FROM tier_hold
               WHERE booking_order_id = $1
               ORDER BY ticket_tier_id ASC
               FOR UPDATE`,
              [order.booking_order_id],
            ),
            client.query<RefundPaymentRow>(
              `SELECT payment_id, payment_provider_ref, payment_status,
                      payment_amount, payment_currency
               FROM payment
               WHERE booking_order_id = $1
               ORDER BY payment_id DESC
               LIMIT 1
               FOR UPDATE`,
              [order.booking_order_id],
            ),
          ]);

          const releasableSeatHolds = seatHoldsRes.rows.filter(
            (h) =>
              h.seat_hold_status === 'confirmed' ||
              h.seat_hold_status === 'active' ||
              h.seat_hold_status === 'payment_pending',
          );
          const releasedSeatIds: string[] = [];

          if (releasableSeatHolds.length > 0) {
            const seatHoldIds = releasableSeatHolds.map((h) => h.seat_hold_id);
            const seatIds = releasableSeatHolds.map((h) => h.event_seat_id);

            // Chuyển seat_hold -> released TRƯỚC khi chuyển event_seat -> available (uq_seat_hold__active_seat)
            await client.query(
              `UPDATE seat_hold
               SET seat_hold_status = 'released', updated_at = NOW()
               WHERE seat_hold_id = ANY($1::bigint[])`,
              [seatHoldIds],
            );

            await client.query(
              `UPDATE event_seat
               SET event_seat_status = 'available',
                   event_seat_version = event_seat_version + 1,
                   updated_at = NOW()
               WHERE event_seat_id = ANY($1::bigint[])
                 AND event_seat_status IN ('sold', 'held')`,
              [seatIds],
            );

            releasedSeatIds.push(...seatIds);
          }

          const releasableTierHolds = tierHoldsRes.rows.filter(
            (h) =>
              h.tier_hold_status === 'confirmed' ||
              h.tier_hold_status === 'active' ||
              h.tier_hold_status === 'payment_pending',
          );
          const tierChanges: Array<{ ticketTierId: number; soldDelta: number; heldDelta: number }> = [];
          let releasedTierTotal = 0;

          if (releasableTierHolds.length > 0) {
            const tierHoldIds = releasableTierHolds.map((h) => h.tier_hold_id);
            await client.query(
              `UPDATE tier_hold
               SET tier_hold_status = 'released', updated_at = NOW()
               WHERE tier_hold_id = ANY($1::bigint[])`,
              [tierHoldIds],
            );

            const deltaByTier = new Map<bigint, { sold: number; held: number }>();
            for (const hold of releasableTierHolds) {
              const tierId = BigInt(hold.ticket_tier_id);
              const prev = deltaByTier.get(tierId) ?? { sold: 0, held: 0 };
              if (hold.tier_hold_status === 'confirmed') {
                prev.sold += hold.tier_hold_qty;
              } else {
                prev.held += hold.tier_hold_qty;
              }
              deltaByTier.set(tierId, prev);
              releasedTierTotal += hold.tier_hold_qty;
            }

            const sortedTierIds = sortLockIdsAscending(Array.from(deltaByTier.keys()));
            for (const tierId of sortedTierIds) {
              const delta = deltaByTier.get(tierId) ?? { sold: 0, held: 0 };
              await client.query(
                `UPDATE ticket_tier
                 SET ticket_tier_sold_qty = GREATEST(0, ticket_tier_sold_qty - $2),
                     ticket_tier_held_qty = GREATEST(0, ticket_tier_held_qty - $3),
                     ticket_tier_version = ticket_tier_version + 1,
                     updated_at = NOW()
                 WHERE ticket_tier_id = $1`,
                [tierId.toString(), delta.sold, delta.held],
              );
              tierChanges.push({
                ticketTierId: Number(tierId),
                soldDelta: -delta.sold,
                heldDelta: -delta.held,
              });
            }
          }

          await client.query(
            `UPDATE ticket
             SET ticket_status = 'void', updated_at = NOW()
             WHERE booking_order_id = $1
               AND ticket_status <> 'void'`,
            [order.booking_order_id],
          );

          const totalReleasedQty = releasedSeatIds.length + releasedTierTotal;
          if (totalReleasedQty > 0) {
            await client.query(
              `UPDATE user_event_quota
               SET user_event_quota_used_qty = GREATEST(0, user_event_quota_used_qty - $3),
                   updated_at = NOW()
               WHERE user_id = $1 AND event_id = $2`,
              [order.user_id, order.event_id, totalReleasedQty],
            );
          }

          const payment = paymentRes.rows[0];
          if (payment) {
            await client.query(
              `UPDATE payment
               SET payment_status = 'refunded', updated_at = NOW()
               WHERE payment_id = $1 AND payment_status = 'succeeded'`,
              [payment.payment_id],
            );
          }

          await client.query(
            `UPDATE booking_order
             SET booking_order_status = 'refunded',
                 booking_order_version = booking_order_version + 1,
                 updated_at = NOW()
             WHERE booking_order_id = $1`,
            [order.booking_order_id],
          );

          await client.query(
            `INSERT INTO outbox_event (
               outbox_event_aggregate_type, outbox_event_aggregate_id,
               outbox_event_type, outbox_event_payload
             )
             VALUES ('payment', $1, 'payment.refund_requested', $2::jsonb)`,
            [
              payment?.payment_id ?? order.booking_order_id,
              JSON.stringify({
                orderId: orderPublicId,
                bookingOrderId: order.booking_order_id,
                ...(payment
                  ? {
                      paymentId: payment.payment_id,
                      providerRef: payment.payment_provider_ref,
                    }
                  : {}),
                amount: Number(payment?.payment_amount ?? order.booking_order_total_amount),
                currency: payment?.payment_currency ?? order.booking_order_currency,
                reason: input.reason,
              }),
            ],
          );

          if (releasedSeatIds.length > 0) {
            await client.query(
              `INSERT INTO outbox_event (
                 outbox_event_aggregate_type, outbox_event_aggregate_id,
                 outbox_event_type, outbox_event_payload
               )
               VALUES ('event', $1, 'seat.changed', $2::jsonb)`,
              [
                order.event_id,
                JSON.stringify({
                  eventId: order.event_public_id,
                  orderId: orderPublicId,
                  changes: releasedSeatIds.map((id) => ({
                    eventSeatId: Number(id),
                    status: 'available',
                  })),
                }),
              ],
            );
          }

          if (tierChanges.length > 0) {
            await client.query(
              `INSERT INTO outbox_event (
                 outbox_event_aggregate_type, outbox_event_aggregate_id,
                 outbox_event_type, outbox_event_payload
               )
               VALUES ('event', $1, 'tier.changed', $2::jsonb)`,
              [
                order.event_id,
                JSON.stringify({
                  eventId: order.event_public_id,
                  orderId: orderPublicId,
                  changes: tierChanges.map((t) => ({
                    ticketTierId: t.ticketTierId,
                    ...(t.soldDelta !== 0 ? { soldDelta: t.soldDelta } : {}),
                    ...(t.heldDelta !== 0 ? { heldDelta: t.heldDelta } : {}),
                  })),
                }),
              ],
            );
          }

          await client.query(
            `INSERT INTO audit_log (
               audit_log_entity_type, audit_log_entity_id,
               audit_log_from_status, audit_log_to_status,
               audit_log_actor, audit_log_request_id, audit_log_metadata
             )
             VALUES ('booking_order', $1, $2, 'refunded', $3, $4, $5::jsonb)`,
            [
              order.booking_order_id,
              order.booking_order_status,
              `admin:${user.userId.toString()}`,
              ctx.requestId,
              JSON.stringify({
                reason: input.reason,
                releasedSeatCount: releasedSeatIds.length,
                releasedTierQty: releasedTierTotal,
              }),
            ],
          );

          await this.idempotencyService.completeInTransaction(client, lease, 200, response);
          return response;
        },
        { syncCommit: 'remote_apply' },
      );
    } catch (error) {
      return this.idempotencyService.handleExecutionError(lease, error);
    }
  }

  async getEventInventory(eventPublicId: string): Promise<EventInventoryResponse> {
    try {
      const eventRes = await this.db.query<LockedEventRow>(
        `SELECT event_id, event_public_id, event_name, event_status
         FROM event
         WHERE event_public_id = $1`,
        [eventPublicId],
      );
      const event = eventRes.rows[0];
      if (!event) {
        throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy sự kiện', 404);
      }

      const rowsRes = await this.db.query<InventoryRow>(
        `SELECT a.event_area_id, a.event_area_name, a.event_area_type,
                a.event_area_price_amount, a.event_area_currency,
                COUNT(s.event_seat_id) FILTER (WHERE s.event_seat_status = 'available')::int AS available_seats,
                COUNT(s.event_seat_id) FILTER (WHERE s.event_seat_status = 'held')::int AS held_seats,
                COUNT(s.event_seat_id) FILTER (WHERE s.event_seat_status = 'sold')::int AS sold_seats,
                COUNT(s.event_seat_id) FILTER (WHERE s.event_seat_status = 'blocked')::int AS blocked_seats,
                t.ticket_tier_id, t.ticket_tier_capacity, t.ticket_tier_held_qty, t.ticket_tier_sold_qty
         FROM event_area a
         LEFT JOIN event_seat s ON s.event_area_id = a.event_area_id
         LEFT JOIN ticket_tier t ON t.event_area_id = a.event_area_id
         WHERE a.event_id = $1
         GROUP BY a.event_area_id, t.ticket_tier_id
         ORDER BY a.event_area_id ASC`,
        [event.event_id],
      );

      const areas: EventInventoryAreaSummary[] = rowsRes.rows.map((row) => {
        const base: EventInventoryAreaSummary = {
          areaId: Number(row.event_area_id),
          name: row.event_area_name,
          type: row.event_area_type,
          priceAmount: Number(row.event_area_price_amount),
          currency: row.event_area_currency,
        };

        if (row.event_area_type === 'seated') {
          base.seated = {
            available: Number(row.available_seats),
            held: Number(row.held_seats),
            sold: Number(row.sold_seats),
            blocked: Number(row.blocked_seats),
          };
        } else if (row.ticket_tier_id !== null) {
          const capacity = Number(row.ticket_tier_capacity ?? 0);
          const heldQty = Number(row.ticket_tier_held_qty ?? 0);
          const soldQty = Number(row.ticket_tier_sold_qty ?? 0);
          base.standing = {
            ticketTierId: Number(row.ticket_tier_id),
            capacity,
            heldQty,
            soldQty,
            remaining: Math.max(0, capacity - soldQty - heldQty),
          };
        }

        return base;
      });

      return {
        eventId: event.event_public_id,
        name: event.event_name,
        status: event.event_status,
        areas,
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

  async triggerReconciliation(
    user: AuthenticatedUser,
    input: TriggerReconciliationInput,
    ctx: TicketboxRequestContext,
  ): Promise<{ jobId: string }> {
    try {
      const jobId = await this.queueService.enqueueReconciliation({
        scope: input.scope,
        eventId: input.eventId,
        requestedBy: `${user.role}:${user.userId.toString()}`,
        requestId: ctx.requestId,
      });
      return { jobId };
    } catch (error) {
      apiLogger.warn(
        {
          err: error instanceof Error ? error.message : String(error),
          requestId: ctx.requestId,
        },
        'Failed to enqueue reconciliation job',
      );
      throw new DomainError(
        ERROR_CODES.SERVICE_BUSY,
        'Hàng đợi đối soát tạm thời không khả dụng',
        503,
        undefined,
        { 'Retry-After': '2' },
      );
    }
  }
}
