import { describe, expect, it } from 'vitest';
import {
  canTransitionHold,
  canTransitionOrder,
  canTransitionSeat,
  sortLockIdsAscending,
} from './state-machines.js';

describe('state-machines', () => {
  it('enforces valid booking_order transitions', () => {
    expect(canTransitionOrder('pending', 'payment_pending')).toBe(true);
    expect(canTransitionOrder('payment_pending', 'confirmed')).toBe(true);
    expect(canTransitionOrder('payment_pending', 'payment_received_seat_lost')).toBe(true);
    expect(canTransitionOrder('expired', 'confirmed')).toBe(false);
    expect(canTransitionOrder('cancelled', 'payment_pending')).toBe(false);
  });

  it('enforces valid event_seat and seat_hold transitions', () => {
    expect(canTransitionSeat('available', 'held')).toBe(true);
    expect(canTransitionSeat('available', 'sold')).toBe(false);
    expect(canTransitionHold('active', 'payment_pending')).toBe(true);
    expect(canTransitionHold('expired', 'confirmed')).toBe(false);
  });

  it('sorts and deduplicates lock IDs in strictly ascending order', () => {
    expect(sortLockIdsAscending([105n, 12n, 42n, 12n, 1n])).toEqual([1n, 12n, 42n, 105n]);
  });
});
