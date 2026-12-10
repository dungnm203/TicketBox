import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  canTransitionOrder,
  ERROR_CODES,
  type BookingOrderStatus,
  type CreateOrderInput,
  type KeysetPaginationQuery,
  type LockStrategy,
} from '@ticketbox/contracts';
import {
  CommitStatusUnknownError,
  getPrimaryPool,
  runCpTransaction,
  type PgPoolClient,
} from '@ticketbox/database';
import type { TicketboxRequestContext } from '../../../common/context/request-context.js';
import {
  DomainError,
  getPgConstraintName,
  getPgErrorCode,
} from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import { IdempotencyService } from '../../idempotency/application/idempotency.service.js';
import { IdempotencyLeaseLostError } from '../../idempotency/domain/idempotency.types.js';
import { InventoryService } from '../../inventory/application/inventory.service.js';
import {
  LocalConcurrencyGuard,
  REDIS_GATE_PORT,
  type RedisGatePort,
} from '../../inventory/domain/redis-gate.port.js';
import { WaitingRoomService } from '../../waiting-room/application/waiting-room.service.js';
import type {
  CancelOrderResponse,
  CheckoutOrderResponse,
  CreateOrderResponse,
  MyTicketItem,
  OrderDetailResponse,
  OrderItem,
  OrderSummaryItem,
  PaginatedResponse,
} from '../domain/booking.types.js';
import { PaymentGatewayService } from './payment-gateway.service.js';

interface EventRow {
  event_id: string;
  event_public_id: string;
  event_status: string;
  event_max_tickets_per_user: number;
  event_hold_ttl_seconds: number;
}

interface InsertedOrderRow {
  booking_order_id: string;
  booking_order_public_id: string;
  booking_order_status: BookingOrderStatus;
  booking_order_expires_at: Date;
}

interface OrderReadRow {
  booking_order_id: string;
  booking_order_public_id: string;
  event_public_id: string;
  booking_order_status: BookingOrderStatus;
  booking_order_total_amount: string;
  booking_order_currency: string;
  booking_order_expires_at: Date;
  booking_order_payment_deadline_at: Date | null;
  created_at: Date;
}

interface OrderSeatHoldItemRow {
  event_seat_id: string;
  seat_hold_price_amount: string;
  event_seat_row: string;
  event_seat_number: number;
  event_area_name: string;
}

interface OrderTierHoldItemRow {
  ticket_tier_id: string;
  tier_hold_qty: number;
  tier_hold_unit_price_amount: string;
}

interface LockedOrderForCheckoutRow {
  booking_order_id: string;
  booking_order_public_id: string;
  booking_order_status: BookingOrderStatus;
  booking_order_total_amount: string;
  booking_order_currency: string;
  booking_order_expires_at: Date;
  booking_order_payment_deadline_at: Date | null;
  is_expired: boolean;
  is_payment_expired: boolean;
}

interface LockedOrderForCancelRow {
  booking_order_id: string;
  event_id: string;
  event_public_id: string;
  booking_order_status: BookingOrderStatus;
}

interface PaymentRow {
  payment_id: string;
  payment_provider_ref: string;
  payment_amount: string;
  payment_currency: string;
}

interface TicketReadRow {
  ticket_id: string;
  ticket_code: string;
  booking_order_public_id: string;
  event_public_id: string;
  ticket_status: string;
  ticket_issued_at: Date;
  event_seat_id: string | null;
  event_seat_row: string | null;
  event_seat_number: number | null;
  seat_area_name: string | null;
  ticket_tier_id: string | null;
  tier_area_name: string | null;
}

@Injectable()
export class BookingService {
  constructor(
    @Inject(IdempotencyService) private readonly idempotencyService: IdempotencyService,
    @Inject(InventoryService) private readonly inventoryService: InventoryService,
    @Inject(PaymentGatewayService) private readonly paymentGatewayService: PaymentGatewayService,
    @Optional() @Inject(WaitingRoomService) private readonly waitingRoomService?: WaitingRoomService,
    @Optional() @Inject(REDIS_GATE_PORT) private readonly redisGate?: RedisGatePort,
    @Optional()
    @Inject(LocalConcurrencyGuard)
    private readonly localConcurrencyGuard?: LocalConcurrencyGuard,
    @Optional() @Inject(MetricsService) private readonly metricsService?: MetricsService,
  ) {}

