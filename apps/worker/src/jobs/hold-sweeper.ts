import { sortLockIdsAscending } from '@ticketbox/contracts';
import {
  runCpTransaction,
  type CpTransactionOptions,
  type PgPoolClient,
} from '@ticketbox/database';
import { workerLogger, type WorkerLogger } from '../lib/logger.js';

export interface HoldSweeperResult {
  releasedOrders: number;
  releasedSeats: number;
  releasedTiers: number;
}

export interface HoldSweeperDeps {
  pool?: CpTransactionOptions['pool'];
  runTx?: typeof runCpTransaction;
  logger?: Pick<WorkerLogger, 'info' | 'warn' | 'error' | 'debug'>;
}

interface ExpiredOrderRow {
  booking_order_id: string;
  booking_order_public_id: string;
  booking_order_status: 'pending' | 'payment_pending';
  user_id: string;
  event_id: string;
  event_public_id: string;
}

interface SeatHoldRow {
  seat_hold_id: string;
  event_seat_id: string;
}

interface TierHoldRow {
  tier_hold_id: string;
  ticket_tier_id: string;
  tier_hold_qty: number;
}

export async function runHoldSweeperOnce(
  deps: HoldSweeperDeps = {},
): Promise<HoldSweeperResult> {
  const executeTx = deps.runTx ?? runCpTransaction;
  const logger = deps.logger ?? workerLogger;

  const result = await executeTx<HoldSweeperResult>(
    async (client: PgPoolClient) => {
      const expiredOrdersRes = await client.query<ExpiredOrderRow>(
        `SELECT o.booking_order_id, o.booking_order_public_id, o.booking_order_status,
                o.user_id, o.event_id, e.event_public_id
         FROM booking_order o
         JOIN event e ON e.event_id = o.event_id
         WHERE (o.booking_order_status = 'pending' AND o.booking_order_expires_at <= NOW())
            OR (o.booking_order_status = 'payment_pending' AND o.booking_order_payment_deadline_at <= NOW())
         ORDER BY o.booking_order_id ASC
         FOR UPDATE OF o SKIP LOCKED
         LIMIT 100`,
      );

      if (expiredOrdersRes.rows.length === 0) {
        return { releasedOrders: 0, releasedSeats: 0, releasedTiers: 0 };
      }

      let releasedOrders = 0;
      let releasedSeats = 0;
      let releasedTiers = 0;

      for (const order of expiredOrdersRes.rows) {
        const bookingOrderId = order.booking_order_id;
        const eventId = order.event_id;
        const userId = order.user_id;

        const seatHoldsRes = await client.query<SeatHoldRow>(
          `SELECT seat_hold_id, event_seat_id
           FROM seat_hold
           WHERE booking_order_id = $1
             AND seat_hold_status IN ('active', 'payment_pending')
           ORDER BY event_seat_id ASC
           FOR UPDATE`,
          [bookingOrderId],
        );

        const tierHoldsRes = await client.query<TierHoldRow>(
          `SELECT tier_hold_id, ticket_tier_id, tier_hold_qty
           FROM tier_hold
           WHERE booking_order_id = $1
             AND tier_hold_status IN ('active', 'payment_pending')
           ORDER BY ticket_tier_id ASC
           FOR UPDATE`,
          [bookingOrderId],
        );

        const releasedSeatIds: string[] = [];
        if (seatHoldsRes.rows.length > 0) {
          const seatHoldIds = seatHoldsRes.rows.map((r) => r.seat_hold_id);
          const seatIds = seatHoldsRes.rows.map((r) => r.event_seat_id);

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

          for (const row of seatHoldsRes.rows) {
            releasedSeatIds.push(row.event_seat_id);
          }
          releasedSeats += releasedSeatIds.length;
        }

        const releasedTierChanges: Array<{ ticketTierId: bigint; quantity: number }> = [];
        let orderTierQtyTotal = 0;

        if (tierHoldsRes.rows.length > 0) {
          const tierHoldIds = tierHoldsRes.rows.map((r) => r.tier_hold_id);

          await client.query(
            `UPDATE tier_hold
             SET tier_hold_status = 'expired', updated_at = NOW()
             WHERE tier_hold_id = ANY($1::bigint[])`,
            [tierHoldIds],
          );

          const qtyByTier = new Map<bigint, number>();
          for (const row of tierHoldsRes.rows) {
            const tierId = BigInt(row.ticket_tier_id);
            qtyByTier.set(tierId, (qtyByTier.get(tierId) ?? 0) + row.tier_hold_qty);
            orderTierQtyTotal += row.tier_hold_qty;
          }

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
            releasedTierChanges.push({ ticketTierId: tierId, quantity: qty });
          }

          releasedTiers += orderTierQtyTotal;
        }

        const totalReleasedQty = releasedSeatIds.length + orderTierQtyTotal;
        if (totalReleasedQty > 0) {
          await client.query(
            `UPDATE user_event_quota
             SET user_event_quota_used_qty = GREATEST(0, user_event_quota_used_qty - $3),
                 updated_at = NOW()
             WHERE user_id = $1 AND event_id = $2`,
            [userId, eventId, totalReleasedQty],
          );
        }

        await client.query(
          `UPDATE booking_order
           SET booking_order_status = 'expired',
               booking_order_version = booking_order_version + 1,
               updated_at = NOW()
           WHERE booking_order_id = $1
             AND booking_order_status IN ('pending', 'payment_pending')`,
          [bookingOrderId],
        );

        if (releasedSeatIds.length > 0) {
          await client.query(
            `INSERT INTO outbox_event (
               outbox_event_aggregate_type, outbox_event_aggregate_id,
               outbox_event_type, outbox_event_payload
             )
             VALUES ('event', $1, 'seat.changed', $2::jsonb)`,
            [
              eventId,
              JSON.stringify({
                eventId: order.event_public_id,
                orderId: order.booking_order_public_id,
                changes: releasedSeatIds.map((id) => ({
                  eventSeatId: Number(id),
                  status: 'available',
                })),
              }),
            ],
          );
        }

        if (releasedTierChanges.length > 0) {
          await client.query(
            `INSERT INTO outbox_event (
               outbox_event_aggregate_type, outbox_event_aggregate_id,
               outbox_event_type, outbox_event_payload
             )
             VALUES ('event', $1, 'tier.changed', $2::jsonb)`,
            [
              eventId,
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

        await client.query(
          `INSERT INTO audit_log (
             audit_log_entity_type, audit_log_entity_id,
             audit_log_from_status, audit_log_to_status,
             audit_log_actor, audit_log_metadata
           )
           VALUES ('booking_order', $1, $2, 'expired', 'worker:sweeper', $3::jsonb)`,
          [
            bookingOrderId,
            order.booking_order_status,
            JSON.stringify({
              releasedSeatCount: releasedSeatIds.length,
              releasedTierQty: orderTierQtyTotal,
            }),
          ],
        );

        releasedOrders += 1;
      }

      return { releasedOrders, releasedSeats, releasedTiers };
    },
    { syncCommit: 'on', pool: deps.pool },
  );

  if (result.releasedOrders > 0) {
    logger.info(result, 'Hold sweeper released expired orders');
  }

  return result;
}
