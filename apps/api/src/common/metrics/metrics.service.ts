import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export type BookingOutcome = 'held' | 'conflict' | 'expired' | 'confirmed' | 'error';
export type RedisFallbackPath = 'cp' | 'ap';
export type RetrySqlState = '40P01' | '40001' | '55P03';
export type CommitStatusUnknownReason = 'sync_wait_canceled' | 'commit_timeout_or_disconnect';

@Injectable()
export class MetricsService {
  readonly registry: Registry;

  readonly httpRequestDurationSeconds: Histogram<'method' | 'route' | 'status_code' | 'instance'>;
  readonly bookingAttemptsTotal: Counter<'strategy' | 'outcome'>;
  readonly bookingOversellDetectedTotal: Counter;
  readonly dbTxDurationSeconds: Histogram<'operation' | 'sync_commit'>;
  readonly dbTxRetryTotal: Counter<'sqlstate'>;
  readonly dbCommitStatusUnknownTotal: Counter<'scope' | 'reason'>;
  readonly dbReplicaLagSeconds: Gauge;
  readonly redisFallbackTotal: Counter<'path' | 'reason'>;
  readonly holdExpiredReleasedTotal: Counter;
  readonly outboxEventsDispatchedTotal: Counter<'event_type'>;

  constructor() {
    this.registry = new Registry();
    collectDefaultMetrics({ register: this.registry, prefix: 'ticketbox_' });

    this.httpRequestDurationSeconds = new Histogram({
      name: 'http_request_duration_seconds',
      help: 'Duration of HTTP requests in seconds',
      labelNames: ['method', 'route', 'status_code', 'instance'] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [this.registry],
    });

    this.bookingAttemptsTotal = new Counter({
      name: 'booking_attempts_total',
      help: 'Total booking attempts partitioned by strategy and outcome',
      labelNames: ['strategy', 'outcome'] as const,
      registers: [this.registry],
    });

    this.bookingOversellDetectedTotal = new Counter({
      name: 'booking_oversell_detected_total',
      help: 'Total oversell invariant violations detected (must always be 0)',
      labelNames: [] as const,
      registers: [this.registry],
    });

    this.dbTxDurationSeconds = new Histogram({
      name: 'db_tx_duration_seconds',
      help: 'Duration of PostgreSQL transactions in seconds',
      labelNames: ['operation', 'sync_commit'] as const,
      buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [this.registry],
    });

    this.dbTxRetryTotal = new Counter({
      name: 'db_tx_retry_total',
      help: 'Total database transaction retries by SQLSTATE',
      labelNames: ['sqlstate'] as const,
      registers: [this.registry],
    });

    this.dbCommitStatusUnknownTotal = new Counter({
      name: 'db_commit_status_unknown_total',
      help: 'Total CP transactions ending with uncertain commit durability status',
      labelNames: ['scope', 'reason'] as const,
      registers: [this.registry],
    });

    this.dbReplicaLagSeconds = new Gauge({
      name: 'db_replica_lag_seconds',
      help: 'Observed PostgreSQL streaming replica replay lag in seconds',
      labelNames: [] as const,
      registers: [this.registry],
    });

    this.redisFallbackTotal = new Counter({
      name: 'redis_fallback_total',
      help: 'Total Redis fallback events by CP/AP path and reason',
      labelNames: ['path', 'reason'] as const,
      registers: [this.registry],
    });

    this.holdExpiredReleasedTotal = new Counter({
      name: 'hold_expired_released_total',
      help: 'Total expired holds released by background sweeper',
      labelNames: [] as const,
      registers: [this.registry],
    });

    this.outboxEventsDispatchedTotal = new Counter({
      name: 'outbox_events_dispatched_total',
      help: 'Total outbox events dispatched by event type',
      labelNames: ['event_type'] as const,
      registers: [this.registry],
    });
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }

  observeHttpRequest(
    method: string,
    route: string,
    statusCode: number | string,
    instance: string,
    durationSeconds: number,
  ): void {
    this.httpRequestDurationSeconds.observe(
      { method, route, status_code: String(statusCode), instance },
      durationSeconds,
    );
  }

  recordBookingAttempt(strategy: string, outcome: BookingOutcome): void {
    this.bookingAttemptsTotal.inc({ strategy, outcome });
  }

  recordRedisFallback(path: RedisFallbackPath, reason: string): void {
    this.redisFallbackTotal.inc({ path, reason });
  }

  setReplicaLagMs(lagMs: number): void {
    this.dbReplicaLagSeconds.set(lagMs / 1000);
  }

  recordTxRetry(sqlstate: RetrySqlState): void {
    this.dbTxRetryTotal.inc({ sqlstate });
  }

  recordCommitStatusUnknown(scope: string, reason: CommitStatusUnknownReason): void {
    this.dbCommitStatusUnknownTotal.inc({ scope, reason });
  }

  incOversellDetected(count = 1): void {
    this.bookingOversellDetectedTotal.inc(count);
  }
}
