import type { ErrorCode } from '@ticketbox/contracts';

export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  readonly headers?: Record<string, string>;

  constructor(
    code: ErrorCode,
    message: string,
    status: number,
    details?: Record<string, unknown>,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.headers = headers;
  }
}

export function getPgErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function getPgConstraintName(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'constraint' in error) {
    const constraint = (error as { constraint?: unknown }).constraint;
    return typeof constraint === 'string' ? constraint : undefined;
  }
  return undefined;
}

export function isRetryablePgError(error: unknown): boolean {
  const code = getPgErrorCode(error);
  return code === '40P01' || code === '40001';
}

export function isStatementTimeoutError(error: unknown): boolean {
  return getPgErrorCode(error) === '57014';
}

const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
]);

const PRIMARY_UNAVAILABLE_PATTERNS = [
  /timeout exceeded when trying to connect/i,
  /connection terminated/i,
  /cannot connect now/i,
  /database system is shutting down/i,
  /database system is starting up/i,
  /client has encountered a connection error/i,
];

export function isPrimaryUnavailableError(error: unknown): boolean {
  const code = getPgErrorCode(error);
  if (code) {
    if (code.startsWith('08') || code.startsWith('57P') || NETWORK_ERROR_CODES.has(code)) {
      return true;
    }
  }
  if (error instanceof Error) {
    return PRIMARY_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(error.message));
  }
  return false;
}
