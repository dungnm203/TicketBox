import type { PipeTransform } from '@nestjs/common';
import { ERROR_CODES, type ErrorCode, type ZodType } from '@ticketbox/contracts';
import { DomainError } from '../errors/domain.error.js';

export class ZodPipe<TOutput> implements PipeTransform<unknown, TOutput> {
  constructor(
    private readonly schema: ZodType<TOutput>,
    private readonly errorCode: ErrorCode = ERROR_CODES.VALIDATION_ERROR,
  ) {}

  transform(value: unknown): TOutput {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      }));
      const firstMessage = issues[0]?.message ?? 'Dữ liệu đầu vào không hợp lệ';
      throw new DomainError(this.errorCode, firstMessage, 400, { issues });
    }
    return parsed.data;
  }
}
