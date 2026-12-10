import { createHmac, timingSafeEqual } from 'node:crypto';
import { ERROR_CODES } from '@ticketbox/contracts';
import { DomainError } from '../../../common/errors/domain.error.js';

const DEFAULT_DEV_WEBHOOK_SECRET = 'change-me-webhook-hmac-secret';
const HEX_64_PATTERN = /^[0-9a-fA-F]{64}$/;

export function resolveWebhookSecret(secretOverride?: string): string {
  if (secretOverride !== undefined) {
    const trimmed = secretOverride.trim();
    if (!trimmed) {
      throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Thiếu cấu hình WEBHOOK_SECRET', 401);
    }
    return trimmed;
  }

  const fromEnv = process.env.WEBHOOK_SECRET?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Thiếu cấu hình WEBHOOK_SECRET', 401);
  }

  return DEFAULT_DEV_WEBHOOK_SECRET;
}

export function signWebhookPayload(rawBody: Buffer | string, secret?: string): string {
  const resolvedSecret = resolveWebhookSecret(secret);
  return createHmac('sha256', resolvedSecret).update(rawBody).digest('hex');
}

export function verifyWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret?: string,
): boolean {
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return false;
  }

  const trimmed = signatureHeader.trim();
  const normalizedHex = trimmed.replace(/^sha256=/i, '');
  if (!HEX_64_PATTERN.test(normalizedHex)) {
    return false;
  }

  let expectedHex: string;
  try {
    expectedHex = signWebhookPayload(rawBody, secret);
  } catch {
    return false;
  }

  const actualBuffer = Buffer.from(normalizedHex, 'hex');
  const expectedBuffer = Buffer.from(expectedHex, 'hex');
  if (actualBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return timingSafeEqual(actualBuffer, expectedBuffer);
}
