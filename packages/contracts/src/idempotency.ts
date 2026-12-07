/**
 * Chuẩn hóa đệ quy JSON (sort key theo thứ tự từ điển, chuyển bigint -> string)
 * để tạo chuỗi xác định trước khi hash SHA-256 cho Idempotency-Key.
 */
export function canonicalizeValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const val = record[key];
      if (val !== undefined) {
        sorted[key] = canonicalizeValue(val);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalizePayload(payload: unknown): string {
  return JSON.stringify(canonicalizeValue(payload));
}

export interface RetryBackoffOptions {
  attempt: number; // 1-based attempt number
  baseDelayMs?: number;
  maxDelayMs?: number;
  randomFn?: () => number;
}

/**
 * Exponential backoff + full jitter cho retry SQLSTATE tạm thời (40P01, 40001).
 */
export function computeRetryDelayMs(options: RetryBackoffOptions): number {
  const baseDelayMs = options.baseDelayMs ?? 25;
  const maxDelayMs = options.maxDelayMs ?? 400;
  const randomFn = options.randomFn ?? Math.random;
  const attempt = Math.max(1, options.attempt);

  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(randomFn() * cap);
}
