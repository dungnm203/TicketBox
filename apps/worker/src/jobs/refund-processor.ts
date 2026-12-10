import {
  sortLockIdsAscending,
  type BookingOrderStatus,
  type RefundProcessJobPayload,
} from '@ticketbox/contracts';
import {
  runCpTransaction,
  type CpTransactionOptions,
  type PgPoolClient,
} from '@ticketbox/database';
import { workerLogger, type WorkerLogger } from '../lib/logger.js';

export type RefundOutcome = 'refunded' | 'already_refunded' | 'duplicate';

export interface RefundProcessorDeps {
  pool?: CpTransactionOptions['pool'];
  runTx?: typeof runCpTransaction;
  logger?: Pick<WorkerLogger, 'info' | 'warn' | 'error' | 'debug'>;
}

interface LockedOrderRow {
  booking_order_id: string;
  booking_order_public_id: string;
  booking_order_status: BookingOrderStatus;
  user_id: string;
  event_id: string;
  event_public_id: string;
}

interface ReleasableSeatHoldRow {
  seat_hold_id: string;
  event_seat_id: string;
}

interface ReleasableTierHoldRow {
  tier_hold_id: string;
  ticket_tier_id: string;
  tier_hold_qty: number;
  tier_hold_status: string;
}

export async function processRefundJob(
  payload: RefundProcessJobPayload,
  deps: RefundProcessorDeps = {},
): Promise<RefundOutcome> {
  const executeTx = deps.runTx ?? runCpTransaction;
  const logger = deps.logger ?? workerLogger;

  const outcome = await executeTx<RefundOutcome>(
    async (client: PgPoolClient) => {
      const dedupeRes = await client.query<{ outbox_event_id: string }>(
        `INSERT INTO processed_event (processed_event_consumer, outbox_event_id)
         VALUES ('refund-processor', $1)
         ON CONFLICT (processed_event_consumer, outbox_event_id) DO NOTHING
         RETURNING outbox_event_id`,
        [payload.outboxEventId],
      );

      if (dedupeRes.rows.length === 0) {
        return 'duplicate';
      }

      const orderRes = await client.query<LockedOrderRow>(
        `SELECT o.booking_order_id, o.booking_order_public_id, o.booking_order_status,
                o.user_id, o.event_id, e.event_public_id
         FROM booking_order o
         JOIN event e ON e.event_id = o.event_id
         WHERE o.booking_order_id = $1
         FOR UPDATE OF o`,
        [payload.bookingOrderId],
      );

      const order = orderRes.rows[0];
      if (!order) {
        throw new Error(`Booking order ${payload.bookingOrderId} not found for refund`);
      }

      if (order.booking_order_status === 'refunded') {
        await client.query(
          `INSERT INTO audit_log (
             audit_log_entity_type, audit_log_entity_id,
             audit_log_from_status, audit_log_to_status,
             audit_log_actor, audit_log_metadata
           )
           VALUES ('booking_order', $1, 'refunded', 'refunded', 'worker:refund-processor', $2::jsonb)`,
          [
            order.booking_order_id,
            JSON.stringify({
              outboxEventId: payload.outboxEventId,
              pspRefundDispatched: true,
              providerRef: payload.providerRef,
              amount: payload.amount,
              currency: payload.currency,
              reason: payload.reason,
            }),
          ],
        );
        return 'already_refunded';
      }

      if (
        order.booking_order_status !== 'payment_received_seat_lost' &&
        order.booking_order_status !== 'confirmed'
      ) {
        throw new Error(
          `Cannot refund order ${order.booking_order_id} in status ${order.booking_order_status}`,
        );
      }

      const seatHoldsRes = await client.query<ReleasableSeatHoldRow>(
        `SELECT seat_hold_id, event_seat_id
         FROM seat_hold
         WHERE booking_order_id = $1
           AND seat_hold_status IN ('confirmed', 'active', 'payment_pending')
         ORDER BY event_seat_id ASC
         FOR UPDATE`,
        [order.booking_order_id],
      );

      const tierHoldsRes = await client.query<ReleasableTierHoldRow>(
        `SELECT tier_hold_id, ticket_tier_id, tier_hold_qty, tier_hold_status
         FROM tier_hold
         WHERE booking_order_id = $1
           AND tier_hold_status IN ('confirmed', 'active', 'payment_pending')
         ORDER BY ticket_tier_id ASC
         FOR UPDATE`,
        [order.booking_order_id],
      );

      if (seatHoldsRes.rows.length > 0) {
        await client.query(
          `UPDATE seat_hold
           SET seat_hold_status = 'released', updated_at = NOW()
           WHERE seat_hold_id = ANY($1::bigint[])`,
          [seatHoldsRes.rows.map((r) => r.seat_hold_id)],
        );

        await client.query(
          `UPDATE event_seat
           SET event_seat_status = 'available',
               event_seat_version = event_seat_version + 1,
               updated_at = NOW()
           WHERE event_seat_id = ANY($1::bigint[])
             AND event_seat_status IN ('sold', 'held')`,
          [seatHoldsRes.rows.map((r) => r.event_seat_id)],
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
              changes: seatHoldsRes.rows.map((r) => ({
                eventSeatId: Number(r.event_seat_id),
                status: 'available',
              })),
            }),
          ],
        );
      }

      let tierQtyTotal = 0;
      if (tierHoldsRes.rows.length > 0) {
        await client.query(
          `UPDATE tier_hold
           SET tier_hold_status = 'released', updated_at = NOW()
           WHERE tier_hold_id = ANY($1::bigint[])`,
          [tierHoldsRes.rows.map((r) => r.tier_hold_id)],
        );

        const deltaByTier = new Map<bigint, { soldDelta: number; heldDelta: number }>();
        for (const row of tierHoldsRes.rows) {
          const tierId = BigInt(row.ticket_tier_id);
          const entry = deltaByTier.get(tierId) ?? { soldDelta: 0, heldDelta: 0 };
          if (row.tier_hold_status === 'confirmed') {
            entry.soldDelta += row.tier_hold_qty;
          } else {
            entry.heldDelta += row.tier_hold_qty;
          }
          deltaByTier.set(tierId, entry);
          tierQtyTotal += row.tier_hold_qty;
        }

        const tierOutboxChanges: Array<{
          ticketTierId: number;
          heldDelta?: number;
          soldDelta?: number;
        }> = [];
        for (const tierId of sortLockIdsAscending(Array.from(deltaByTier.keys()))) {
          const entry = deltaByTier.get(tierId) ?? { soldDelta: 0, heldDelta: 0 };
          await client.query(
            `UPDATE ticket_tier
             SET ticket_tier_sold_qty = GREATEST(0, ticket_tier_sold_qty - $2),
                 ticket_tier_held_qty = GREATEST(0, ticket_tier_held_qty - $3),
                 ticket_tier_version = ticket_tier_version + 1,
                 updated_at = NOW()
             WHERE ticket_tier_id = $1`,
            [tierId.toString(), entry.soldDelta, entry.heldDelta],
          );
          tierOutboxChanges.push({
            ticketTierId: Number(tierId),
            ...(entry.heldDelta > 0 ? { heldDelta: -entry.heldDelta } : {}),
            ...(entry.soldDelta > 0 ? { soldDelta: -entry.soldDelta } : {}),
          });
        }

        if (tierOutboxChanges.length > 0) {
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
                changes: tierOutboxChanges,
              }),
            ],
          );
        }
      }

      await client.query(
        `UPDATE ticket
         SET ticket_status = 'void', updated_at = NOW()
         WHERE booking_order_id = $1 AND ticket_status = 'valid'`,
        [order.booking_order_id],
      );

      const totalReleased = seatHoldsRes.rows.length + tierQtyTotal;
      if (totalReleased > 0) {
        await client.query(
          `UPDATE user_event_quota
           SET user_event_quota_used_qty = GREATEST(0, user_event_quota_used_qty - $3),
               updated_at = NOW()
           WHERE user_id = $1 AND event_id = $2`,
          [order.user_id, order.event_id, totalReleased],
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

      if (payload.paymentId) {
        await client.query(
          `UPDATE payment
           SET payment_status = 'refunded', updated_at = NOW()
           WHERE payment_id = $1`,
          [payload.paymentId],
        );
      } else {
        await client.query(
          `UPDATE payment
           SET payment_status = 'refunded', updated_at = NOW()
           WHERE booking_order_id = $1 AND payment_status = 'succeeded'`,
          [order.booking_order_id],
        );
      }

      await client.query(
        `INSERT INTO audit_log (
           audit_log_entity_type, audit_log_entity_id,
           audit_log_from_status, audit_log_to_status,
           audit_log_actor, audit_log_metadata
         )
         VALUES ('booking_order', $1, $2, 'refunded', 'worker:refund-processor', $3::jsonb)`,
        [
          order.booking_order_id,
          order.booking_order_status,
          JSON.stringify({
            outboxEventId: payload.outboxEventId,
            paymentId: payload.paymentId,
            providerRef: payload.providerRef,
            amount: payload.amount,
            currency: payload.currency,
            reason: payload.reason,
          }),
        ],
      );

      return 'refunded';
    },
    { syncCommit: 'remote_apply', pool: deps.pool },
  );

  logger.info(
    {
      outboxEventId: payload.outboxEventId,
      orderId: payload.orderId,
      bookingOrderId: payload.bookingOrderId,
      outcome,
    },
    'Processed refund job',
  );

  return outcome;
}
