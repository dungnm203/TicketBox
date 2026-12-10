import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  computeRetryDelayMs,
  ERROR_CODES,
  sortLockIdsAscending,
  type LockStrategy,
} from '@ticketbox/contracts';
import type { PgPoolClient } from '@ticketbox/database';
import {
  DomainError,
  getPgConstraintName,
  getPgErrorCode,
  isRetryablePgError,
} from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import type {
  ConcurrencyRetryOptions,
  ReleasedInventorySummary,
  ReleasedTierSummary,
  ReservedSeat,
  ReservedTier,
  TierRequestItem,
} from '../domain/inventory.types.js';

interface SeatJoinRow {
  event_seat_id: string;
  event_area_id: string;
  event_seat_row: string;
  event_seat_number: number;
  event_seat_status: string;
  event_seat_version: number;
  event_area_name: string;
  event_area_price_amount: string;
  event_area_currency: string;
}

interface TierUpdateRow {
  ticket_tier_id: string;
  event_area_name: string;
  event_area_price_amount: string;
  event_area_currency: string;
}

interface ActiveSeatHoldRow {
  seat_hold_id: string;
  event_seat_id: string;
}

interface ActiveTierHoldRow {
  tier_hold_id: string;
  ticket_tier_id: string;
  tier_hold_qty: number;
}

const DEFAULT_MAX_RETRIES = 3;

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function mapSeatRow(row: SeatJoinRow): ReservedSeat {
  return {
    eventSeatId: BigInt(row.event_seat_id),
    eventAreaId: BigInt(row.event_area_id),
    areaName: row.event_area_name,
    row: row.event_seat_row,
    seatNumber: row.event_seat_number,
    priceAmount: BigInt(row.event_area_price_amount),
    currency: row.event_area_currency,
  };
}

@Injectable()
export class InventoryService {
  constructor(@Optional() @Inject(MetricsService) private readonly metricsService?: MetricsService) {}

