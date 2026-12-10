import { describe, expect, it } from 'vitest';
import { MetricsService } from './metrics.service.js';

describe('MetricsService', () => {
  it('registers all 10 required Prometheus metrics with expected names and labels', async () => {
    const metrics = new MetricsService();

    metrics.observeHttpRequest('POST', '/api/v1/orders', 201, 'api-1', 0.042);
    metrics.recordBookingAttempt('pessimistic_nowait', 'held');
    metrics.incOversellDetected(0);
    metrics.dbTxDurationSeconds.observe({ operation: 'hold', sync_commit: 'on' }, 0.015);
    metrics.recordTxRetry('40P01');
    metrics.recordCommitStatusUnknown('checkout', 'sync_wait_canceled');
    metrics.setReplicaLagMs(250);
    metrics.recordRedisFallback('cp', 'redis_unavailable');
    metrics.holdExpiredReleasedTotal.inc(2);
    metrics.outboxEventsDispatchedTotal.inc({ event_type: 'order.confirmed' }, 1);

    expect(metrics.contentType).toContain('text/plain');
    const text = await metrics.getMetricsText();

    const expectedNames = [
      'http_request_duration_seconds',
      'booking_attempts_total',
      'booking_oversell_detected_total',
      'db_tx_duration_seconds',
      'db_tx_retry_total',
      'db_commit_status_unknown_total',
      'db_replica_lag_seconds',
      'redis_fallback_total',
      'hold_expired_released_total',
      'outbox_events_dispatched_total',
    ];

    for (const name of expectedNames) {
      expect(text).toContain(name);
    }

    expect(text).toContain('db_replica_lag_seconds 0.25');
    expect(text).toContain('booking_attempts_total{strategy="pessimistic_nowait",outcome="held"} 1');
    expect(text).toContain('db_tx_retry_total{sqlstate="40P01"} 1');
    expect(text).toContain('redis_fallback_total{path="cp",reason="redis_unavailable"} 1');
    expect(text).toContain('outbox_events_dispatched_total{event_type="order.confirmed"} 1');
  });
});
