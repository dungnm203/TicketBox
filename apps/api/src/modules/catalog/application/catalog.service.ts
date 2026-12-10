import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  ERROR_CODES,
  REDIS_KEYS,
  type ListEventsQuery,
} from '@ticketbox/contracts';
import {
  getPrimaryPool,
  getReplicaLagMs,
  getReplicaPool,
} from '@ticketbox/database';
import type { FastifyReply } from 'fastify';
import { apiLogger } from '../../../common/context/logger.js';
import type { TicketboxRequestContext } from '../../../common/context/request-context.js';
import { DomainError } from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import { RedisService } from '../../../common/redis/redis.service.js';
import type {
  EventAreaSummary,
  EventDetailResponse,
  EventListResponse,
  EventStatus,
  EventSummaryItem,
  SeatMapAreaItem,
  SeatMapSeatItem,
  SeatMapSnapshot,
} from '../domain/catalog.types.js';

export const CATALOG_DB_PORT = Symbol('CATALOG_DB_PORT');

export interface CatalogQueryablePool {
  query: <TRow extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: TRow[]; rowCount: number | null }>;
}

export interface CatalogDbPort {
  getPrimaryPool: () => CatalogQueryablePool;
  getReplicaPool: () => CatalogQueryablePool;
  getReplicaLagMs: () => Promise<number | null>;
}

interface EventRow extends Record<string, unknown> {
  event_id: string;
  event_public_id: string;
  event_name: string;
  event_starts_at: Date | string;
  event_sale_starts_at: Date | string;
  event_status: EventStatus;
  event_max_tickets_per_user: number;
  event_hold_ttl_seconds: number;
  event_waiting_room_enabled: boolean;
  venue_id: string;
  venue_name: string;
  venue_address: string;
}

interface EventAreaDetailRow extends Record<string, unknown> {
  event_area_id: string;
  event_area_name: string;
  event_area_type: 'seated' | 'standing';
  event_area_price_amount: string;
  event_area_currency: string;
  ticket_tier_id: string | null;
  ticket_tier_capacity: number | null;
  ticket_tier_held_qty: number | null;
  ticket_tier_sold_qty: number | null;
  total_seats: number;
  available_seats: number;
  held_seats: number;
  sold_seats: number;
  blocked_seats: number;
}

interface EventLookupRow extends Record<string, unknown> {
  event_id: string;
  event_public_id: string;
}

interface SeatMapAreaRow extends Record<string, unknown> {
  event_area_id: string;
  event_area_name: string;
  event_area_type: 'seated' | 'standing';
  event_area_price_amount: string;
  event_area_currency: string;
  ticket_tier_id: string | null;
  ticket_tier_capacity: number | null;
  ticket_tier_held_qty: number | null;
  ticket_tier_sold_qty: number | null;
}

interface SeatMapSeatRow extends Record<string, unknown> {
  event_seat_id: string;
  event_area_id: string;
  event_seat_row: string;
  event_seat_number: number;
  event_seat_status: 'available' | 'held' | 'sold' | 'blocked';
}

