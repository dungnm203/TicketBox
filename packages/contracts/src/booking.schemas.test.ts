import { describe, expect, it } from 'vitest';
import {
  CreateOrderSchema,
  IdempotencyKeySchema,
  KeysetPaginationQuerySchema,
  LOCK_STRATEGIES,
  LockStrategySchema,
  UuidParamSchema,
} from './index.js';

const VALID_EVENT_ID = '0193a100-1111-7000-8000-000000000001';

describe('booking.schemas', () => {
  describe('CreateOrderSchema', () => {
    it('accepts seated + standing order and coerces seat/tier IDs to bigint', () => {
      const parsed = CreateOrderSchema.parse({
        eventId: VALID_EVENT_ID,
        seats: [1012, '1013'],
        tiers: [{ ticketTierId: '3', quantity: 2 }],
      });

      expect(parsed.eventId).toBe(VALID_EVENT_ID);
      expect(parsed.seats).toEqual([1012n, 1013n]);
      expect(parsed.tiers).toEqual([{ ticketTierId: 3n, quantity: 2 }]);
    });

    it('accepts seats-only or tiers-only requests', () => {
      expect(CreateOrderSchema.safeParse({ eventId: VALID_EVENT_ID, seats: [1] }).success).toBe(
        true,
      );
      expect(
        CreateOrderSchema.safeParse({
          eventId: VALID_EVENT_ID,
          tiers: [{ ticketTierId: 1, quantity: 1 }],
        }).success,
      ).toBe(true);
    });

    it('rejects empty seats and empty tiers', () => {
      const result = CreateOrderSchema.safeParse({
        eventId: VALID_EVENT_ID,
        seats: [],
        tiers: [],
      });
      expect(result.success).toBe(false);
    });

    it('rejects duplicate seat IDs', () => {
      const result = CreateOrderSchema.safeParse({
        eventId: VALID_EVENT_ID,
        seats: [1012, 1012],
      });
      expect(result.success).toBe(false);
    });

    it('rejects more than 10 seats in a single order', () => {
      const result = CreateOrderSchema.safeParse({
        eventId: VALID_EVENT_ID,
        seats: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      });
      expect(result.success).toBe(false);
    });

    it('rejects invalid eventId UUID and non-positive quantities', () => {
      expect(
        CreateOrderSchema.safeParse({ eventId: 'not-a-uuid', seats: [1] }).success,
      ).toBe(false);
      expect(
        CreateOrderSchema.safeParse({
          eventId: VALID_EVENT_ID,
          tiers: [{ ticketTierId: 1, quantity: 0 }],
        }).success,
      ).toBe(false);
      expect(
        CreateOrderSchema.safeParse({
          eventId: VALID_EVENT_ID,
          tiers: [{ ticketTierId: 1, quantity: 11 }],
        }).success,
      ).toBe(false);
    });
  });

  describe('IdempotencyKeySchema', () => {
    it('accepts valid keys and trims whitespace', () => {
      expect(IdempotencyKeySchema.parse('  idem-key-12345678  ')).toBe('idem-key-12345678');
    });

    it('rejects too short or too long keys', () => {
      expect(IdempotencyKeySchema.safeParse('short').success).toBe(false);
      expect(IdempotencyKeySchema.safeParse('x'.repeat(129)).success).toBe(false);
    });
  });

  describe('LockStrategySchema', () => {
    it('accepts all 5 supported strategies and rejects unknown values', () => {
      for (const strategy of LOCK_STRATEGIES) {
        expect(LockStrategySchema.parse(strategy)).toBe(strategy);
      }
      expect(LockStrategySchema.safeParse('in_memory_mutex').success).toBe(false);
    });
  });

  describe('UuidParamSchema & KeysetPaginationQuerySchema', () => {
    it('validates UUID route parameters', () => {
      expect(UuidParamSchema.parse(VALID_EVENT_ID)).toBe(VALID_EVENT_ID);
      expect(UuidParamSchema.safeParse('not-a-uuid').success).toBe(false);
    });

    it('parses keyset pagination query with empty cursor and defaults', () => {
      expect(KeysetPaginationQuerySchema.parse({})).toEqual({
        cursor: undefined,
        limit: 20,
      });
      expect(KeysetPaginationQuerySchema.parse({ cursor: '', limit: '10' })).toEqual({
        cursor: undefined,
        limit: 10,
      });
      expect(KeysetPaginationQuerySchema.parse({ cursor: '42', limit: '50' })).toEqual({
        cursor: 42n,
        limit: 50,
      });
      expect(KeysetPaginationQuerySchema.safeParse({ cursor: '0' }).success).toBe(false);
      expect(KeysetPaginationQuerySchema.safeParse({ cursor: 'abc' }).success).toBe(false);
      expect(KeysetPaginationQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
    });
  });
});
