import pino, { type Logger } from 'pino';

export function createApiLogger(): Logger {
  const isTest = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  const level = process.env.LOG_LEVEL ?? (isTest ? 'silent' : 'info');

  return pino({
    level: isTest && !process.env.LOG_LEVEL ? 'silent' : level,
    base: {
      service: 'ticketbox-api',
      instanceId: process.env.API_INSTANCE_ID ?? 'api-1',
    },
    redact: {
      paths: [
        'authorization',
        'cookie',
        'x-api-key',
        'x-webhook-secret',
        'headers.authorization',
        'headers.cookie',
        'headers["x-api-key"]',
        'headers["x-webhook-secret"]',
      ],
      censor: '[REDACTED]',
    },
  });
}

export const apiLogger = createApiLogger();
