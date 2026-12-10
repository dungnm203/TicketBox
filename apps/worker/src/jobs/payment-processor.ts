import { randomUUID } from 'node:crypto';
import {
  sortLockIdsAscending,
  type BookingOrderStatus,
  type PaymentProcessJobPayload,
} from '@ticketbox/contracts';
import {
  runCpTransaction,
  type CpTransactionOptions,
  type PgPoolClient,
} from '@ticketbox/database';
import { workerLogger, type WorkerLogger } from '../lib/logger.js';

export type PaymentWebhookOutcome =
  | 'confirmed'
  | 'seat_lost'
  | 'payment_failed'
  | 'ignored'
  | 'already_processed'
  | 'sync_barrier_verified';

export interface PaymentProcessorDeps {
  pool?: CpTransactionOptions['pool'];
  runTx?: typeof runCpTransaction;
  logger?: Pick<WorkerLogger, 'info' | 'warn' | 'error' | 'debug'>;
}

interface WebhookEventRow {
  payment_webhook_event_id: string;
  payment_webhook_event_provider: string;
  payment_webhook_event_provider_event_id: string;
  payment_id: string | null;
  payment_webhook_event_payload: unknown;
  payment_webhook_event_status: 'received' | 'processed' | 'ignored' | 'failed';
  payment_webhook_event_attempt_count: number;
  payment_webhook_event_durability_verified: boolean;
}

interface WebhookPayloadData {
  providerEventId: string;
  providerRef: string;
  status: 'succeeded' | 'failed';
  amount: number;
  currency: string;
}

interface PaymentRow {
  payment_id: string;
  booking_order_id: string;
  payment_provider_ref: string;
  payment_status: string;
  payment_amount: string;
  payment_currency: string;
}

interface LockedOrderRow {
  booking_order_id: string;
  booking_order_public_id: string;
  user_id: string;
  event_id: string;
  event_public_id: string;
  booking_order_status: BookingOrderStatus;
  booking_order_expires_at: Date;
  booking_order_payment_deadline_at: Date | null;
  is_order_expired: boolean;
  is_payment_expired: boolean;
}

interface SeatHoldRow {
  seat_hold_id: string;
  event_seat_id: string;
  seat_hold_status: string;
}

interface TierHoldRow {
  tier_hold_id: string;
  ticket_tier_id: string;
  tier_hold_qty: number;
  tier_hold_status: string;
}

function parseWebhookPayload(raw: unknown): WebhookPayloadData {
  if (typeof raw === 'string') {
    return JSON.parse(raw) as WebhookPayloadData;
  }
  return raw as WebhookPayloadData;
}

