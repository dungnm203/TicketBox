import type { FastifyReply } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import { MetricsController } from './metrics.controller.js';

describe('MetricsController (unit)', () => {
  it('sets Prometheus Content-Type header and returns registry metrics text', async () => {
    const metricsService = new MetricsService();
    metricsService.recordBookingAttempt('pessimistic_nowait', 'confirmed');

    const controller = new MetricsController(metricsService);
    const headerMock = vi.fn();
    const reply = { header: headerMock } as unknown as FastifyReply;

    const output = await controller.getMetrics(reply);

    expect(headerMock).toHaveBeenCalledWith('Content-Type', metricsService.contentType);
    expect(output).toContain('booking_attempts_total{strategy="pessimistic_nowait",outcome="confirmed"} 1');
  });
});