  async createOrder(
    user: AuthenticatedUser,
    input: CreateOrderInput,
    idempotencyKey: string,
    lockStrategy: LockStrategy,
    ctx: TicketboxRequestContext,
    admissionToken?: string,
  ): Promise<CreateOrderResponse> {
    const leaseResult = await this.idempotencyService.acquireLease({
      scope: 'order.create',
      userId: user.userId,
      key: idempotencyKey,
      payload: input,
      lockedBy: `${ctx.instanceId}:${ctx.requestId}`,
      syncCommit: 'on',
    });

    if (leaseResult.kind === 'replay_completed') {
      ctx.idempotentReplayed = true;
      ctx.overrideStatusCode = leaseResult.httpStatus;
      return leaseResult.response as CreateOrderResponse;
    }

    if (leaseResult.kind === 'replay_failed') {
      ctx.idempotentReplayed = true;
      throw this.idempotencyService.buildReplayFailureError(leaseResult);
    }

    const { lease } = leaseResult;
    const isolation = lockStrategy === 'serializable_ssi' ? 'SERIALIZABLE' : 'READ COMMITTED';
    let gateAcquired = false;
    let localRelease: (() => void) | undefined;
    let earlyReleased = false;
    const tierGateItems = input.tiers.map((t) => ({
      ticketTierId: t.ticketTierId,
      quantity: t.quantity,
    }));

    try {
      const wrCheckRes = await getPrimaryPool().query<{ event_waiting_room_enabled: boolean }>(
        `SELECT event_waiting_room_enabled
         FROM event
         WHERE event_public_id = $1`,
        [input.eventId],
      );

      if (wrCheckRes.rows[0]?.event_waiting_room_enabled === true && this.waitingRoomService) {
        try {
          await this.waitingRoomService.verifyAndConsumeAdmissionToken(
            admissionToken,
            user.userId,
            input.eventId,
          );
        } catch (wrError) {
          earlyReleased = true;
          await this.idempotencyService.releaseLease(lease);
          this.metricsService?.recordBookingAttempt(lockStrategy, 'error');
          throw wrError;
        }
      }

      if (lockStrategy === 'redis_gate_db_commit' && tierGateItems.length > 0 && this.redisGate) {
        const gateRes = await this.redisGate.acquireTiers(input.eventId, tierGateItems);
        if (gateRes.status === 'sold_out') {
          earlyReleased = true;
          await this.idempotencyService.releaseLease(lease);
          this.metricsService?.recordBookingAttempt(lockStrategy, 'conflict');
          throw new DomainError(ERROR_CODES.SOLD_OUT, 'Khu vực vé đứng đã hết vé', 409, {
            ticketTierId: Number(gateRes.ticketTierId),
          });
        }
        if (gateRes.status === 'fallback') {
          this.metricsService?.recordRedisFallback('cp', gateRes.reason);
          localRelease = this.localConcurrencyGuard?.acquireOrThrow();
        } else {
          gateAcquired = true;
        }
      }

      let response: CreateOrderResponse;
      try {
        response = await this.inventoryService.executeWithConcurrencyRetry(() =>
          runCpTransaction(
          async (client) => {
            const event = await this.loadOnSaleEvent(client, input.eventId);
            const eventId = BigInt(event.event_id);

            const totalRequestedQty =
              input.seats.length + input.tiers.reduce((sum, item) => sum + item.quantity, 0);
            if (totalRequestedQty > event.event_max_tickets_per_user) {
              throw new DomainError(
                ERROR_CODES.TICKET_LIMIT_EXCEEDED,
                `Vượt quá giới hạn tối đa ${event.event_max_tickets_per_user} vé cho mỗi người dùng`,
                409,
                { limit: event.event_max_tickets_per_user, requested: totalRequestedQty },
              );
            }

            // Thứ tự khóa chuẩn toàn cục (DAG): event_seat ASC -> ticket_tier ASC -> user_event_quota
            const reservedSeats = await this.inventoryService.reserveSeats(
              client,
              eventId,
              input.seats,
              lockStrategy,
            );
            const reservedTiers = await this.inventoryService.reserveTiers(
              client,
              eventId,
              input.tiers,
            );
            await this.inventoryService.reserveUserQuota(
              client,
              user.userId,
              eventId,
              totalRequestedQty,
              event.event_max_tickets_per_user,
            );

            const currency =
              reservedSeats[0]?.currency ?? reservedTiers[0]?.currency ?? 'VND';
            let totalAmount = 0n;
            for (const seat of reservedSeats) {
              totalAmount += seat.priceAmount;
            }
            for (const tier of reservedTiers) {
              totalAmount += tier.unitPriceAmount * BigInt(tier.quantity);
            }

            const orderPublicId = randomUUID();
            const orderRes = await client.query<InsertedOrderRow>(
              `INSERT INTO booking_order (
                 booking_order_public_id, user_id, event_id,
                 booking_order_status, booking_order_total_amount, booking_order_currency,
                 booking_order_expires_at
               )
               VALUES (
                 $1, $2, $3,
                 'pending', $4, $5,
                 NOW() + make_interval(secs => $6)
               )
               RETURNING booking_order_id, booking_order_public_id, booking_order_status, booking_order_expires_at`,
              [
                orderPublicId,
                user.userId.toString(),
                eventId.toString(),
                totalAmount.toString(),
                currency,
                event.event_hold_ttl_seconds,
              ],
            );

            const orderRow = orderRes.rows[0]!;
            const bookingOrderId = BigInt(orderRow.booking_order_id);
            const expiresAt = new Date(orderRow.booking_order_expires_at);

            if (reservedSeats.length > 0) {
              try {
                await client.query(
                  `INSERT INTO seat_hold (
                     booking_order_id, event_seat_id, user_id,
                     seat_hold_status, seat_hold_price_amount, seat_hold_expires_at
                   )
                   SELECT $1, seat_id, $2, 'active', price_amount, $3
                   FROM unnest($4::bigint[], $5::bigint[]) AS s(seat_id, price_amount)`,
                  [
                    bookingOrderId.toString(),
                    user.userId.toString(),
                    expiresAt.toISOString(),
                    reservedSeats.map((s) => s.eventSeatId.toString()),
                    reservedSeats.map((s) => s.priceAmount.toString()),
                  ],
                );
              } catch (error) {
                if (
                  getPgErrorCode(error) === '23505' &&
                  getPgConstraintName(error) === 'uq_seat_hold__active_seat'
                ) {
                  throw new DomainError(
                    ERROR_CODES.SEAT_ALREADY_HELD,
                    'Ghế vừa được người khác giữ',
                    409,
                  );
                }
                throw error;
              }
            }

            if (reservedTiers.length > 0) {
              await client.query(
                `INSERT INTO tier_hold (
                   booking_order_id, ticket_tier_id, tier_hold_qty,
                   tier_hold_status, tier_hold_unit_price_amount, tier_hold_expires_at
                 )
                 SELECT $1, tier_id, qty, 'active', unit_price, $2
                 FROM unnest($3::bigint[], $4::int[], $5::bigint[]) AS t(tier_id, qty, unit_price)`,
                [
                  bookingOrderId.toString(),
                  expiresAt.toISOString(),
                  reservedTiers.map((t) => t.ticketTierId.toString()),
                  reservedTiers.map((t) => t.quantity),
                  reservedTiers.map((t) => t.unitPriceAmount.toString()),
                ],
              );
            }

            if (reservedSeats.length > 0) {
              await client.query(
                `INSERT INTO outbox_event (
                   outbox_event_aggregate_type, outbox_event_aggregate_id,
                   outbox_event_type, outbox_event_payload
                 )
                 VALUES ('event', $1, 'seat.changed', $2::jsonb)`,
                [
                  eventId.toString(),
                  JSON.stringify({
                    eventId: event.event_public_id,
                    orderId: orderRow.booking_order_public_id,
                    changes: reservedSeats.map((s) => ({
                      eventSeatId: Number(s.eventSeatId),
                      status: 'held',
                    })),
                  }),
                ],
              );
            }

            if (reservedTiers.length > 0) {
              await client.query(
                `INSERT INTO outbox_event (
                   outbox_event_aggregate_type, outbox_event_aggregate_id,
                   outbox_event_type, outbox_event_payload
                 )
                 VALUES ('event', $1, 'tier.changed', $2::jsonb)`,
                [
                  eventId.toString(),
                  JSON.stringify({
                    eventId: event.event_public_id,
                    orderId: orderRow.booking_order_public_id,
                    changes: reservedTiers.map((t) => ({
                      ticketTierId: Number(t.ticketTierId),
                      heldDelta: t.quantity,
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
               VALUES ('booking_order', $1, NULL, 'pending', $2, $3, $4::jsonb)`,
              [
                bookingOrderId.toString(),
                `user:${user.userId.toString()}`,
                ctx.requestId,
                JSON.stringify({
                  lockStrategy,
                  seatCount: reservedSeats.length,
                  tierCount: reservedTiers.length,
                  totalQty: totalRequestedQty,
                }),
              ],
            );

            const items: OrderItem[] = [
              ...reservedSeats.map((seat) => ({
                type: 'seat' as const,
                eventSeatId: Number(seat.eventSeatId),
                label: `${seat.areaName} ${seat.row}-${seat.seatNumber}`,
                priceAmount: Number(seat.priceAmount),
              })),
              ...reservedTiers.map((tier) => ({
                type: 'tier' as const,
                ticketTierId: Number(tier.ticketTierId),
                quantity: tier.quantity,
                unitPriceAmount: Number(tier.unitPriceAmount),
              })),
            ];

            const response: CreateOrderResponse = {
              orderId: orderRow.booking_order_public_id,
              status: orderRow.booking_order_status,
              expiresAt: expiresAt.toISOString(),
              totalAmount: Number(totalAmount),
              currency,
              items,
            };

            // Đóng dấu idempotency_record = completed TRONG CÙNG TX1 kèm fencing token
            await this.idempotencyService.completeInTransaction(client, lease, 201, response);

            return response;
          },
          { isolation, syncCommit: 'on' },
        ),
        );
      } finally {
        localRelease?.();
      }

      this.metricsService?.recordBookingAttempt(lockStrategy, 'held');
      return response;
    } catch (error) {
      if (earlyReleased) {
        throw error;
      }

      const isUnknownCommit =
        error instanceof CommitStatusUnknownError ||
        (error instanceof DomainError && error.code === ERROR_CODES.COMMIT_STATUS_UNKNOWN);
      const isLeaseLost = error instanceof IdempotencyLeaseLostError;

      if (error instanceof CommitStatusUnknownError) {
        this.metricsService?.recordCommitStatusUnknown('order.create', error.reason);
      }

      if (gateAcquired && this.redisGate && !isUnknownCommit && !isLeaseLost) {
        await this.redisGate.compensateTiers(input.eventId, tierGateItems);
      }

      if (error instanceof DomainError && error.status === 409) {
        this.metricsService?.recordBookingAttempt(lockStrategy, 'conflict');
      } else {
        this.metricsService?.recordBookingAttempt(lockStrategy, 'error');
      }

      return this.idempotencyService.handleExecutionError(lease, error);
    }
  }

  async getOrderByPublicId(
    user: AuthenticatedUser,
    orderPublicId: string,
  ): Promise<OrderDetailResponse> {
    const pool = getPrimaryPool();
    const orderRes = await pool.query<OrderReadRow>(
      `SELECT o.booking_order_id, o.booking_order_public_id, e.event_public_id,
              o.booking_order_status, o.booking_order_total_amount, o.booking_order_currency,
              o.booking_order_expires_at, o.booking_order_payment_deadline_at, o.created_at
       FROM booking_order o
       JOIN event e ON e.event_id = o.event_id
       WHERE o.booking_order_public_id = $1
         AND o.user_id = $2`,
      [orderPublicId, user.userId.toString()],
    );

    const order = orderRes.rows[0];
    if (!order) {
      // Chống IDOR: không phân biệt đơn không tồn tại và đơn thuộc user khác
      throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy đơn hàng', 404);
    }

    const [seatItemsRes, tierItemsRes] = await Promise.all([
      pool.query<OrderSeatHoldItemRow>(
        `SELECT h.event_seat_id, h.seat_hold_price_amount,
                s.event_seat_row, s.event_seat_number, a.event_area_name
         FROM seat_hold h
         JOIN event_seat s ON s.event_seat_id = h.event_seat_id
         JOIN event_area a ON a.event_area_id = s.event_area_id
         WHERE h.booking_order_id = $1
         ORDER BY h.event_seat_id ASC`,
        [order.booking_order_id],
      ),
      pool.query<OrderTierHoldItemRow>(
        `SELECT h.ticket_tier_id, h.tier_hold_qty, h.tier_hold_unit_price_amount
         FROM tier_hold h
         WHERE h.booking_order_id = $1
         ORDER BY h.ticket_tier_id ASC`,
        [order.booking_order_id],
      ),
    ]);

    const items: OrderItem[] = [
      ...seatItemsRes.rows.map((row) => ({
        type: 'seat' as const,
        eventSeatId: Number(row.event_seat_id),
        label: `${row.event_area_name} ${row.event_seat_row}-${row.event_seat_number}`,
        priceAmount: Number(row.seat_hold_price_amount),
      })),
      ...tierItemsRes.rows.map((row) => ({
        type: 'tier' as const,
        ticketTierId: Number(row.ticket_tier_id),
        quantity: row.tier_hold_qty,
        unitPriceAmount: Number(row.tier_hold_unit_price_amount),
      })),
    ];

    return {
      orderId: order.booking_order_public_id,
      eventId: order.event_public_id,
      status: order.booking_order_status,
      totalAmount: Number(order.booking_order_total_amount),
      currency: order.booking_order_currency,
      expiresAt: new Date(order.booking_order_expires_at).toISOString(),
      paymentDeadlineAt: order.booking_order_payment_deadline_at
        ? new Date(order.booking_order_payment_deadline_at).toISOString()
        : null,
      createdAt: new Date(order.created_at).toISOString(),
      items,
    };
  }

  async listMyOrders(
    user: AuthenticatedUser,
    query: KeysetPaginationQuery,
  ): Promise<PaginatedResponse<OrderSummaryItem>> {
    const pool = getPrimaryPool();
    const fetchLimit = query.limit + 1;

    const res =
      query.cursor !== undefined
        ? await pool.query<OrderReadRow>(
            `SELECT o.booking_order_id, o.booking_order_public_id, e.event_public_id,
                    o.booking_order_status, o.booking_order_total_amount, o.booking_order_currency,
                    o.booking_order_expires_at, o.booking_order_payment_deadline_at, o.created_at
             FROM booking_order o
             JOIN event e ON e.event_id = o.event_id
             WHERE o.user_id = $1
               AND o.booking_order_id < $2
             ORDER BY o.booking_order_id DESC
             LIMIT $3`,
            [user.userId.toString(), query.cursor.toString(), fetchLimit],
          )
        : await pool.query<OrderReadRow>(
            `SELECT o.booking_order_id, o.booking_order_public_id, e.event_public_id,
                    o.booking_order_status, o.booking_order_total_amount, o.booking_order_currency,
                    o.booking_order_expires_at, o.booking_order_payment_deadline_at, o.created_at
             FROM booking_order o
             JOIN event e ON e.event_id = o.event_id
             WHERE o.user_id = $1
             ORDER BY o.booking_order_id DESC
             LIMIT $2`,
            [user.userId.toString(), fetchLimit],
          );

    const hasMore = res.rows.length > query.limit;
    const sliced = hasMore ? res.rows.slice(0, query.limit) : res.rows;
    const lastRow = sliced[sliced.length - 1];

    return {
      items: sliced.map((order) => ({
        orderId: order.booking_order_public_id,
        eventId: order.event_public_id,
        status: order.booking_order_status,
        totalAmount: Number(order.booking_order_total_amount),
        currency: order.booking_order_currency,
        expiresAt: new Date(order.booking_order_expires_at).toISOString(),
        paymentDeadlineAt: order.booking_order_payment_deadline_at
          ? new Date(order.booking_order_payment_deadline_at).toISOString()
          : null,
        createdAt: new Date(order.created_at).toISOString(),
      })),
      nextCursor: hasMore && lastRow ? lastRow.booking_order_id : null,
    };
  }

  async listMyTickets(
    user: AuthenticatedUser,
    query: KeysetPaginationQuery,
  ): Promise<PaginatedResponse<MyTicketItem>> {
    const pool = getPrimaryPool();
    const fetchLimit = query.limit + 1;

    const baseSelect = `
      SELECT t.ticket_id, t.ticket_code, o.booking_order_public_id, e.event_public_id,
             t.ticket_status, t.ticket_issued_at,
             s.event_seat_id, s.event_seat_row, s.event_seat_number, sa.event_area_name AS seat_area_name,
             tt.ticket_tier_id, ta.event_area_name AS tier_area_name
      FROM ticket t
      JOIN booking_order o ON o.booking_order_id = t.booking_order_id
      JOIN event e ON e.event_id = o.event_id
      LEFT JOIN event_seat s ON s.event_seat_id = t.event_seat_id
      LEFT JOIN event_area sa ON sa.event_area_id = s.event_area_id
      LEFT JOIN ticket_tier tt ON tt.ticket_tier_id = t.ticket_tier_id
      LEFT JOIN event_area ta ON ta.event_area_id = tt.event_area_id
    `;

    const res =
      query.cursor !== undefined
        ? await pool.query<TicketReadRow>(
            `${baseSelect}
             WHERE o.user_id = $1
               AND t.ticket_id < $2
             ORDER BY t.ticket_id DESC
             LIMIT $3`,
            [user.userId.toString(), query.cursor.toString(), fetchLimit],
          )
        : await pool.query<TicketReadRow>(
            `${baseSelect}
             WHERE o.user_id = $1
             ORDER BY t.ticket_id DESC
             LIMIT $2`,
            [user.userId.toString(), fetchLimit],
          );

    const hasMore = res.rows.length > query.limit;
    const sliced = hasMore ? res.rows.slice(0, query.limit) : res.rows;
    const lastRow = sliced[sliced.length - 1];

    return {
      items: sliced.map((row) => ({
        ticketId: Number(row.ticket_id),
        ticketCode: row.ticket_code,
        orderId: row.booking_order_public_id,
        eventId: row.event_public_id,
        status: row.ticket_status,
        issuedAt: new Date(row.ticket_issued_at).toISOString(),
        seat:
          row.event_seat_id !== null
            ? {
                eventSeatId: Number(row.event_seat_id),
                label: `${row.seat_area_name ?? ''} ${row.event_seat_row ?? ''}-${row.event_seat_number ?? ''}`.trim(),
              }
            : null,
        tier:
          row.ticket_tier_id !== null
            ? {
                ticketTierId: Number(row.ticket_tier_id),
                areaName: row.tier_area_name ?? '',
              }
            : null,
      })),
      nextCursor: hasMore && lastRow ? lastRow.ticket_id : null,
    };
  }

  async checkoutOrder(
    user: AuthenticatedUser,
    orderPublicId: string,
    idempotencyKey: string,
    ctx: TicketboxRequestContext,
  ): Promise<CheckoutOrderResponse> {
    const leaseResult = await this.idempotencyService.acquireLease({
      scope: 'order.checkout',
      userId: user.userId,
      key: idempotencyKey,
      payload: { orderId: orderPublicId },
      lockedBy: `${ctx.instanceId}:${ctx.requestId}`,
      syncCommit: 'on',
    });

    if (leaseResult.kind === 'replay_completed') {
      ctx.idempotentReplayed = true;
      ctx.overrideStatusCode = leaseResult.httpStatus;
      return leaseResult.response as CheckoutOrderResponse;
    }

    if (leaseResult.kind === 'replay_failed') {
      ctx.idempotentReplayed = true;
      throw this.idempotencyService.buildReplayFailureError(leaseResult);
    }

    const { lease } = leaseResult;

    let txResult: {
      paymentId: bigint;
      providerRef: string;
      amount: bigint;
      currency: string;
      paymentDeadlineAt: Date;
    };

    try {
      txResult = await this.inventoryService.executeWithConcurrencyRetry(() =>
        runCpTransaction(
          async (client) => {
            const orderRes = await client.query<LockedOrderForCheckoutRow>(
              `SELECT booking_order_id, booking_order_public_id, booking_order_status,
                      booking_order_total_amount, booking_order_currency,
                      booking_order_expires_at, booking_order_payment_deadline_at,
                      (booking_order_expires_at <= NOW()) AS is_expired,
                      (booking_order_payment_deadline_at IS NOT NULL
                        AND booking_order_payment_deadline_at <= NOW()) AS is_payment_expired
               FROM booking_order
               WHERE booking_order_public_id = $1
                 AND user_id = $2
               FOR UPDATE`,
              [orderPublicId, user.userId.toString()],
            );

            const order = orderRes.rows[0];
            if (!order) {
              throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy đơn hàng', 404);
            }

            if (order.booking_order_status === 'expired') {
              throw new DomainError(ERROR_CODES.HOLD_EXPIRED, 'Thời gian giữ chỗ đã hết hạn', 410);
            }

            if (order.booking_order_status === 'payment_pending') {
              if (order.is_payment_expired) {
                throw new DomainError(
                  ERROR_CODES.HOLD_EXPIRED,
                  'Thời hạn thanh toán của đơn đã hết hạn',
                  410,
                );
              }
              const existingPaymentRes = await client.query<PaymentRow>(
                `SELECT payment_id, payment_provider_ref, payment_amount, payment_currency
                 FROM payment
                 WHERE booking_order_id = $1 AND payment_status = 'initiated'
                 ORDER BY payment_id DESC
                 LIMIT 1`,
                [order.booking_order_id],
              );
              const existingPayment = existingPaymentRes.rows[0];
              if (!existingPayment || !order.booking_order_payment_deadline_at) {
                throw new DomainError(
                  ERROR_CODES.INVALID_STATE_TRANSITION,
                  'Đơn hàng đang ở trạng thái không thể thanh toán lại',
                  409,
                  { currentStatus: order.booking_order_status },
                );
              }
              return {
                paymentId: BigInt(existingPayment.payment_id),
                providerRef: existingPayment.payment_provider_ref,
                amount: BigInt(existingPayment.payment_amount),
                currency: existingPayment.payment_currency,
                paymentDeadlineAt: new Date(order.booking_order_payment_deadline_at),
              };
            }

            if (!canTransitionOrder(order.booking_order_status, 'payment_pending')) {
              throw new DomainError(
                ERROR_CODES.INVALID_STATE_TRANSITION,
                `Không thể chuyển đơn từ trạng thái ${order.booking_order_status} sang payment_pending`,
                409,
                { currentStatus: order.booking_order_status },
              );
            }

            if (order.is_expired) {
              throw new DomainError(ERROR_CODES.HOLD_EXPIRED, 'Thời gian giữ chỗ đã hết hạn', 410);
            }

            // Khóa holds và đảm bảo holds vẫn còn hiệu lực
            const [seatHolds, tierHolds] = await Promise.all([
              client.query<{ seat_hold_id: string; seat_hold_status: string; expired: boolean }>(
                `SELECT seat_hold_id, seat_hold_status, (seat_hold_expires_at <= NOW()) AS expired
                 FROM seat_hold
                 WHERE booking_order_id = $1
                 ORDER BY event_seat_id ASC
                 FOR UPDATE`,
                [order.booking_order_id],
              ),
              client.query<{ tier_hold_id: string; tier_hold_status: string; expired: boolean }>(
                `SELECT tier_hold_id, tier_hold_status, (tier_hold_expires_at <= NOW()) AS expired
                 FROM tier_hold
                 WHERE booking_order_id = $1
                 ORDER BY ticket_tier_id ASC
                 FOR UPDATE`,
                [order.booking_order_id],
              ),
            ]);

            const hasInvalidHold =
              (seatHolds.rows.length === 0 && tierHolds.rows.length === 0) ||
              seatHolds.rows.some((h) => h.seat_hold_status !== 'active' || h.expired) ||
              tierHolds.rows.some((h) => h.tier_hold_status !== 'active' || h.expired);

            if (hasInvalidHold) {
              throw new DomainError(
                ERROR_CODES.HOLD_EXPIRED,
                'Giữ chỗ của đơn hàng đã hết hạn hoặc bị nhả',
                410,
              );
            }

            const updatedOrderRes = await client.query<{
              booking_order_payment_deadline_at: Date;
            }>(
              `UPDATE booking_order
               SET booking_order_status = 'payment_pending',
                   booking_order_payment_deadline_at = LEAST(
                     booking_order_expires_at + INTERVAL '5 minutes',
                     NOW() + INTERVAL '15 minutes'
                   ),
                   booking_order_version = booking_order_version + 1,
                   updated_at = NOW()
               WHERE booking_order_id = $1
                 AND booking_order_status = 'pending'
               RETURNING booking_order_payment_deadline_at`,
              [order.booking_order_id],
            );

            const paymentDeadlineAt = new Date(
              updatedOrderRes.rows[0]!.booking_order_payment_deadline_at,
            );

            if (seatHolds.rows.length > 0) {
              await client.query(
                `UPDATE seat_hold
                 SET seat_hold_status = 'payment_pending',
                     seat_hold_expires_at = $2,
                     updated_at = NOW()
                 WHERE booking_order_id = $1 AND seat_hold_status = 'active'`,
                [order.booking_order_id, paymentDeadlineAt.toISOString()],
              );
            }

            if (tierHolds.rows.length > 0) {
              await client.query(
                `UPDATE tier_hold
                 SET tier_hold_status = 'payment_pending',
                     tier_hold_expires_at = $2,
                     updated_at = NOW()
                 WHERE booking_order_id = $1 AND tier_hold_status = 'active'`,
                [order.booking_order_id, paymentDeadlineAt.toISOString()],
              );
            }

            const providerRef = `PAY_${randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()}`;
            const paymentRes = await client.query<PaymentRow>(
              `INSERT INTO payment (
                 booking_order_id, payment_provider, payment_provider_ref,
                 payment_status, payment_amount, payment_currency
               )
               VALUES ($1, 'mock', $2, 'initiated', $3, $4)
               RETURNING payment_id, payment_provider_ref, payment_amount, payment_currency`,
              [
                order.booking_order_id,
                providerRef,
                order.booking_order_total_amount,
                order.booking_order_currency,
              ],
            );

            const payment = paymentRes.rows[0]!;

            await client.query(
              `INSERT INTO audit_log (
                 audit_log_entity_type, audit_log_entity_id,
                 audit_log_from_status, audit_log_to_status,
                 audit_log_actor, audit_log_request_id, audit_log_metadata
               )
               VALUES ('booking_order', $1, 'pending', 'payment_pending', $2, $3, $4::jsonb)`,
              [
                order.booking_order_id,
                `user:${user.userId.toString()}`,
                ctx.requestId,
                JSON.stringify({ paymentId: Number(payment.payment_id), providerRef }),
              ],
            );

            return {
              paymentId: BigInt(payment.payment_id),
              providerRef: payment.payment_provider_ref,
              amount: BigInt(payment.payment_amount),
              currency: payment.payment_currency,
              paymentDeadlineAt,
            };
          },
          { syncCommit: 'on' },
        ),
      );
    } catch (error) {
      if (error instanceof CommitStatusUnknownError) {
        this.metricsService?.recordCommitStatusUnknown('order.checkout', error.reason);
      }
      return this.idempotencyService.handleExecutionError(lease, error);
    }

    // Gọi cổng thanh toán NGOÀI transaction PostgreSQL (AGENTS.md §4.3 & API_DESIGN §3.5)
    let paymentUrl: string;
    try {
      const session = await this.paymentGatewayService.createPaymentSession({
        paymentId: txResult.paymentId,
        providerRef: txResult.providerRef,
        amount: txResult.amount,
        currency: txResult.currency,
      });
      paymentUrl = session.paymentUrl;
    } catch {
      await this.idempotencyService.releaseLease(lease);
      throw new DomainError(
        ERROR_CODES.SERVICE_BUSY,
        'Không thể tạo liên kết thanh toán lúc này, vui lòng thử lại',
        503,
        undefined,
        { 'Retry-After': '2' },
      );
    }

    const response: CheckoutOrderResponse = {
      orderId: orderPublicId,
      status: 'payment_pending',
      paymentId: Number(txResult.paymentId),
      paymentUrl,
      paymentDeadlineAt: txResult.paymentDeadlineAt.toISOString(),
    };

    await this.idempotencyService.finalizeOutsideTransaction(lease, 200, response, 'on');
    return response;
  }

  async cancelOrder(
    user: AuthenticatedUser,
    orderPublicId: string,
    idempotencyKey: string,
    ctx: TicketboxRequestContext,
  ): Promise<CancelOrderResponse> {
    const leaseResult = await this.idempotencyService.acquireLease({
      scope: 'order.cancel',
      userId: user.userId,
      key: idempotencyKey,
      payload: { orderId: orderPublicId },
      lockedBy: `${ctx.instanceId}:${ctx.requestId}`,
      syncCommit: 'remote_apply',
    });

    if (leaseResult.kind === 'replay_completed') {
      ctx.idempotentReplayed = true;
      ctx.overrideStatusCode = leaseResult.httpStatus;
      return leaseResult.response as CancelOrderResponse;
    }

    if (leaseResult.kind === 'replay_failed') {
      ctx.idempotentReplayed = true;
      throw this.idempotencyService.buildReplayFailureError(leaseResult);
    }

    const { lease } = leaseResult;

    try {
      return await this.inventoryService.executeWithConcurrencyRetry(() =>
        runCpTransaction(
          async (client) => {
            const orderRes = await client.query<LockedOrderForCancelRow>(
              `SELECT o.booking_order_id, o.event_id, e.event_public_id, o.booking_order_status
               FROM booking_order o
               JOIN event e ON e.event_id = o.event_id
               WHERE o.booking_order_public_id = $1
                 AND o.user_id = $2
               FOR UPDATE OF o`,
              [orderPublicId, user.userId.toString()],
            );

            const order = orderRes.rows[0];
            if (!order) {
              throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy đơn hàng', 404);
            }

            const response: CancelOrderResponse = {
              orderId: orderPublicId,
              status: 'cancelled',
            };

            // Hủy lại một đơn đã cancelled luôn idempotent (200 cancelled), không trừ lại tồn kho
            if (order.booking_order_status === 'cancelled') {
              await this.idempotencyService.completeInTransaction(client, lease, 200, response);
              return response;
            }

            if (!canTransitionOrder(order.booking_order_status, 'cancelled')) {
              throw new DomainError(
                ERROR_CODES.INVALID_STATE_TRANSITION,
                `Không thể hủy đơn đang ở trạng thái ${order.booking_order_status}`,
                409,
                { currentStatus: order.booking_order_status },
              );
            }

            const bookingOrderId = BigInt(order.booking_order_id);
            const eventId = BigInt(order.event_id);

            const released = await this.inventoryService.releaseOrderHolds(
              client,
              bookingOrderId,
              user.userId,
              eventId,
            );

            await client.query(
              `UPDATE booking_order
               SET booking_order_status = 'cancelled',
                   booking_order_version = booking_order_version + 1,
                   updated_at = NOW()
               WHERE booking_order_id = $1
                 AND booking_order_status IN ('pending', 'payment_pending')`,
              [bookingOrderId.toString()],
            );

            if (released.releasedSeatIds.length > 0) {
              await client.query(
                `INSERT INTO outbox_event (
                   outbox_event_aggregate_type, outbox_event_aggregate_id,
                   outbox_event_type, outbox_event_payload
                 )
                 VALUES ('event', $1, 'seat.changed', $2::jsonb)`,
                [
                  eventId.toString(),
                  JSON.stringify({
                    eventId: order.event_public_id,
                    orderId: orderPublicId,
                    changes: released.releasedSeatIds.map((id) => ({
                      eventSeatId: Number(id),
                      status: 'available',
                    })),
                  }),
                ],
              );
            }

            if (released.releasedTiers.length > 0) {
              await client.query(
                `INSERT INTO outbox_event (
                   outbox_event_aggregate_type, outbox_event_aggregate_id,
                   outbox_event_type, outbox_event_payload
                 )
                 VALUES ('event', $1, 'tier.changed', $2::jsonb)`,
                [
                  eventId.toString(),
                  JSON.stringify({
                    eventId: order.event_public_id,
                    orderId: orderPublicId,
                    changes: released.releasedTiers.map((t) => ({
                      ticketTierId: Number(t.ticketTierId),
                      heldDelta: -t.quantity,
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
               VALUES ('booking_order', $1, $2, 'cancelled', $3, $4, $5::jsonb)`,
              [
                bookingOrderId.toString(),
                order.booking_order_status,
                `user:${user.userId.toString()}`,
                ctx.requestId,
                JSON.stringify({
                  releasedSeatCount: released.releasedSeatIds.length,
                  releasedTierCount: released.releasedTiers.length,
                }),
              ],
            );

            await this.idempotencyService.completeInTransaction(client, lease, 200, response);
            return response;
          },
          { syncCommit: 'remote_apply' },
        ),
      );
    } catch (error) {
      if (error instanceof CommitStatusUnknownError) {
        this.metricsService?.recordCommitStatusUnknown('order.cancel', error.reason);
      }
      return this.idempotencyService.handleExecutionError(lease, error);
    }
  }

  private async loadOnSaleEvent(client: PgPoolClient, eventPublicId: string): Promise<EventRow> {
    const res = await client.query<EventRow>(
      `SELECT event_id, event_public_id, event_status,
              event_max_tickets_per_user, event_hold_ttl_seconds
       FROM event
       WHERE event_public_id = $1`,
      [eventPublicId],
    );

    const event = res.rows[0];
    if (!event) {
      throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy sự kiện', 404);
    }

    if (event.event_status !== 'on_sale') {
      throw new DomainError(
        ERROR_CODES.INVALID_STATE_TRANSITION,
        'Sự kiện hiện chưa mở bán hoặc đã đóng',
        409,
        { eventStatus: event.event_status },
      );
    }

    return event;
  }
}
