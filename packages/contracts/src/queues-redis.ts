export const QUEUE_NAMES = {
  PAYMENT_PROCESS: 'payment.process',
  TICKET_ISSUE: 'ticket.issue',
  REFUND_PROCESS: 'refund.process',
  RECONCILIATION: 'reconciliation',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export interface PaymentProcessJobPayload {
  webhookEventId: string; // BIGINT serialized as string
  provider: 'mock' | 'vnpay' | 'momo';
  providerEventId: string;
}

export interface TicketIssueJobPayload {
  outboxEventId: string; // BIGINT serialized as string
  orderId: string; // booking_order_public_id UUID
  bookingOrderId: string; // BIGINT serialized as string
  eventId: string; // event_public_id UUID
  userId: string; // BIGINT serialized as string
}

export interface RefundProcessJobPayload {
  outboxEventId: string;
  orderId: string;
  bookingOrderId: string;
  paymentId?: string;
  providerRef?: string;
  amount: number;
  currency: string;
  reason: string;
}

export interface ReconciliationJobPayload {
  scope: 'redis_gate' | 'payments';
  eventId?: string;
  requestedBy: string;
  requestId: string;
}

export const REDIS_KEYS = {
  waitingRoomQueue: (eventId: string) => `wr:${eventId}:queue`,
  waitingRoomJti: (jti: string) => `wr:jti:${jti}`,
  tierGate: (eventId: string, tierId: string | number | bigint) =>
    `gate:${eventId}:tier:${String(tierId)}`,
  seatMapVersion: (eventId: string) => `seatmap:${eventId}:version`,
  seatMapLatest: (eventId: string) => `seatmap:${eventId}:latest`,
  seatMapRebuildLock: (eventId: string) => `seatmap:${eventId}:rebuild-lock`,
} as const;

export const PUBSUB_CHANNELS = {
  seatChanges: (eventId: string) => `seat-changes:${eventId}`,
} as const;

export interface SeatChangeDeltaItem {
  eventSeatId: number;
  status: 'available' | 'held' | 'sold' | 'blocked';
}

export interface TierChangeDeltaItem {
  ticketTierId: number;
  heldDelta?: number;
  soldDelta?: number;
  remainingApprox?: number;
}

export interface SeatMapPubSubMessage {
  event: 'seat.changed' | 'tier.changed';
  version: number;
  data: {
    version: number;
    eventId: string;
    orderId?: string;
    changes: SeatChangeDeltaItem[] | TierChangeDeltaItem[];
  };
}

/**
 * BullMQ v5 forbids `:` in custom job IDs (`Custom Id cannot contain ':'`).
 */
export function sanitizeBullMqJobId(raw: string): string {
  return raw.replace(/:/g, '_');
}