  async executeWithConcurrencyRetry<T>(
    operation: () => Promise<T>,
    options: ConcurrencyRetryOptions = {},
  ): Promise<T> {
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const sleepFn = options.sleepFn ?? defaultSleep;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        if (!isRetryablePgError(error)) {
          throw error;
        }

        const sqlstate = getPgErrorCode(error);
        if (sqlstate === '40P01' || sqlstate === '40001') {
          this.metricsService?.recordTxRetry(sqlstate);
        }

        if (attempt >= maxRetries) {
          throw new DomainError(
            ERROR_CODES.CONCURRENCY_CONFLICT,
            'Xung đột giao dịch đồng thời, vui lòng thử lại',
            409,
            { sqlstate, retries: maxRetries },
          );
        }

        const delayMs = computeRetryDelayMs({
          attempt: attempt + 1,
          baseDelayMs: options.baseDelayMs,
          maxDelayMs: options.maxDelayMs,
          randomFn: options.randomFn,
        });
        await sleepFn(delayMs);
      }
    }

    throw new DomainError(ERROR_CODES.CONCURRENCY_CONFLICT, 'Xung đột giao dịch đồng thời', 409);
  }

  async reserveSeats(
    client: PgPoolClient,
    eventId: bigint,
    rawSeatIds: readonly bigint[],
    strategy: LockStrategy,
  ): Promise<ReservedSeat[]> {
    if (rawSeatIds.length === 0) {
      return [];
    }

    const sortedIds = sortLockIdsAscending(rawSeatIds);
    const idStrings = sortedIds.map((id) => id.toString());

    switch (strategy) {
      case 'pessimistic_nowait':
      case 'redis_gate_db_commit':
        // Ở Chặng 2 (trước khi nối Redis Lua pre-gate ở Chặng 3), redis_gate_db_commit fallback
        // an toàn sang khóa authoritative trên PostgreSQL Primary để giữ bất biến oversell == 0.
        return this.reserveSeatsPessimisticNoWait(client, eventId, sortedIds, idStrings);

      case 'pessimistic_skip_locked':
        return this.reserveSeatsSkipLocked(client, eventId, sortedIds, idStrings);

      case 'optimistic_cas':
        return this.reserveSeatsOptimisticCas(client, eventId, sortedIds, idStrings);

      case 'serializable_ssi':
        return this.reserveSeatsSerializableSsi(client, eventId, sortedIds, idStrings);
    }
  }

  async reserveBestAvailableSeats(
    client: PgPoolClient,
    eventId: bigint,
    eventAreaId: bigint,
    quantity: number,
  ): Promise<ReservedSeat[]> {
    if (quantity <= 0) {
      return [];
    }

    const selectRes = await client.query<SeatJoinRow>(
      `SELECT s.event_seat_id, s.event_area_id, s.event_seat_row, s.event_seat_number,
              s.event_seat_status, s.event_seat_version,
              a.event_area_name, a.event_area_price_amount, a.event_area_currency
       FROM event_seat s
       JOIN event_area a ON a.event_area_id = s.event_area_id
       WHERE s.event_id = $1
         AND s.event_area_id = $2
         AND s.event_seat_status = 'available'
       ORDER BY s.event_seat_id ASC
       FOR UPDATE OF s SKIP LOCKED
       LIMIT $3`,
      [eventId.toString(), eventAreaId.toString(), quantity],
    );

    if (selectRes.rows.length < quantity) {
      throw new DomainError(ERROR_CODES.SOLD_OUT, 'Không đủ ghế trống trong khu vực đã chọn', 409);
    }

    const chosenIds = selectRes.rows.map((row) => row.event_seat_id);
    await this.markSeatsHeldBatch(client, eventId, chosenIds);
    return selectRes.rows.map(mapSeatRow);
  }

  async reserveTiers(
    client: PgPoolClient,
    eventId: bigint,
    rawTiers: readonly TierRequestItem[],
  ): Promise<ReservedTier[]> {
    if (rawTiers.length === 0) {
      return [];
    }

    // Gom số lượng nếu client gửi trùng ticketTierId và khóa theo thứ tự ID tăng dần
    const qtyByTier = new Map<bigint, number>();
    for (const item of rawTiers) {
      qtyByTier.set(item.ticketTierId, (qtyByTier.get(item.ticketTierId) ?? 0) + item.quantity);
    }

    const sortedTierIds = sortLockIdsAscending(Array.from(qtyByTier.keys()));
    const reserved: ReservedTier[] = [];

    for (const tierId of sortedTierIds) {
      const quantity = qtyByTier.get(tierId) ?? 0;
      let updateRes;
      try {
        updateRes = await client.query<TierUpdateRow>(
          `UPDATE ticket_tier AS t
           SET ticket_tier_held_qty = t.ticket_tier_held_qty + $3,
               ticket_tier_version = t.ticket_tier_version + 1,
               updated_at = NOW()
           FROM event_area AS a
           WHERE t.ticket_tier_id = $1
             AND t.event_id = $2
             AND a.event_area_id = t.event_area_id
             AND t.ticket_tier_sold_qty + t.ticket_tier_held_qty + $3 <= t.ticket_tier_capacity
           RETURNING t.ticket_tier_id, a.event_area_name, a.event_area_price_amount, a.event_area_currency`,
          [tierId.toString(), eventId.toString(), quantity],
        );
      } catch (error) {
        if (getPgErrorCode(error) === '23514') {
          throw new DomainError(ERROR_CODES.SOLD_OUT, 'Khu vực vé đứng đã hết vé', 409, {
            ticketTierId: Number(tierId),
          });
        }
        throw error;
      }

      const row = updateRes.rows[0];
      if (!row) {
        const existsRes = await client.query<{ ticket_tier_id: string }>(
          `SELECT ticket_tier_id FROM ticket_tier WHERE ticket_tier_id = $1 AND event_id = $2`,
          [tierId.toString(), eventId.toString()],
        );
        if (existsRes.rowCount === 0) {
          throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy hạng vé trong sự kiện', 404, {
            ticketTierId: Number(tierId),
          });
        }
        throw new DomainError(ERROR_CODES.SOLD_OUT, 'Khu vực vé đứng không đủ số lượng còn lại', 409, {
          ticketTierId: Number(tierId),
        });
      }

      reserved.push({
        ticketTierId: BigInt(row.ticket_tier_id),
        areaName: row.event_area_name,
        quantity,
        unitPriceAmount: BigInt(row.event_area_price_amount),
        currency: row.event_area_currency,
      });
    }

    return reserved;
  }

  async reserveUserQuota(
    client: PgPoolClient,
    userId: bigint,
    eventId: bigint,
    requestedQty: number,
    limitQty: number,
  ): Promise<number> {
    if (requestedQty > limitQty) {
      throw new DomainError(
        ERROR_CODES.TICKET_LIMIT_EXCEEDED,
        `Vượt quá giới hạn tối đa ${limitQty} vé cho mỗi người dùng`,
        409,
        { limit: limitQty, requested: requestedQty },
      );
    }

    try {
      const res = await client.query<{ user_event_quota_used_qty: number }>(
        `INSERT INTO user_event_quota (
           user_id, event_id, user_event_quota_used_qty, user_event_quota_limit_qty
         )
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, event_id)
         DO UPDATE SET
           user_event_quota_used_qty = user_event_quota.user_event_quota_used_qty + EXCLUDED.user_event_quota_used_qty,
           user_event_quota_limit_qty = EXCLUDED.user_event_quota_limit_qty,
           updated_at = NOW()
         RETURNING user_event_quota_used_qty`,
        [userId.toString(), eventId.toString(), requestedQty, limitQty],
      );
      return res.rows[0]?.user_event_quota_used_qty ?? requestedQty;
    } catch (error) {
      if (
        getPgErrorCode(error) === '23514' &&
        (getPgConstraintName(error) === 'ck_user_event_quota__within_limit' ||
          getPgConstraintName(error) === undefined)
      ) {
        throw new DomainError(
          ERROR_CODES.TICKET_LIMIT_EXCEEDED,
          `Vượt quá giới hạn tối đa ${limitQty} vé cho mỗi người dùng`,
          409,
          { limit: limitQty },
        );
      }
      throw error;
    }
  }

  async releaseOrderHolds(
    client: PgPoolClient,
    bookingOrderId: bigint,
    userId: bigint,
    eventId: bigint,
  ): Promise<ReleasedInventorySummary> {
    const seatHoldsRes = await client.query<ActiveSeatHoldRow>(
      `SELECT seat_hold_id, event_seat_id
       FROM seat_hold
       WHERE booking_order_id = $1
         AND seat_hold_status IN ('active', 'payment_pending')
       ORDER BY event_seat_id ASC
       FOR UPDATE`,
      [bookingOrderId.toString()],
    );

    const tierHoldsRes = await client.query<ActiveTierHoldRow>(
      `SELECT tier_hold_id, ticket_tier_id, tier_hold_qty
       FROM tier_hold
       WHERE booking_order_id = $1
         AND tier_hold_status IN ('active', 'payment_pending')
       ORDER BY ticket_tier_id ASC
       FOR UPDATE`,
      [bookingOrderId.toString()],
    );

    const releasedSeatIds: bigint[] = [];
    if (seatHoldsRes.rows.length > 0) {
      const seatHoldIds = seatHoldsRes.rows.map((r) => r.seat_hold_id);
      const seatIdStrings = seatHoldsRes.rows.map((r) => r.event_seat_id);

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
           AND event_seat_status = 'held'`,
        [seatIdStrings],
      );

      for (const row of seatHoldsRes.rows) {
        releasedSeatIds.push(BigInt(row.event_seat_id));
      }
    }

    const releasedTiers: ReleasedTierSummary[] = [];
    let releasedTierQtyTotal = 0;

    if (tierHoldsRes.rows.length > 0) {
      const tierHoldIds = tierHoldsRes.rows.map((r) => r.tier_hold_id);
      await client.query(
        `UPDATE tier_hold
         SET tier_hold_status = 'released', updated_at = NOW()
         WHERE tier_hold_id = ANY($1::bigint[])`,
        [tierHoldIds],
      );

      const qtyByTier = new Map<bigint, number>();
      for (const row of tierHoldsRes.rows) {
        const tierId = BigInt(row.ticket_tier_id);
        qtyByTier.set(tierId, (qtyByTier.get(tierId) ?? 0) + row.tier_hold_qty);
        releasedTierQtyTotal += row.tier_hold_qty;
      }

      const sortedTierIds = sortLockIdsAscending(Array.from(qtyByTier.keys()));
      for (const tierId of sortedTierIds) {
        const qty = qtyByTier.get(tierId) ?? 0;
        await client.query(
          `UPDATE ticket_tier
           SET ticket_tier_held_qty = ticket_tier_held_qty - $2,
               ticket_tier_version = ticket_tier_version + 1,
               updated_at = NOW()
           WHERE ticket_tier_id = $1`,
          [tierId.toString(), qty],
        );
        releasedTiers.push({ ticketTierId: tierId, quantity: qty });
      }
    }

    const totalReleasedQty = releasedSeatIds.length + releasedTierQtyTotal;
    if (totalReleasedQty > 0) {
      await client.query(
        `UPDATE user_event_quota
         SET user_event_quota_used_qty = GREATEST(0, user_event_quota_used_qty - $3),
             updated_at = NOW()
         WHERE user_id = $1 AND event_id = $2`,
        [userId.toString(), eventId.toString(), totalReleasedQty],
      );
    }

    return { releasedSeatIds, releasedTiers };
  }

  private async reserveSeatsPessimisticNoWait(
    client: PgPoolClient,
    eventId: bigint,
    sortedIds: bigint[],
    idStrings: string[],
  ): Promise<ReservedSeat[]> {
    let selectRes;
    try {
      // Dùng FOR UPDATE OF s NOWAIT để chỉ khóa dòng event_seat, KHÔNG khóa event_area.
      selectRes = await client.query<SeatJoinRow>(
        `SELECT s.event_seat_id, s.event_area_id, s.event_seat_row, s.event_seat_number,
                s.event_seat_status, s.event_seat_version,
                a.event_area_name, a.event_area_price_amount, a.event_area_currency
         FROM event_seat s
         JOIN event_area a ON a.event_area_id = s.event_area_id
         WHERE s.event_id = $1
           AND s.event_seat_id = ANY($2::bigint[])
         ORDER BY s.event_seat_id ASC
         FOR UPDATE OF s NOWAIT`,
        [eventId.toString(), idStrings],
      );
    } catch (error) {
      if (getPgErrorCode(error) === '55P03') {
        this.metricsService?.recordTxRetry('55P03');
        throw new DomainError(
          ERROR_CODES.SEAT_CONFLICT,
          'Ghế đang được người khác giữ khóa, vui lòng chọn ghế khác',
          409,
          { eventSeatIds: sortedIds.map(Number) },
        );
      }
      throw error;
    }

    this.assertAllSeatsExistAndAvailable(selectRes.rows, sortedIds);
    await this.markSeatsHeldBatch(client, eventId, idStrings);
    return selectRes.rows.map(mapSeatRow);
  }

  private async reserveSeatsSkipLocked(
    client: PgPoolClient,
    eventId: bigint,
    sortedIds: bigint[],
    idStrings: string[],
  ): Promise<ReservedSeat[]> {
    const selectRes = await client.query<SeatJoinRow>(
      `SELECT s.event_seat_id, s.event_area_id, s.event_seat_row, s.event_seat_number,
              s.event_seat_status, s.event_seat_version,
              a.event_area_name, a.event_area_price_amount, a.event_area_currency
       FROM event_seat s
       JOIN event_area a ON a.event_area_id = s.event_area_id
       WHERE s.event_id = $1
         AND s.event_seat_id = ANY($2::bigint[])
         AND s.event_seat_status = 'available'
       ORDER BY s.event_seat_id ASC
       FOR UPDATE OF s SKIP LOCKED`,
      [eventId.toString(), idStrings],
    );

    if (selectRes.rows.length < sortedIds.length) {
      throw new DomainError(
        ERROR_CODES.SEAT_CONFLICT,
        'Một hoặc nhiều ghế đã bị giữ hoặc đang bị khóa bởi giao dịch khác',
        409,
        { eventSeatIds: sortedIds.map(Number) },
      );
    }

    await this.markSeatsHeldBatch(client, eventId, idStrings);
    return selectRes.rows.map(mapSeatRow);
  }

  private async reserveSeatsOptimisticCas(
    client: PgPoolClient,
    eventId: bigint,
    sortedIds: bigint[],
    idStrings: string[],
  ): Promise<ReservedSeat[]> {
    const selectRes = await client.query<SeatJoinRow>(
      `SELECT s.event_seat_id, s.event_area_id, s.event_seat_row, s.event_seat_number,
              s.event_seat_status, s.event_seat_version,
              a.event_area_name, a.event_area_price_amount, a.event_area_currency
       FROM event_seat s
       JOIN event_area a ON a.event_area_id = s.event_area_id
       WHERE s.event_id = $1
         AND s.event_seat_id = ANY($2::bigint[])
       ORDER BY s.event_seat_id ASC`,
      [eventId.toString(), idStrings],
    );

    this.assertAllSeatsExistAndAvailable(selectRes.rows, sortedIds);

    for (const row of selectRes.rows) {
      const casRes = await client.query<{ event_seat_id: string }>(
        `UPDATE event_seat
         SET event_seat_status = 'held',
             event_seat_version = event_seat_version + 1,
             updated_at = NOW()
         WHERE event_id = $1
           AND event_seat_id = $2
           AND event_seat_status = 'available'
           AND event_seat_version = $3
         RETURNING event_seat_id`,
        [eventId.toString(), row.event_seat_id, row.event_seat_version],
      );

      if (casRes.rowCount !== 1) {
        throw new DomainError(
          ERROR_CODES.CONCURRENCY_CONFLICT,
          'Ghế vừa được người khác đặt trước (CAS conflict)',
          409,
          { eventSeatId: Number(row.event_seat_id) },
        );
      }
    }

    return selectRes.rows.map(mapSeatRow);
  }

  private async reserveSeatsSerializableSsi(
    client: PgPoolClient,
    eventId: bigint,
    sortedIds: bigint[],
    idStrings: string[],
  ): Promise<ReservedSeat[]> {
    const selectRes = await client.query<SeatJoinRow>(
      `SELECT s.event_seat_id, s.event_area_id, s.event_seat_row, s.event_seat_number,
              s.event_seat_status, s.event_seat_version,
              a.event_area_name, a.event_area_price_amount, a.event_area_currency
       FROM event_seat s
       JOIN event_area a ON a.event_area_id = s.event_area_id
       WHERE s.event_id = $1
         AND s.event_seat_id = ANY($2::bigint[])
       ORDER BY s.event_seat_id ASC`,
      [eventId.toString(), idStrings],
    );

    this.assertAllSeatsExistAndAvailable(selectRes.rows, sortedIds);
    await this.markSeatsHeldBatch(client, eventId, idStrings);
    return selectRes.rows.map(mapSeatRow);
  }

  private assertAllSeatsExistAndAvailable(rows: SeatJoinRow[], sortedIds: bigint[]): void {
    if (rows.length !== sortedIds.length) {
      const found = new Set(rows.map((r) => BigInt(r.event_seat_id)));
      const missing = sortedIds.filter((id) => !found.has(id)).map(Number);
      throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy ghế trong sự kiện', 404, {
        eventSeatIds: missing,
      });
    }

    const unavailable = rows
      .filter((r) => r.event_seat_status !== 'available')
      .map((r) => Number(r.event_seat_id));
    if (unavailable.length > 0) {
      throw new DomainError(
        ERROR_CODES.SEAT_ALREADY_HELD,
        'Một hoặc nhiều ghế đã được người khác giữ hoặc bán',
        409,
        { eventSeatIds: unavailable },
      );
    }
  }

  private async markSeatsHeldBatch(
    client: PgPoolClient,
    eventId: bigint,
    seatIdStrings: string[],
  ): Promise<void> {
    const updateRes = await client.query<{ event_seat_id: string }>(
      `UPDATE event_seat
       SET event_seat_status = 'held',
           event_seat_version = event_seat_version + 1,
           updated_at = NOW()
       WHERE event_id = $1
         AND event_seat_id = ANY($2::bigint[])
         AND event_seat_status = 'available'
       RETURNING event_seat_id`,
      [eventId.toString(), seatIdStrings],
    );

    if (updateRes.rowCount !== seatIdStrings.length) {
      throw new DomainError(
        ERROR_CODES.SEAT_ALREADY_HELD,
        'Một hoặc nhiều ghế vừa được người khác giữ',
        409,
      );
    }
  }
}