const SEAT_MAP_CACHE_TTL_SECONDS = 10;
const SEAT_MAP_STALE_TTL_SECONDS = 3600;
const REBUILD_LOCK_TTL_MS = 3000;
const REBUILD_WAIT_MS = 50;
const MAX_LOCAL_STALE_SNAPSHOTS = 100;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function seatMapStaleKey(eventPublicId: string): string {
  return `seatmap:${eventPublicId}:stale`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapEventSummary(row: EventRow): EventSummaryItem {
  return {
    eventId: row.event_public_id,
    name: row.event_name,
    startsAt: new Date(row.event_starts_at).toISOString(),
    saleStartsAt: new Date(row.event_sale_starts_at).toISOString(),
    status: row.event_status,
    maxTicketsPerUser: row.event_max_tickets_per_user,
    holdTtlSeconds: row.event_hold_ttl_seconds,
    waitingRoomEnabled: row.event_waiting_room_enabled,
    venue: {
      venueId: Number(row.venue_id),
      name: row.venue_name,
      address: row.venue_address,
    },
  };
}

@Injectable()
export class CatalogService {
  private readonly db: CatalogDbPort;
  private readonly maxReplicaLagMs: number;
  private readonly staleSnapshots = new Map<string, SeatMapSnapshot>();

  constructor(
    @Inject(RedisService) private readonly redisService: RedisService,
    @Inject(MetricsService) private readonly metricsService: MetricsService,
    @Optional() @Inject(CATALOG_DB_PORT) dbPort?: CatalogDbPort,
  ) {
    this.maxReplicaLagMs = parsePositiveInt(process.env.REPLICA_MAX_LAG_MS, 1500);
    this.db = dbPort ?? {
      getPrimaryPool: () => getPrimaryPool(),
      getReplicaPool: () => getReplicaPool(),
      getReplicaLagMs: () => getReplicaLagMs(getReplicaPool()),
    };
  }

  async listEvents(
    query: ListEventsQuery,
    ctx: TicketboxRequestContext,
  ): Promise<EventListResponse> {
    const fetchLimit = query.limit + 1;
    const rows = await this.executeApQuery(ctx, async (pool) => {
      const res = await pool.query<EventRow>(
        `SELECT
           e.event_id,
           e.event_public_id,
           e.event_name,
           e.event_starts_at,
           e.event_sale_starts_at,
           e.event_status,
           e.event_max_tickets_per_user,
           e.event_hold_ttl_seconds,
           e.event_waiting_room_enabled,
           v.venue_id,
           v.venue_name,
           v.venue_address
         FROM event e
         JOIN venue v ON v.venue_id = e.venue_id
         WHERE ($1::text IS NULL OR e.event_status = $1)
           AND ($2::bigint IS NULL OR e.event_id > $2)
         ORDER BY e.event_id ASC
         LIMIT $3`,
        [query.status ?? null, query.cursor ? query.cursor.toString() : null, fetchLimit],
      );
      return res.rows;
    });

    const hasMore = rows.length > query.limit;
    const sliced = hasMore ? rows.slice(0, query.limit) : rows;
    const lastRow = sliced[sliced.length - 1];

    return {
      items: sliced.map(mapEventSummary),
      nextCursor: hasMore && lastRow ? lastRow.event_id : null,
    };
  }

  async getEventDetail(
    eventPublicId: string,
    ctx: TicketboxRequestContext,
  ): Promise<EventDetailResponse> {
    return this.executeApQuery(ctx, async (pool) => {
      const eventRes = await pool.query<EventRow>(
        `SELECT
           e.event_id,
           e.event_public_id,
           e.event_name,
           e.event_starts_at,
           e.event_sale_starts_at,
           e.event_status,
           e.event_max_tickets_per_user,
           e.event_hold_ttl_seconds,
           e.event_waiting_room_enabled,
           v.venue_id,
           v.venue_name,
           v.venue_address
         FROM event e
         JOIN venue v ON v.venue_id = e.venue_id
         WHERE e.event_public_id = $1
         LIMIT 1`,
        [eventPublicId],
      );

      const eventRow = eventRes.rows[0];
      if (!eventRow) {
        throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy sự kiện', 404);
      }

      const areasRes = await pool.query<EventAreaDetailRow>(
        `SELECT
           a.event_area_id,
           a.event_area_name,
           a.event_area_type,
           a.event_area_price_amount,
           a.event_area_currency,
           t.ticket_tier_id,
           t.ticket_tier_capacity,
           t.ticket_tier_held_qty,
           t.ticket_tier_sold_qty,
           COALESCE(sc.total_seats, 0)::int AS total_seats,
           COALESCE(sc.available_seats, 0)::int AS available_seats,
           COALESCE(sc.held_seats, 0)::int AS held_seats,
           COALESCE(sc.sold_seats, 0)::int AS sold_seats,
           COALESCE(sc.blocked_seats, 0)::int AS blocked_seats
         FROM event_area a
         LEFT JOIN ticket_tier t ON t.event_area_id = a.event_area_id
         LEFT JOIN LATERAL (
           SELECT
             COUNT(*) AS total_seats,
             COUNT(*) FILTER (WHERE s.event_seat_status = 'available') AS available_seats,
             COUNT(*) FILTER (WHERE s.event_seat_status = 'held') AS held_seats,
             COUNT(*) FILTER (WHERE s.event_seat_status = 'sold') AS sold_seats,
             COUNT(*) FILTER (WHERE s.event_seat_status = 'blocked') AS blocked_seats
           FROM event_seat s
           WHERE s.event_area_id = a.event_area_id
         ) sc ON a.event_area_type = 'seated'
         WHERE a.event_id = $1
         ORDER BY a.event_area_id ASC`,
        [eventRow.event_id],
      );

      const areas: EventAreaSummary[] = areasRes.rows.map((row) => {
        const base: EventAreaSummary = {
          eventAreaId: Number(row.event_area_id),
          name: row.event_area_name,
          type: row.event_area_type,
          priceAmount: Number(row.event_area_price_amount),
          currency: row.event_area_currency,
        };

        if (row.event_area_type === 'seated') {
          base.seats = {
            total: Number(row.total_seats),
            available: Number(row.available_seats),
            held: Number(row.held_seats),
            sold: Number(row.sold_seats),
            blocked: Number(row.blocked_seats),
          };
        } else if (row.ticket_tier_id !== null && row.ticket_tier_capacity !== null) {
          const capacity = Number(row.ticket_tier_capacity);
          const held = Number(row.ticket_tier_held_qty ?? 0);
          const sold = Number(row.ticket_tier_sold_qty ?? 0);
          base.tier = {
            ticketTierId: Number(row.ticket_tier_id),
            capacity,
            remainingApprox: Math.max(0, capacity - held - sold),
          };
        }

        return base;
      });

      return {
        ...mapEventSummary(eventRow),
        areas,
      };
    });
  }

  async getSeatMap(
    eventPublicId: string,
    ctx: TicketboxRequestContext,
    reply?: FastifyReply,
  ): Promise<SeatMapSnapshot> {
    let redisAvailable = true;
    const latestKey = REDIS_KEYS.seatMapLatest(eventPublicId);

    // 1. Try Redis cache
    try {
      const client = await this.redisService.ensureConnected();
      const cached = await client.get(latestKey);
      if (cached) {
        const parsed = JSON.parse(cached) as SeatMapSnapshot;
        ctx.dataSource = 'cache';
        this.rememberStaleSnapshot(eventPublicId, parsed);
        return parsed;
      }
    } catch (error) {
      redisAvailable = false;
      this.metricsService.recordRedisFallback('ap', 'seat_map_cache_error');
      apiLogger.warn(
        {
          eventId: eventPublicId,
          err: error instanceof Error ? error.message : String(error),
        },
        'Redis cache read failed for seat map; rebuilding from DB',
      );
    }

    // 2. Single-flight rebuild lock when Redis is available
    let lockAcquired = false;
    const lockKey = REDIS_KEYS.seatMapRebuildLock(eventPublicId);
    if (redisAvailable) {
      try {
        const client = await this.redisService.ensureConnected();
        const lockRes = await client.set(lockKey, '1', 'PX', REBUILD_LOCK_TTL_MS, 'NX');
        lockAcquired = lockRes === 'OK';

        if (!lockAcquired) {
          await sleep(REBUILD_WAIT_MS);
          const retryCached = await client.get(latestKey);
          if (retryCached) {
            const parsed = JSON.parse(retryCached) as SeatMapSnapshot;
            ctx.dataSource = 'cache';
            this.rememberStaleSnapshot(eventPublicId, parsed);
            return parsed;
          }
        }
      } catch {
        redisAvailable = false;
      }
    }

    // 3. Query Replica (with lag circuit breaker) -> fallback Primary -> fallback stale-cache
    try {
      const snapshot = await this.executeApQuery(ctx, async (pool) =>
        this.loadSeatMapFromPool(pool, eventPublicId, redisAvailable),
      );

      this.rememberStaleSnapshot(eventPublicId, snapshot);

      if (redisAvailable) {
        await this.persistSeatMapToRedis(eventPublicId, snapshot, lockAcquired);
      }

      return snapshot;
    } catch (error) {
      if (error instanceof DomainError) {
        if (redisAvailable && lockAcquired) {
          await this.releaseRebuildLock(lockKey);
        }
        throw error;
      }

      const stale = await this.getStaleSnapshot(eventPublicId, redisAvailable);
      if (stale) {
        ctx.dataSource = 'stale-cache';
        reply?.header('Warning', '110 - "Response is Stale"');
        return stale;
      }

      throw new DomainError(
        ERROR_CODES.SERVICE_BUSY,
        'Không thể tải sơ đồ ghế lúc này, vui lòng thử lại sau',
        503,
        undefined,
        { 'Retry-After': '2' },
      );
    }
  }

  async invalidateSeatMapCache(eventPublicId: string): Promise<void> {
    this.staleSnapshots.delete(eventPublicId);
    try {
      const client = await this.redisService.ensureConnected();
      await client.incr(REDIS_KEYS.seatMapVersion(eventPublicId));
      await client.del(REDIS_KEYS.seatMapLatest(eventPublicId));
    } catch (error) {
      apiLogger.warn(
        {
          eventId: eventPublicId,
          err: error instanceof Error ? error.message : String(error),
        },
        'Failed to invalidate seat map cache in Redis',
      );
    }
  }

  private async executeApQuery<T>(
    ctx: TicketboxRequestContext,
    fn: (pool: CatalogQueryablePool) => Promise<T>,
  ): Promise<T> {
    let replicaPool: CatalogQueryablePool | undefined;
    let lagMs: number | null = null;

    try {
      replicaPool = this.db.getReplicaPool();
      lagMs = await this.db.getReplicaLagMs();
    } catch {
      lagMs = null;
    }

    if (lagMs !== null) {
      this.metricsService.setReplicaLagMs(lagMs);
    }

    if (replicaPool && lagMs !== null && lagMs <= this.maxReplicaLagMs) {
      ctx.dataSource = 'replica';
      ctx.replicaLagMs = lagMs;
      try {
        return await fn(replicaPool);
      } catch (error) {
        if (error instanceof DomainError) {
          throw error;
        }
        this.metricsService.recordRedisFallback('ap', 'replica_query_failed');
        apiLogger.warn(
          {
            err: error instanceof Error ? error.message : String(error),
          },
          'Replica query failed, falling back to Primary',
        );
      }
    } else {
      this.metricsService.recordRedisFallback('ap', 'replica_lag_or_unavailable');
      if (lagMs !== null) {
        ctx.replicaLagMs = lagMs;
      }
    }

    ctx.dataSource = 'primary';
    const primaryPool = this.db.getPrimaryPool();
    return fn(primaryPool);
  }

  private async loadSeatMapFromPool(
    pool: CatalogQueryablePool,
    eventPublicId: string,
    redisAvailable: boolean,
  ): Promise<SeatMapSnapshot> {
    const eventRes = await pool.query<EventLookupRow>(
      `SELECT event_id, event_public_id
       FROM event
       WHERE event_public_id = $1
       LIMIT 1`,
      [eventPublicId],
    );
    const eventRow = eventRes.rows[0];
    if (!eventRow) {
      throw new DomainError(ERROR_CODES.NOT_FOUND, 'Không tìm thấy sự kiện', 404);
    }

    const [areasRes, seatsRes] = await Promise.all([
      pool.query<SeatMapAreaRow>(
        `SELECT
           a.event_area_id,
           a.event_area_name,
           a.event_area_type,
           a.event_area_price_amount,
           a.event_area_currency,
           t.ticket_tier_id,
           t.ticket_tier_capacity,
           t.ticket_tier_held_qty,
           t.ticket_tier_sold_qty
         FROM event_area a
         LEFT JOIN ticket_tier t ON t.event_area_id = a.event_area_id
         WHERE a.event_id = $1
         ORDER BY a.event_area_id ASC`,
        [eventRow.event_id],
      ),
      pool.query<SeatMapSeatRow>(
        `SELECT
           s.event_seat_id,
           s.event_area_id,
           s.event_seat_row,
           s.event_seat_number,
           s.event_seat_status
         FROM event_seat s
         WHERE s.event_id = $1
         ORDER BY s.event_area_id ASC, s.event_seat_row ASC, s.event_seat_number ASC`,
        [eventRow.event_id],
      ),
    ]);

    const seatsByArea = new Map<string, SeatMapSeatItem[]>();
    for (const seat of seatsRes.rows) {
      let list = seatsByArea.get(seat.event_area_id);
      if (!list) {
        list = [];
        seatsByArea.set(seat.event_area_id, list);
      }
      list.push({
        eventSeatId: Number(seat.event_seat_id),
        row: seat.event_seat_row,
        seatNumber: seat.event_seat_number,
        status: seat.event_seat_status,
      });
    }

    const areas: SeatMapAreaItem[] = areasRes.rows.map((area) => {
      const item: SeatMapAreaItem = {
        eventAreaId: Number(area.event_area_id),
        name: area.event_area_name,
        type: area.event_area_type,
        priceAmount: Number(area.event_area_price_amount),
        currency: area.event_area_currency,
      };

      if (area.event_area_type === 'seated') {
        item.seats = seatsByArea.get(area.event_area_id) ?? [];
      } else if (area.ticket_tier_id !== null && area.ticket_tier_capacity !== null) {
        const capacity = Number(area.ticket_tier_capacity);
        const heldQty = Number(area.ticket_tier_held_qty ?? 0);
        const soldQty = Number(area.ticket_tier_sold_qty ?? 0);
        item.tier = {
          ticketTierId: Number(area.ticket_tier_id),
          capacity,
          heldQty,
          soldQty,
          remainingApprox: Math.max(0, capacity - heldQty - soldQty),
        };
      }

      return item;
    });

    let version = 1;
    if (redisAvailable) {
      try {
        const client = await this.redisService.ensureConnected();
        const rawVersion = await client.get(REDIS_KEYS.seatMapVersion(eventPublicId));
        if (rawVersion) {
          const parsedVersion = Number.parseInt(rawVersion, 10);
          if (Number.isFinite(parsedVersion) && parsedVersion > 0) {
            version = parsedVersion;
          }
        }
      } catch {
        // Ignore version lookup failure on Redis
      }
    }

    return {
      eventId: eventPublicId,
      version,
      generatedAt: new Date().toISOString(),
      areas,
    };
  }

  private rememberStaleSnapshot(eventPublicId: string, snapshot: SeatMapSnapshot): void {
    if (this.staleSnapshots.has(eventPublicId)) {
      this.staleSnapshots.delete(eventPublicId);
    } else if (this.staleSnapshots.size >= MAX_LOCAL_STALE_SNAPSHOTS) {
      const oldestKey = this.staleSnapshots.keys().next().value;
      if (oldestKey !== undefined) {
        this.staleSnapshots.delete(oldestKey);
      }
    }
    this.staleSnapshots.set(eventPublicId, snapshot);
  }

  private async getStaleSnapshot(
    eventPublicId: string,
    redisAvailable: boolean,
  ): Promise<SeatMapSnapshot | undefined> {
    const local = this.staleSnapshots.get(eventPublicId);
    if (local) {
      return local;
    }

    if (redisAvailable) {
      try {
        const client = await this.redisService.ensureConnected();
        const raw = await client.get(seatMapStaleKey(eventPublicId));
        if (raw) {
          return JSON.parse(raw) as SeatMapSnapshot;
        }
      } catch {
        // Ignore stale cache lookup failure
      }
    }

    return undefined;
  }

  private async persistSeatMapToRedis(
    eventPublicId: string,
    snapshot: SeatMapSnapshot,
    releaseLock: boolean,
  ): Promise<void> {
    try {
      const client = await this.redisService.ensureConnected();
      const serialized = JSON.stringify(snapshot);
      await client.set(
        REDIS_KEYS.seatMapLatest(eventPublicId),
        serialized,
        'EX',
        SEAT_MAP_CACHE_TTL_SECONDS,
      );
      await client.set(
        seatMapStaleKey(eventPublicId),
        serialized,
        'EX',
        SEAT_MAP_STALE_TTL_SECONDS,
      );
      if (releaseLock) {
        await client.del(REDIS_KEYS.seatMapRebuildLock(eventPublicId));
      }
    } catch {
      // Best-effort cache write; AP response still succeeds
    }
  }

  private async releaseRebuildLock(lockKey: string): Promise<void> {
    try {
      const client = await this.redisService.ensureConnected();
      await client.del(lockKey);
    } catch {
      // Lock expires via PX TTL
    }
  }
}