function generateTicketCode(): string {
  return `TKT-${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}

const TERMINAL_OR_CONFIRMED_STATUSES: ReadonlySet<BookingOrderStatus> = new Set([
  'confirmed',
  'refunded',
  'payment_received_seat_lost',
]);

export async function processPaymentWebhookJob(
  payload: PaymentProcessJobPayload,
  deps: PaymentProcessorDeps = {},
): Promise<PaymentWebhookOutcome> {
  const executeTx = deps.runTx ?? runCpTransaction;
  const logger = deps.logger ?? workerLogger;

  // IMPORTANT: Never catch/swallow CommitStatusUnknownError here; let it propagate to BullMQ for retry into the sync barrier.
  const outcome = await executeTx<PaymentWebhookOutcome>(
    async (client: PgPoolClient) => {
      const webhookRes = await client.query<WebhookEventRow>(
        `SELECT payment_webhook_event_id,
                payment_webhook_event_provider,
                payment_webhook_event_provider_event_id,
                payment_id,
                payment_webhook_event_payload,
                payment_webhook_event_status,
                payment_webhook_event_attempt_count,
                payment_webhook_event_durability_verified
         FROM payment_webhook_event
         WHERE payment_webhook_event_id = $1
         FOR UPDATE`,
        [payload.webhookEventId],
      );

      const webhook = webhookRes.rows[0];
      if (!webhook) {
        throw new Error(`Payment webhook event ${payload.webhookEventId} not found`);
      }

      if (webhook.payment_webhook_event_status === 'processed') {
        if (webhook.payment_webhook_event_durability_verified) {
          return 'already_processed';
        }
        await client.query(
          `UPDATE payment_webhook_event
           SET payment_webhook_event_durability_verified = TRUE,
               updated_at = NOW()
           WHERE payment_webhook_event_id = $1`,
          [webhook.payment_webhook_event_id],
        );
        return 'sync_barrier_verified';
      }

      if (webhook.payment_webhook_event_status === 'ignored') {
        return 'ignored';
      }

      const webhookPayload = parseWebhookPayload(webhook.payment_webhook_event_payload);

      const paymentRes = webhook.payment_id
        ? await client.query<PaymentRow>(
            `SELECT payment_id, booking_order_id, payment_provider_ref,
                    payment_status, payment_amount, payment_currency
             FROM payment
             WHERE payment_id = $1
             FOR UPDATE`,
            [webhook.payment_id],
          )
        : await client.query<PaymentRow>(
            `SELECT payment_id, booking_order_id, payment_provider_ref,
                    payment_status, payment_amount, payment_currency
             FROM payment
             WHERE payment_provider_ref = $1
             FOR UPDATE`,
            [webhookPayload.providerRef],
          );

      const payment = paymentRes.rows[0];
      if (!payment) {
        await client.query(
          `UPDATE payment_webhook_event
           SET payment_webhook_event_status = 'ignored',
               payment_webhook_event_attempt_count = payment_webhook_event_attempt_count + 1,
               payment_webhook_event_durability_verified = FALSE,
               payment_webhook_event_processed_at = NOW(),
               updated_at = NOW()
           WHERE payment_webhook_event_id = $1`,
          [webhook.payment_webhook_event_id],
        );

        await client.query(
          `INSERT INTO audit_log (
             audit_log_entity_type, audit_log_entity_id,
             audit_log_from_status, audit_log_to_status,
             audit_log_actor, audit_log_metadata
           )
           VALUES ('payment_webhook_event', $1, $2, 'ignored', 'webhook:processor', $3::jsonb)`,
          [
            webhook.payment_webhook_event_id,
            webhook.payment_webhook_event_status,
            JSON.stringify({
              reason: 'payment_not_found',
              providerRef: webhookPayload.providerRef,
            }),
          ],
        );
        return 'ignored';
      }

      const expectedAmount = Number(payment.payment_amount);
      const actualAmount = Number(webhookPayload.amount);
      if (actualAmount !== expectedAmount || webhookPayload.currency !== payment.payment_currency) {
        await client.query(
          `UPDATE payment_webhook_event
           SET payment_id = $2,
               payment_webhook_event_status = 'ignored',
               payment_webhook_event_attempt_count = payment_webhook_event_attempt_count + 1,
               payment_webhook_event_durability_verified = FALSE,
               payment_webhook_event_processed_at = NOW(),
               updated_at = NOW()
           WHERE payment_webhook_event_id = $1`,
          [webhook.payment_webhook_event_id, payment.payment_id],
        );

        await client.query(
          `INSERT INTO audit_log (
             audit_log_entity_type, audit_log_entity_id,
             audit_log_from_status, audit_log_to_status,
             audit_log_actor, audit_log_metadata
           )
           VALUES ('payment_webhook_event', $1, $2, 'ignored', 'webhook:processor', $3::jsonb)`,
          [
            webhook.payment_webhook_event_id,
            webhook.payment_webhook_event_status,
            JSON.stringify({
              reason: 'amount_currency_mismatch',
              expectedAmount,
              actualAmount,
              expectedCurrency: payment.payment_currency,
              actualCurrency: webhookPayload.currency,
            }),
          ],
        );
        return 'ignored';
      }

      const orderRes = await client.query<LockedOrderRow>(
        `SELECT o.booking_order_id, o.booking_order_public_id, o.user_id,
                o.event_id, e.event_public_id, o.booking_order_status,
                o.booking_order_expires_at, o.booking_order_payment_deadline_at,
                (o.booking_order_expires_at <= NOW()) AS is_order_expired,
                (o.booking_order_payment_deadline_at IS NOT NULL
                  AND o.booking_order_payment_deadline_at <= NOW()) AS is_payment_expired
         FROM booking_order o
         JOIN event e ON e.event_id = o.event_id
         WHERE o.booking_order_id = $1
         FOR UPDATE OF o`,
        [payment.booking_order_id],
      );

      const order = orderRes.rows[0];
      if (!order) {
        throw new Error(`Booking order ${payment.booking_order_id} not found for payment ${payment.payment_id}`);
      }

      const seatHoldsRes = await client.query<SeatHoldRow>(
        `SELECT seat_hold_id, event_seat_id, seat_hold_status
         FROM seat_hold
         WHERE booking_order_id = $1
         ORDER BY event_seat_id ASC
         FOR UPDATE`,
        [order.booking_order_id],
      );

      const tierHoldsRes = await client.query<TierHoldRow>(
        `SELECT tier_hold_id, ticket_tier_id, tier_hold_qty, tier_hold_status
         FROM tier_hold
         WHERE booking_order_id = $1
         ORDER BY ticket_tier_id ASC
         FOR UPDATE`,
        [order.booking_order_id],
      );

      // Guard: never emit seat_lost/refund on duplicate webhook for an already terminal/confirmed order
      if (TERMINAL_OR_CONFIRMED_STATUSES.has(order.booking_order_status)) {
        await client.query(
          `UPDATE payment_webhook_event
           SET payment_id = $2,
               payment_webhook_event_status = 'ignored',
               payment_webhook_event_attempt_count = payment_webhook_event_attempt_count + 1,
               payment_webhook_event_durability_verified = FALSE,
               payment_webhook_event_processed_at = NOW(),
               updated_at = NOW()
           WHERE payment_webhook_event_id = $1`,
          [webhook.payment_webhook_event_id, payment.payment_id],
        );

        await client.query(
          `INSERT INTO audit_log (
             audit_log_entity_type, audit_log_entity_id,
             audit_log_from_status, audit_log_to_status,
             audit_log_actor, audit_log_metadata
           )
           VALUES ('payment_webhook_event', $1, $2, 'ignored', 'webhook:processor', $3::jsonb)`,
          [
            webhook.payment_webhook_event_id,
            webhook.payment_webhook_event_status,
            JSON.stringify({
              reason: 'order_already_terminal',
              orderStatus: order.booking_order_status,
              bookingOrderId: order.booking_order_id,
            }),
          ],
        );
        return 'ignored';
      }

      if (webhookPayload.status === 'succeeded') {
        const hasHolds = seatHoldsRes.rows.length > 0 || tierHoldsRes.rows.length > 0;
        const holdsStillActive =
          hasHolds &&
          seatHoldsRes.rows.every(
            (h) => h.seat_hold_status === 'active' || h.seat_hold_status === 'payment_pending',
          ) &&
          tierHoldsRes.rows.every(
            (h) => h.tier_hold_status === 'active' || h.tier_hold_status === 'payment_pending',
          );

        const isValidForConfirm =
          order.booking_order_status === 'payment_pending' &&
          !order.is_payment_expired &&
          holdsStillActive;

        await client.query(
          `UPDATE payment
           SET payment_status = 'succeeded', updated_at = NOW()
           WHERE payment_id = $1`,
          [payment.payment_id],
        );

        if (isValidForConfirm) {
          const ticketCodes: string[] = [];
          const ticketOrderIds: string[] = [];
          const ticketSeatIds: Array<string | null> = [];
          const ticketTierIds: Array<string | null> = [];

          if (seatHoldsRes.rows.length > 0) {
            const seatHoldIds = seatHoldsRes.rows.map((h) => h.seat_hold_id);
            const seatIds = seatHoldsRes.rows.map((h) => h.event_seat_id);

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

            for (const hold of seatHoldsRes.rows) {
              ticketCodes.push(generateTicketCode());
              ticketOrderIds.push(order.booking_order_id);
              ticketSeatIds.push(hold.event_seat_id);
              ticketTierIds.push(null);
            }
          }

          const tierChanges: Array<{ ticketTierId: bigint; quantity: number }> = [];
          if (tierHoldsRes.rows.length > 0) {
            const tierHoldIds = tierHoldsRes.rows.map((h) => h.tier_hold_id);

            await client.query(
              `UPDATE tier_hold
               SET tier_hold_status = 'confirmed', updated_at = NOW()
               WHERE tier_hold_id = ANY($1::bigint[])`,
              [tierHoldIds],
            );

            const qtyByTier = new Map<bigint, number>();
            for (const hold of tierHoldsRes.rows) {
              const tierId = BigInt(hold.ticket_tier_id);
              qtyByTier.set(tierId, (qtyByTier.get(tierId) ?? 0) + hold.tier_hold_qty);

              for (let i = 0; i < hold.tier_hold_qty; i += 1) {
                ticketCodes.push(generateTicketCode());
                ticketOrderIds.push(order.booking_order_id);
                ticketSeatIds.push(null);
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
              tierChanges.push({ ticketTierId: tierId, quantity: qty });
            }
          }

          await client.query(
            `UPDATE booking_order
             SET booking_order_status = 'confirmed',
                 booking_order_version = booking_order_version + 1,
                 updated_at = NOW()
             WHERE booking_order_id = $1`,
            [order.booking_order_id],
          );

          if (ticketCodes.length > 0) {
            await client.query(
              `INSERT INTO ticket (
                 ticket_code, booking_order_id, event_seat_id, ticket_tier_id, ticket_status
               )
               SELECT code, ord_id, seat_id, tier_id, 'valid'
               FROM unnest($1::text[], $2::bigint[], $3::bigint[], $4::bigint[])
                 AS t(code, ord_id, seat_id, tier_id)`,
              [ticketCodes, ticketOrderIds, ticketSeatIds, ticketTierIds],
            );
          }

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

          if (seatHoldsRes.rows.length > 0) {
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
                  changes: seatHoldsRes.rows.map((h) => ({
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
                  changes: tierChanges.map((t) => ({
                    ticketTierId: Number(t.ticketTierId),
                    heldDelta: -t.quantity,
                    soldDelta: t.quantity,
                  })),
                }),
              ],
            );
          }

          await client.query(
            `UPDATE payment_webhook_event
             SET payment_id = $2,
                 payment_webhook_event_status = 'processed',
                 payment_webhook_event_attempt_count = payment_webhook_event_attempt_count + 1,
                 payment_webhook_event_durability_verified = FALSE,
                 payment_webhook_event_processed_at = NOW(),
                 updated_at = NOW()
             WHERE payment_webhook_event_id = $1`,
            [webhook.payment_webhook_event_id, payment.payment_id],
          );

          await client.query(
            `INSERT INTO audit_log (
               audit_log_entity_type, audit_log_entity_id,
               audit_log_from_status, audit_log_to_status,
               audit_log_actor, audit_log_metadata
             )
             VALUES ('booking_order', $1, $2, 'confirmed', 'webhook:processor', $3::jsonb)`,
            [
              order.booking_order_id,
              order.booking_order_status,
              JSON.stringify({
                paymentId: payment.payment_id,
                providerEventId: payload.providerEventId,
                ticketCount: ticketCodes.length,
              }),
            ],
          );

          return 'confirmed';
        }

        // Hold lost or expired before payment succeeded — release any still-held holds on this order (e.g., deadline passed before sweeper ran) without touching other buyers' seats
        const unreleasedSeatHolds = seatHoldsRes.rows.filter(
          (h) => h.seat_hold_status === 'active' || h.seat_hold_status === 'payment_pending',
        );
        const unreleasedTierHolds = tierHoldsRes.rows.filter(
          (h) => h.tier_hold_status === 'active' || h.tier_hold_status === 'payment_pending',
        );

        if (unreleasedSeatHolds.length > 0) {
          await client.query(
            `UPDATE seat_hold
             SET seat_hold_status = 'expired', updated_at = NOW()
             WHERE seat_hold_id = ANY($1::bigint[])`,
            [unreleasedSeatHolds.map((h) => h.seat_hold_id)],
          );

          await client.query(
            `UPDATE event_seat
             SET event_seat_status = 'available',
                 event_seat_version = event_seat_version + 1,
                 updated_at = NOW()
             WHERE event_seat_id = ANY($1::bigint[])
               AND event_seat_status = 'held'`,
            [unreleasedSeatHolds.map((h) => h.event_seat_id)],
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
                changes: unreleasedSeatHolds.map((h) => ({
                  eventSeatId: Number(h.event_seat_id),
                  status: 'available',
                })),
              }),
            ],
          );
        }

        let unreleasedTierQtyTotal = 0;
        if (unreleasedTierHolds.length > 0) {
          await client.query(
            `UPDATE tier_hold
             SET tier_hold_status = 'expired', updated_at = NOW()
             WHERE tier_hold_id = ANY($1::bigint[])`,
            [unreleasedTierHolds.map((h) => h.tier_hold_id)],
          );

          const qtyByTier = new Map<bigint, number>();
          for (const h of unreleasedTierHolds) {
            const tierId = BigInt(h.ticket_tier_id);
            qtyByTier.set(tierId, (qtyByTier.get(tierId) ?? 0) + h.tier_hold_qty);
            unreleasedTierQtyTotal += h.tier_hold_qty;
          }

          const releasedTierChanges: Array<{ ticketTierId: bigint; quantity: number }> = [];
          for (const tierId of sortLockIdsAscending(Array.from(qtyByTier.keys()))) {
            const qty = qtyByTier.get(tierId) ?? 0;
            await client.query(
              `UPDATE ticket_tier
               SET ticket_tier_held_qty = GREATEST(0, ticket_tier_held_qty - $2),
                   ticket_tier_version = ticket_tier_version + 1,
                   updated_at = NOW()
               WHERE ticket_tier_id = $1`,
              [tierId.toString(), qty],
            );
            releasedTierChanges.push({ ticketTierId: tierId, quantity: qty });
          }

          if (releasedTierChanges.length > 0) {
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
                  changes: releasedTierChanges.map((t) => ({
                    ticketTierId: Number(t.ticketTierId),
                    heldDelta: -t.quantity,
                  })),
                }),
              ],
            );
          }
        }

        const totalReleasedQty = unreleasedSeatHolds.length + unreleasedTierQtyTotal;
        if (totalReleasedQty > 0) {
          await client.query(
            `UPDATE user_event_quota
             SET user_event_quota_used_qty = GREATEST(0, user_event_quota_used_qty - $3),
                 updated_at = NOW()
             WHERE user_id = $1 AND event_id = $2`,
            [order.user_id, order.event_id, totalReleasedQty],
          );
        }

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
           VALUES ('booking_order', $1, 'payment.refund_requested', $2::jsonb)`,
          [
            order.booking_order_id,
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

        await client.query(
          `UPDATE payment_webhook_event
           SET payment_id = $2,
               payment_webhook_event_status = 'processed',
               payment_webhook_event_attempt_count = payment_webhook_event_attempt_count + 1,
               payment_webhook_event_durability_verified = FALSE,
               payment_webhook_event_processed_at = NOW(),
               updated_at = NOW()
           WHERE payment_webhook_event_id = $1`,
          [webhook.payment_webhook_event_id, payment.payment_id],
        );

        await client.query(
          `INSERT INTO audit_log (
             audit_log_entity_type, audit_log_entity_id,
             audit_log_from_status, audit_log_to_status,
             audit_log_actor, audit_log_metadata
           )
           VALUES ('booking_order', $1, $2, 'payment_received_seat_lost', 'webhook:processor', $3::jsonb)`,
          [
            order.booking_order_id,
            order.booking_order_status,
            JSON.stringify({
              paymentId: payment.payment_id,
              providerEventId: payload.providerEventId,
              reason: 'seat_lost_after_payment',
            }),
          ],
        );

        return 'seat_lost';
      }

      // webhookPayload.status === 'failed'
      await client.query(
        `UPDATE payment
         SET payment_status = 'failed', updated_at = NOW()
         WHERE payment_id = $1`,
        [payment.payment_id],
      );

      let targetOrderStatus: BookingOrderStatus = order.booking_order_status;
      if (order.booking_order_status === 'payment_pending' && !order.is_order_expired) {
        targetOrderStatus = 'pending';
        await client.query(
          `UPDATE booking_order
           SET booking_order_status = 'pending',
               booking_order_payment_deadline_at = NULL,
               booking_order_version = booking_order_version + 1,
               updated_at = NOW()
           WHERE booking_order_id = $1`,
          [order.booking_order_id],
        );

        if (seatHoldsRes.rows.length > 0) {
          await client.query(
            `UPDATE seat_hold
             SET seat_hold_status = 'active',
                 seat_hold_expires_at = $2,
                 updated_at = NOW()
             WHERE booking_order_id = $1 AND seat_hold_status = 'payment_pending'`,
            [order.booking_order_id, new Date(order.booking_order_expires_at).toISOString()],
          );
        }

        if (tierHoldsRes.rows.length > 0) {
          await client.query(
            `UPDATE tier_hold
             SET tier_hold_status = 'active',
                 tier_hold_expires_at = $2,
                 updated_at = NOW()
             WHERE booking_order_id = $1 AND tier_hold_status = 'payment_pending'`,
            [order.booking_order_id, new Date(order.booking_order_expires_at).toISOString()],
          );
        }
      }

      await client.query(
        `UPDATE payment_webhook_event
         SET payment_id = $2,
             payment_webhook_event_status = 'processed',
             payment_webhook_event_attempt_count = payment_webhook_event_attempt_count + 1,
             payment_webhook_event_durability_verified = FALSE,
             payment_webhook_event_processed_at = NOW(),
             updated_at = NOW()
         WHERE payment_webhook_event_id = $1`,
        [webhook.payment_webhook_event_id, payment.payment_id],
      );

      await client.query(
        `INSERT INTO audit_log (
           audit_log_entity_type, audit_log_entity_id,
           audit_log_from_status, audit_log_to_status,
           audit_log_actor, audit_log_metadata
         )
         VALUES ('booking_order', $1, $2, $3, 'webhook:processor', $4::jsonb)`,
        [
          order.booking_order_id,
          order.booking_order_status,
          targetOrderStatus,
          JSON.stringify({
            paymentId: payment.payment_id,
            providerEventId: payload.providerEventId,
            webhookStatus: 'failed',
          }),
        ],
      );

      return 'payment_failed';
    },
    { syncCommit: 'remote_apply', pool: deps.pool },
  );

  logger.info(
    {
      webhookEventId: payload.webhookEventId,
      provider: payload.provider,
      providerEventId: payload.providerEventId,
      outcome,
    },
    'Processed payment webhook job',
  );

  return outcome;
}
