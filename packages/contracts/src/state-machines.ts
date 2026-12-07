export type BookingOrderStatus =
  | 'pending'
  | 'payment_pending'
  | 'confirmed'
  | 'expired'
  | 'cancelled'
  | 'payment_received_seat_lost'
  | 'refunded';

export type EventSeatStatus = 'available' | 'held' | 'sold' | 'blocked';

export type SeatHoldStatus = 'active' | 'payment_pending' | 'confirmed' | 'released' | 'expired';

const ORDER_TRANSITIONS: Readonly<Record<BookingOrderStatus, readonly BookingOrderStatus[]>> = {
  pending: ['payment_pending', 'expired', 'cancelled'],
  payment_pending: ['confirmed', 'pending', 'expired', 'cancelled', 'payment_received_seat_lost'],
  confirmed: ['refunded'],
  payment_received_seat_lost: ['refunded'],
  expired: [],
  cancelled: [],
  refunded: [],
};

const SEAT_TRANSITIONS: Readonly<Record<EventSeatStatus, readonly EventSeatStatus[]>> = {
  available: ['held', 'blocked'],
  held: ['sold', 'available'],
  sold: ['available'],
  blocked: ['available'],
};

const HOLD_TRANSITIONS: Readonly<Record<SeatHoldStatus, readonly SeatHoldStatus[]>> = {
  active: ['payment_pending', 'confirmed', 'released', 'expired'],
  payment_pending: ['active', 'confirmed', 'released', 'expired'],
  confirmed: ['released'],
  released: [],
  expired: [],
};

export function canTransitionOrder(from: BookingOrderStatus, to: BookingOrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

export function canTransitionSeat(from: EventSeatStatus, to: EventSeatStatus): boolean {
  return SEAT_TRANSITIONS[from].includes(to);
}

export function canTransitionHold(from: SeatHoldStatus, to: SeatHoldStatus): boolean {
  return HOLD_TRANSITIONS[from].includes(to);
}

/**
 * Canonical lock ordering: sắp xếp ID tăng dần và loại trùng trước khi FOR UPDATE
 * để tránh deadlock vòng tròn ([A, B] vs [B, A]).
 */
export function sortLockIdsAscending(ids: readonly bigint[]): bigint[] {
  return Array.from(new Set(ids)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
