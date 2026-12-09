import { z } from 'zod';

export const IdempotencyKeySchema = z
  .string()
  .trim()
  .min(8, 'Idempotency-Key phải có ít nhất 8 ký tự')
  .max(128, 'Idempotency-Key tối đa 128 ký tự');

export const CreateOrderItemTierSchema = z.object({
  ticketTierId: z.coerce.bigint().positive(),
  quantity: z.number().int().min(1).max(10),
});

export const CreateOrderSchema = z
  .object({
    eventId: z.string().uuid(),
    seats: z
      .array(z.coerce.bigint().positive())
      .max(10)
      .refine((arr) => new Set(arr).size === arr.length, 'Danh sách ghế không được trùng lặp')
      .default([]),
    tiers: z.array(CreateOrderItemTierSchema).max(10).default([]),
  })
  .refine((data) => data.seats.length > 0 || data.tiers.length > 0, {
    message: 'Phải chọn ít nhất 1 ghế hoặc 1 vé khu đứng',
  });

export type CreateOrderInput = z.infer<typeof CreateOrderSchema>;

export const UuidParamSchema = z.string().uuid('Mã định danh phải là UUID hợp lệ');

export const KeysetPaginationQuerySchema = z.object({
  cursor: z
    .union([z.string(), z.number().int().positive(), z.bigint().positive()])
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) return undefined;
      if (typeof val === 'string' && val.trim() === '') return undefined;
      try {
        const normalized = typeof val === 'string' ? val.trim() : val;
        const parsed = typeof normalized === 'bigint' ? normalized : BigInt(normalized);
        if (parsed <= 0n) {
          ctx.addIssue({ code: 'custom', message: 'cursor phải lớn hơn 0' });
          return z.NEVER;
        }
        return parsed;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'cursor phải là số nguyên dương' });
        return z.NEVER;
      }
    }),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type KeysetPaginationQuery = z.infer<typeof KeysetPaginationQuerySchema>;
