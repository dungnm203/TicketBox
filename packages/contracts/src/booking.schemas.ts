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
