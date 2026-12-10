import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  ERROR_CODES,
  sortLockIdsAscending,
  type BookingOrderStatus,
  type MockPaymentCompleteInput,
  type PaymentProvider,
  type PaymentWebhookPayload,
} from '@ticketbox/contracts';
import {
  CommitStatusUnknownError,
  getPrimaryPool,
  runCpTransaction,
  type CpTransactionOptions,
  type PgPoolClient,
} from '@ticketbox/database';
import { apiLogger } from '../../../common/context/logger.js';
import { DomainError, isPrimaryUnavailableError } from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import { QueueService } from '../../../common/queue/queue.service.js';
import { signWebhookPayload, verifyWebhookSignature } from './hmac.verifier.js';

export const PAYMENT_DB_PORT = Symbol('PAYMENT_DB_PORT');

export interface PaymentDbPort {
  runTx: <T>(fn: (client: PgPoolClient) => Promise<T>, options?: CpTransactionOptions) => Promise<T>;
  query: <TRow extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: TRow[]; rowCount: number | null }>;
}

export interface WebhookIngestResult {
  received: true;
  duplicate: boolean;
  webhookEventId?: string;
  mode?: 'queued' | 'inline';
}

interface PaymentLookupRow extends Record<string, unknown> {
  payment_id: string;
  booking_order_id: string;
  payment_provider_ref: string;
  payment_status: string;
  payment_amount: string;
  payment_currency: string;
}

interface InsertedWebhookEventRow extends Record<string, unknown> {
  payment_webhook_event_id: string;
}

interface LockedWebhookEventRow extends Record<string, unknown> {
  payment_webhook_event_id: string;
  payment_id: string | null;
  payment_webhook_event_status: 'received' | 'processed' | 'ignored' | 'failed';
  payment_webhook_event_durability_verified: boolean;
}

interface LockedOrderRow extends Record<string, unknown> {
  booking_order_id: string;
  booking_order_public_id: string;
  user_id: string;
  event_id: string;
  event_public_id: string;
  booking_order_status: BookingOrderStatus;
  is_hold_expired: boolean;
  is_payment_deadline_expired: boolean;
}

interface LockedSeatHoldRow extends Record<string, unknown> {
  seat_hold_id: string;
  event_seat_id: string;
  seat_hold_status: string;
}

interface LockedTierHoldRow extends Record<string, unknown> {
  tier_hold_id: string;
  ticket_tier_id: string;
  tier_hold_qty: number;
  tier_hold_status: string;
}

const TERMINAL_OR_CONFIRMED_STATUSES = new Set<BookingOrderStatus>([
  'confirmed',
  'refunded',
  'payment_received_seat_lost',
]);

