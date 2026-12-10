import { z } from 'zod';
import { KeysetPaginationQuerySchema } from './booking.schemas.js';

export const PaymentProviderSchema = z.enum(['mock', 'vnpay', 'momo']);
export type PaymentProvider = z.infer<typeof PaymentProviderSchema>;

export const PaymentWebhookPayloadSchema = z.object({
  providerEventId: z.string().trim().min(1).max(128),
  providerRef: z.string().trim().min(1).max(128),
  status: z.enum(['succeeded', 'failed']),
  amount: z.number().int().nonnegative(),
  currency: z.string().trim().min(3).max(8).default('VND'),
  occurredAt: z.string().datetime().optional(),
});
export type PaymentWebhookPayload = z.infer<typeof PaymentWebhookPayloadSchema>;

export const MockPaymentCompleteSchema = z.object({
  status: z.enum(['succeeded', 'failed']).default('succeeded'),
  amount: z.number().int().nonnegative().optional(),
  currency: z.string().trim().min(3).max(8).optional(),
  providerEventId: z.string().trim().min(1).max(128).optional(),
});
export type MockPaymentCompleteInput = z.infer<typeof MockPaymentCompleteSchema>;

export const ListEventsQuerySchema = z.object({
  status: z.enum(['draft', 'on_sale', 'closed', 'cancelled']).optional(),
  cursor: KeysetPaginationQuerySchema.shape.cursor,
  limit: KeysetPaginationQuerySchema.shape.limit,
});
export type ListEventsQuery = z.infer<typeof ListEventsQuerySchema>;

export const CreateEventSchema = z.object({
  venueId: z.coerce.bigint().positive(),
  name: z.string().trim().min(1).max(200),
  startsAt: z.string().datetime(),
  saleStartsAt: z.string().datetime(),
  maxTicketsPerUser: z.number().int().min(1).max(50).default(4),
  holdTtlSeconds: z.number().int().min(30).max(3600).default(600),
  waitingRoomEnabled: z.boolean().default(false),
});
export type CreateEventInput = z.infer<typeof CreateEventSchema>;

export const SeatedAreaRowSchema = z.object({
  row: z.string().trim().min(1).max(16),
  seats: z.number().int().min(1).max(500),
});
export type SeatedAreaRow = z.infer<typeof SeatedAreaRowSchema>;

export const CreateEventAreaSchema = z.discriminatedUnion('type', [
  z.object({
    name: z.string().trim().min(1).max(120),
    type: z.literal('seated'),
    priceAmount: z.number().int().nonnegative(),
    currency: z.string().trim().min(3).max(8).default('VND'),
    rows: z.array(SeatedAreaRowSchema).min(1).max(100),
  }),
  z.object({
    name: z.string().trim().min(1).max(120),
    type: z.literal('standing'),
    priceAmount: z.number().int().nonnegative(),
    currency: z.string().trim().min(3).max(8).default('VND'),
    capacity: z.number().int().min(1).max(100000),
  }),
]);
export type CreateEventAreaInput = z.infer<typeof CreateEventAreaSchema>;

export const RefundOrderSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});
export type RefundOrderInput = z.infer<typeof RefundOrderSchema>;

export const TriggerReconciliationSchema = z.object({
  scope: z.enum(['redis_gate', 'payments']),
  eventId: z.string().uuid().optional(),
});
export type TriggerReconciliationInput = z.infer<typeof TriggerReconciliationSchema>;

export const ToxiproxyNameSchema = z.enum([
  'pg_primary',
  'pg_replica',
  'pg_replication',
  'redis',
]);
export type ToxiproxyName = z.infer<typeof ToxiproxyNameSchema>;

export const AddToxicSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  type: z.enum([
    'latency',
    'timeout',
    'bandwidth',
    'slow_close',
    'reset_peer',
    'slicer',
    'limit_data',
  ]),
  stream: z.enum(['downstream', 'upstream']).default('downstream'),
  toxicity: z.number().min(0).max(1).default(1),
  attributes: z
    .record(z.string(), z.union([z.number(), z.string(), z.boolean()]))
    .default({}),
});
export type AddToxicInput = z.infer<typeof AddToxicSchema>;
