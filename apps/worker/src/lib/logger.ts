import pino from 'pino';

export const WORKER_INSTANCE_ID = process.env.WORKER_INSTANCE_ID ?? 'worker-1';

export const workerLogger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: {
    service: 'ticketbox-worker',
    instanceId: WORKER_INSTANCE_ID,
  },
  redact: {
    paths: [
      'authorization',
      'cookie',
      'x-api-key',
      'x-webhook-secret',
      '*.authorization',
      '*.cookie',
      '*.token',
      '*.secret',
    ],
    censor: '[REDACTED]',
  },
  enabled: process.env.VITEST !== 'true',
});

export type WorkerLogger = typeof workerLogger;