function generateTicketCode(): string {
  return `TKT-${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}

@Injectable()
export class PaymentService {
  private readonly db: PaymentDbPort;

  constructor(
    @Inject(QueueService) private readonly queueService: QueueService,
    @Inject(MetricsService) private readonly metricsService: MetricsService,
    @Optional() @Inject(PAYMENT_DB_PORT) dbPort?: PaymentDbPort,
  ) {
    this.db = dbPort ?? {
      runTx: runCpTransaction,
      query: async <TRow extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        const res = await getPrimaryPool().query<TRow>(sql, params);
        return { rows: res.rows, rowCount: res.rowCount };
      },
    };
  }

  async ingestWebhook(
    provider: PaymentProvider,
    payload: PaymentWebhookPayload,
    rawBody: Buffer,
    signatureHeader: string | undefined,
    requestId: string,
  ): Promise<WebhookIngestResult> {
    if (!verifyWebhookSignature(rawBody, signatureHeader)) {
      throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Chữ ký webhook không hợp lệ', 401);
    }

    let webhookEventId: string | undefined;
    try {
      const paymentRes = await this.db.query<{ payment_id: string }>(
        `SELECT payment_id
         FROM payment
         WHERE payment_provider_ref = $1
         LIMIT 1`,
        [payload.providerRef],
      );
      const paymentId = paymentRes.rows[0]?.payment_id ?? null;

      const insertRes = await this.db.query<InsertedWebhookEventRow>(
        `INSERT INTO payment_webhook_event (
           payment_webhook_event_provider,
           payment_webhook_event_provider_event_id,
           payment_id,
           payment_webhook_event_payload,
           payment_webhook_event_status
         )
         VALUES ($1, $2, $3, $4::jsonb, 'received')
         ON CONFLICT (payment_webhook_event_provider, payment_webhook_event_provider_event_id)
         DO NOTHING
         RETURNING payment_webhook_event_id`,
        [provider, payload.providerEventId, paymentId, JSON.stringify(payload)],
      );

      if ((insertRes.rowCount ?? 0) === 0 || !insertRes.rows[0]) {
        return { received: true, duplicate: true };
      }

      webhookEventId = insertRes.rows[0].payment_webhook_event_id;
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

    try {
      await this.queueService.enqueuePaymentProcess({
        webhookEventId,
        provider,
        providerEventId: payload.providerEventId,
      });

      return {
        received: true,
        duplicate: false,
        webhookEventId,
        mode: 'queued',
      };
    } catch (enqueueError) {
      apiLogger.warn(
        {
          err: enqueueError instanceof Error ? enqueueError.message : String(enqueueError),
          webhookEventId,
          provider,
          requestId,
        },
        'BullMQ enqueue failed; executing payment webhook TX2 inline',
      );
      this.metricsService.recordRedisFallback('cp', 'webhook_sync_fallback');

      await this.executeInlineTx2(webhookEventId, provider, payload, requestId);

      return {
        received: true,
        duplicate: false,
        webhookEventId,
        mode: 'inline',
      };
    }
  }

  async completeMockPayment(
    providerRef: string,
    body: MockPaymentCompleteInput,
    requestId: string,
  ): Promise<WebhookIngestResult> {
    if (process.env.NODE_ENV === 'production') {
      throw new DomainError(
        ERROR_CODES.FORBIDDEN,
        'Mock payment bị vô hiệu hóa trong môi trường production',
        403,
      );
    }

    let payment: PaymentLookupRow | undefined;
    try {
      const res = await this.db.query<PaymentLookupRow>(
        `SELECT payment_id, booking_order_id, payment_provider_ref,
                payment_status, payment_amount, payment_currency
         FROM payment
         WHERE payment_provider_ref = $1
         LIMIT 1`,
        [providerRef],
      );
      payment = res.rows[0];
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

    if (!payment) {
      throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy giao dịch thanh toán', 404);
    }

    const payload: PaymentWebhookPayload = {
      providerEventId: body.providerEventId ?? `mock_evt_${randomUUID()}`,
      providerRef: payment.payment_provider_ref,
      status: body.status,
      amount: body.amount ?? Number(payment.payment_amount),
      currency: body.currency ?? payment.payment_currency,
      occurredAt: new Date().toISOString(),
    };

    const rawBuffer = Buffer.from(JSON.stringify(payload), 'utf8');
    const signature = signWebhookPayload(rawBuffer);

    return this.ingestWebhook('mock', payload, rawBuffer, signature, requestId);
  }

  private async executeInlineTx2(
    webhookEventId: string,
    provider: PaymentProvider,
    payload: PaymentWebhookPayload,
    requestId: string,
  ): Promise<void> {
    try {
      await this.db.runTx(
        async (client) => {
          const evtRes = await client.query<LockedWebhookEventRow>(
            `SELECT payment_webhook_event_id, payment_id,
                    payment_webhook_event_status, payment_webhook_event_durability_verified
             FROM payment_webhook_event
             WHERE payment_webhook_event_id = $1
             FOR UPDATE`,
            [webhookEventId],
          );

          const evt = evtRes.rows[0];
          if (!evt) {
            return;
          }

          if (evt.payment_webhook_event_status === 'processed') {
            if (!evt.payment_webhook_event_durability_verified) {
              await client.query(
                `UPDATE payment_webhook_event
                 SET payment_webhook_event_durability_verified = true,
                     updated_at = NOW()
                 WHERE payment_webhook_event_id = $1`,
                [webhookEventId],
              );
            }
            return;
          }

          if (evt.payment_webhook_event_status === 'ignored') {
            return;
          }

          const paymentRes = evt.payment_id
            ? await client.query<PaymentLookupRow>(
                `SELECT payment_id, booking_order_id, payment_provider_ref,
                        payment_status, payment_amount, payment_currency
                 FROM payment
                 WHERE payment_id = $1
                 FOR UPDATE`,
                [evt.payment_id],
              )
            : await client.query<PaymentLookupRow>(
                `SELECT payment_id, booking_order_id, payment_provider_ref,
                        payment_status, payment_amount, payment_currency
                 FROM payment
                 WHERE payment_provider_ref = $1
                 FOR UPDATE`,
                [payload.providerRef],
              );

          const payment = paymentRes.rows[0];
          if (!payment) {
            await this.markWebhookIgnored(client, webhookEventId, null);
            await this.insertAuditLog(
              client,
              'payment_webhook_event',
              webhookEventId,
              'received',
              'ignored',
              requestId,
              { reason: 'payment_not_found', providerRef: payload.providerRef, provider },
            );
            return;
          }

          if (
            payload.amount !== Number(payment.payment_amount) ||
            payload.currency !== payment.payment_currency
          ) {
            await this.markWebhookIgnored(client, webhookEventId, payment.payment_id);
            await this.insertAuditLog(
              client,
              'payment_webhook_event',
              webhookEventId,
              'received',
              'ignored',
              requestId,
              {
                reason: 'amount_currency_mismatch',
                expectedAmount: Number(payment.payment_amount),
                actualAmount: payload.amount,
                expectedCurrency: payment.payment_currency,
                actualCurrency: payload.currency,
              },
            );
            return;
          }

          const orderRes = await client.query<LockedOrderRow>(
            `SELECT o.booking_order_id, o.booking_order_public_id, o.user_id, o.event_id,
                    e.event_public_id, o.booking_order_status,
                    (o.booking_order_expires_at <= NOW()) AS is_hold_expired,
                    (o.booking_order_payment_deadline_at IS NOT NULL
                      AND o.booking_order_payment_deadline_at <= NOW()) AS is_payment_deadline_expired
             FROM booking_order o
             JOIN event e ON e.event_id = o.event_id
             WHERE o.booking_order_id = $1
             FOR UPDATE OF o`,
            [payment.booking_order_id],
          );

          const order = orderRes.rows[0];
          if (!order) {
            await this.markWebhookIgnored(client, webhookEventId, payment.payment_id);
            return;
          }

          const [seatHoldsRes, tierHoldsRes] = await Promise.all([
            client.query<LockedSeatHoldRow>(
              `SELECT seat_hold_id, event_seat_id, seat_hold_status
               FROM seat_hold
               WHERE booking_order_id = $1
               ORDER BY event_seat_id ASC
               FOR UPDATE`,
              [order.booking_order_id],
            ),
            client.query<LockedTierHoldRow>(
              `SELECT tier_hold_id, ticket_tier_id, tier_hold_qty, tier_hold_status
               FROM tier_hold
               WHERE booking_order_id = $1
               ORDER BY ticket_tier_id ASC
               FOR UPDATE`,
              [order.booking_order_id],
            ),
          ]);

          if (TERMINAL_OR_CONFIRMED_STATUSES.has(order.booking_order_status)) {
            await this.markWebhookIgnored(client, webhookEventId, payment.payment_id);
            await this.insertAuditLog(
              client,
              'booking_order',
              order.booking_order_id,
              order.booking_order_status,
              order.booking_order_status,
              requestId,
              { reason: 'order_already_terminal', webhookEventId, provider },
            );
            return;
          }

          if (payload.status === 'succeeded') {
            const hasHolds = seatHoldsRes.rows.length > 0 || tierHoldsRes.rows.length > 0;
            const allSeatsValid = seatHoldsRes.rows.every(
              (h) => h.seat_hold_status === 'active' || h.seat_hold_status === 'payment_pending',
            );
            const allTiersValid = tierHoldsRes.rows.every(
              (h) => h.tier_hold_status === 'active' || h.tier_hold_status === 'payment_pending',
            );
            const isValidToConfirm =
              order.booking_order_status === 'payment_pending' &&
              !order.is_payment_deadline_expired &&
              hasHolds &&
              allSeatsValid &&
              allTiersValid;

            await client.query(
              `UPDATE payment
               SET payment_status = 'succeeded', updated_at = NOW()
               WHERE payment_id = $1`,
              [payment.payment_id],
            );

            if (isValidToConfirm) {
              await this.confirmOrderAndIssueTickets(
                client,
                order,
                seatHoldsRes.rows,
                tierHoldsRes.rows,
              );
              await this.markWebhookProcessed(client, webhookEventId, payment.payment_id);
              await this.insertAuditLog(
                client,
                'booking_order',
                order.booking_order_id,
                'payment_pending',
                'confirmed',
                requestId,
                { webhookEventId, provider, mode: 'inline' },
              );
              return;
            }

            // Hold lost / expired before payment webhook arrived -> release any lingering holds, mark seat_lost + request refund
            await this.releaseRemainingHoldsOnSeatLost(
              client,
              order,
              seatHoldsRes.rows,
              tierHoldsRes.rows,
            );

            await client.query(
              `UPDATE booking_order
               SET booking_order_status = 'payment_received_seat_lost',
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
                payment.payment_id,
                JSON.stringify({
                  orderId: order.booking_order_public_id,
                  bookingOrderId: order.booking_order_id,
                  paymentId: payment.payment_id,
                  providerRef: payment.payment_provider_ref,
                  amount: Number(payment.payment_amount),
                  currency: payment.payment_currency,
                  reason: 'seat_lost_after_payment',
                }),
              ],
            );

            await this.markWebhookProcessed(client, webhookEventId, payment.payment_id);
            await this.insertAuditLog(
              client,
              'booking_order',
              order.booking_order_id,
              order.booking_order_status,
              'payment_received_seat_lost',
              requestId,
              { webhookEventId, provider, reason: 'seat_lost_after_payment', mode: 'inline' },
            );
            return;
          }

          // payload.status === 'failed'
          await client.query(
            `UPDATE payment
             SET payment_status = 'failed', updated_at = NOW()
             WHERE payment_id = $1`,
            [payment.payment_id],
          );

          if (order.booking_order_status === 'payment_pending' && !order.is_hold_expired) {
            await client.query(
              `UPDATE booking_order
               SET booking_order_status = 'pending',
                   booking_order_payment_deadline_at = NULL,
                   booking_order_version = booking_order_version + 1,
                   updated_at = NOW()
               WHERE booking_order_id = $1
                 AND booking_order_status = 'payment_pending'`,
              [order.booking_order_id],
            );

            if (seatHoldsRes.rows.length > 0) {
              await client.query(
                `UPDATE seat_hold
                 SET seat_hold_status = 'active', updated_at = NOW()
                 WHERE booking_order_id = $1 AND seat_hold_status = 'payment_pending'`,
                [order.booking_order_id],
              );
            }

            if (tierHoldsRes.rows.length > 0) {
              await client.query(
                `UPDATE tier_hold
                 SET tier_hold_status = 'active', updated_at = NOW()
                 WHERE booking_order_id = $1 AND tier_hold_status = 'payment_pending'`,
                [order.booking_order_id],
              );
            }
          }

          await this.markWebhookProcessed(client, webhookEventId, payment.payment_id);
          await this.insertAuditLog(
            client,
            'payment',
            payment.payment_id,
            payment.payment_status,
            'failed',
            requestId,
            { webhookEventId, provider, mode: 'inline' },
          );
        },
        { syncCommit: 'remote_apply' },
      );
    } catch (error) {
      if (error instanceof CommitStatusUnknownError) {
        this.metricsService.recordCommitStatusUnknown('payment.webhook.inline', error.reason);
      }
      throw error;
    }
  }

  private async confirmOrderAndIssueTickets(
    client: PgPoolClient,
    order: LockedOrderRow,
    seatHolds: readonly LockedSeatHoldRow[],
    tierHolds: readonly LockedTierHoldRow[],
  ): Promise<void> {
    if (seatHolds.length > 0) {
      const seatHoldIds = seatHolds.map((h) => h.seat_hold_id);
      const seatIds = seatHolds.map((h) => h.event_seat_id);

      await client.query(
        `UPDATE seat_hold
         SET seat_hold_status = 'confirmed', updated_at = NOW()
         WHERE seat_hold_id = ANY($1::bigint[])`,
        [seatHoldIds],
      );

      await client.query(
        `UPDATE event_seat
         SET event_seat_status = 'sold',
             event_seat_version = event_seat_version + 1,
             updated_at = NOW()
         WHERE event_seat_id = ANY($1::bigint[])
           AND event_seat_status = 'held'`,
        [seatIds],
      );

      const seatTicketCodes = seatIds.map(() => generateTicketCode());
      await client.query(
        `INSERT INTO ticket (
           ticket_code, booking_order_id, event_seat_id, ticket_tier_id, ticket_status
         )
         SELECT code, $1, seat_id, NULL, 'valid'
         FROM unnest($2::text[], $3::bigint[]) AS t(code, seat_id)`,
        [order.booking_order_id, seatTicketCodes, seatIds],
      );
    }

    const tierChanges: Array<{ ticketTierId: number; heldDelta: number; soldDelta: number }> = [];
    if (tierHolds.length > 0) {
      const tierHoldIds = tierHolds.map((h) => h.tier_hold_id);
      await client.query(
        `UPDATE tier_hold
         SET tier_hold_status = 'confirmed', updated_at = NOW()
         WHERE tier_hold_id = ANY($1::bigint[])`,
        [tierHoldIds],
      );

      const qtyByTier = new Map<bigint, number>();
      const ticketCodes: string[] = [];
      const ticketTierIds: string[] = [];

      for (const hold of tierHolds) {
        const tierId = BigInt(hold.ticket_tier_id);
        qtyByTier.set(tierId, (qtyByTier.get(tierId) ?? 0) + hold.tier_hold_qty);
        for (let i = 0; i < hold.tier_hold_qty; i += 1) {
          ticketCodes.push(generateTicketCode());
          ticketTierIds.push(hold.ticket_tier_id);
        }
      }

      const sortedTierIds = sortLockIdsAscending(Array.from(qtyByTier.keys()));
      for (const tierId of sortedTierIds) {
        const qty = qtyByTier.get(tierId) ?? 0;
        await client.query(
          `UPDATE ticket_tier
           SET ticket_tier_held_qty = ticket_tier_held_qty - $2,
               ticket_tier_sold_qty = ticket_tier_sold_qty + $2,
               ticket_tier_version = ticket_tier_version + 1,
               updated_at = NOW()
           WHERE ticket_tier_id = $1`,
          [tierId.toString(), qty],
        );
        tierChanges.push({ ticketTierId: Number(tierId), heldDelta: -qty, soldDelta: qty });
      }

      await client.query(
        `INSERT INTO ticket (
           ticket_code, booking_order_id, event_seat_id, ticket_tier_id, ticket_status
         )
         SELECT code, $1, NULL, tier_id, 'valid'
         FROM unnest($2::text[], $3::bigint[]) AS t(code, tier_id)`,
        [order.booking_order_id, ticketCodes, ticketTierIds],
      );
    }

    await client.query(
      `UPDATE booking_order
       SET booking_order_status = 'confirmed',
           booking_order_version = booking_order_version + 1,
           updated_at = NOW()
       WHERE booking_order_id = $1
         AND booking_order_status = 'payment_pending'`,
      [order.booking_order_id],
    );

    await client.query(
      `INSERT INTO outbox_event (
         outbox_event_aggregate_type, outbox_event_aggregate_id,
         outbox_event_type, outbox_event_payload
       )
       VALUES ('booking_order', $1, 'order.confirmed', $2::jsonb)`,
      [
        order.booking_order_id,
        JSON.stringify({
          orderId: order.booking_order_public_id,
          bookingOrderId: order.booking_order_id,
          eventId: order.event_public_id,
          userId: order.user_id,
        }),
      ],
    );

    if (seatHolds.length > 0) {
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
            orderId: order.booking_order_public_id,
            changes: seatHolds.map((h) => ({
              eventSeatId: Number(h.event_seat_id),
              status: 'sold',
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
            orderId: order.booking_order_public_id,
            changes: tierChanges,
          }),
        ],
      );
    }
  }

  private async releaseRemainingHoldsOnSeatLost(
    client: PgPoolClient,
    order: LockedOrderRow,
    seatHolds: readonly LockedSeatHoldRow[],
    tierHolds: readonly LockedTierHoldRow[],
  ): Promise<void> {
    const releasableSeats = seatHolds.filter(
      (h) => h.seat_hold_status === 'active' || h.seat_hold_status === 'payment_pending',
    );
    const releasableTiers = tierHolds.filter(
      (h) => h.tier_hold_status === 'active' || h.tier_hold_status === 'payment_pending',
    );

    if (releasableSeats.length === 0 && releasableTiers.length === 0) {
      return;
    }

    if (releasableSeats.length > 0) {
      const seatHoldIds = releasableSeats.map((h) => h.seat_hold_id);
      const seatIds = releasableSeats.map((h) => h.event_seat_id);

      await client.query(
        `UPDATE seat_hold
         SET seat_hold_status = 'expired', updated_at = NOW()
         WHERE seat_hold_id = ANY($1::bigint[])`,
        [seatHoldIds],
      );

      await client.query(
        `UPDATE event_seat
         SET event_seat_status = 'available',
             event_seat_version = event_seat_version + 1,
             updated_at = NOW()
         WHERE event_seat_id = ANY($1::bigint[])
           AND event_seat_status = 'held'`,
        [seatIds],
      );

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
            orderId: order.booking_order_public_id,
            changes: releasableSeats.map((h) => ({
              eventSeatId: Number(h.event_seat_id),
              status: 'available',
            })),
          }),
        ],
      );
    }

    let releasedTierQtyTotal = 0;
    if (releasableTiers.length > 0) {
      const tierHoldIds = releasableTiers.map((h) => h.tier_hold_id);
      await client.query(
        `UPDATE tier_hold
         SET tier_hold_status = 'expired', updated_at = NOW()
         WHERE tier_hold_id = ANY($1::bigint[])`,
        [tierHoldIds],
      );

      const qtyByTier = new Map<bigint, number>();
      for (const hold of releasableTiers) {
        const tierId = BigInt(hold.ticket_tier_id);
        qtyByTier.set(tierId, (qtyByTier.get(tierId) ?? 0) + hold.tier_hold_qty);
        releasedTierQtyTotal += hold.tier_hold_qty;
      }

      const tierChanges: Array<{ ticketTierId: number; heldDelta: number }> = [];
      const sortedTierIds = sortLockIdsAscending(Array.from(qtyByTier.keys()));
      for (const tierId of sortedTierIds) {
        const qty = qtyByTier.get(tierId) ?? 0;
        await client.query(
          `UPDATE ticket_tier
           SET ticket_tier_held_qty = GREATEST(0, ticket_tier_held_qty - $2),
               ticket_tier_version = ticket_tier_version + 1,
               updated_at = NOW()
           WHERE ticket_tier_id = $1`,
          [tierId.toString(), qty],
        );
        tierChanges.push({ ticketTierId: Number(tierId), heldDelta: -qty });
      }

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
            orderId: order.booking_order_public_id,
            changes: tierChanges,
          }),
        ],
      );
    }

    const totalReleasedQty = releasableSeats.length + releasedTierQtyTotal;
    if (totalReleasedQty > 0) {
      await client.query(
        `UPDATE user_event_quota
         SET user_event_quota_used_qty = GREATEST(0, user_event_quota_used_qty - $3),
             updated_at = NOW()
         WHERE user_id = $1 AND event_id = $2`,
        [order.user_id, order.event_id, totalReleasedQty],
      );
    }
  }

  private async markWebhookProcessed(
    client: PgPoolClient,
    webhookEventId: string,
    paymentId: string,
  ): Promise<void> {
    await client.query(
      `UPDATE payment_webhook_event
       SET payment_webhook_event_status = 'processed',
           payment_id = COALESCE(payment_id, $2),
           payment_webhook_event_attempt_count = payment_webhook_event_attempt_count + 1,
           payment_webhook_event_durability_verified = false,
           payment_webhook_event_processed_at = NOW(),
           updated_at = NOW()
       WHERE payment_webhook_event_id = $1`,
      [webhookEventId, paymentId],
    );
  }

  private async markWebhookIgnored(
    client: PgPoolClient,
    webhookEventId: string,
    paymentId: string | null,
  ): Promise<void> {
    await client.query(
      `UPDATE payment_webhook_event
       SET payment_webhook_event_status = 'ignored',
           payment_id = COALESCE(payment_id, $2),
           payment_webhook_event_attempt_count = payment_webhook_event_attempt_count + 1,
           payment_webhook_event_durability_verified = false,
           payment_webhook_event_processed_at = NOW(),
           updated_at = NOW()
       WHERE payment_webhook_event_id = $1`,
      [webhookEventId, paymentId],
    );
  }

  private async insertAuditLog(
    client: PgPoolClient,
    entityType: string,
    entityId: string,
    fromStatus: string | null,
    toStatus: string,
    requestId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_log (
         audit_log_entity_type, audit_log_entity_id,
         audit_log_from_status, audit_log_to_status,
         audit_log_actor, audit_log_request_id, audit_log_metadata
       )
       VALUES ($1, $2, $3, $4, 'webhook:inline', $5, $6::jsonb)`,
      [entityType, entityId, fromStatus, toStatus, requestId, JSON.stringify(metadata)],
    );
  }
}
