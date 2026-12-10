import type { SeatChangeDeltaItem, TierChangeDeltaItem } from '@ticketbox/contracts';

export type EventStatus = 'draft' | 'on_sale' | 'closed' | 'cancelled';

export interface EventVenueSummary {
  venueId: number;
  name: string;
  address: string;
}

export interface EventSummaryItem {
  eventId: string;
  name: string;
  startsAt: string;
  saleStartsAt: string;
  status: EventStatus;
  maxTicketsPerUser: number;
  holdTtlSeconds: number;
  waitingRoomEnabled: boolean;
  venue: EventVenueSummary;
}

export interface EventListResponse {
  items: EventSummaryItem[];
  nextCursor: string | null;
}

export interface EventAreaSeatSummary {
  total: number;
  available: number;
  held: number;
  sold: number;
  blocked: number;
}

export interface EventAreaTierSummary {
  ticketTierId: number;
  capacity: number;
  remainingApprox: number;
}

export interface EventAreaSummary {
  eventAreaId: number;
  name: string;
  type: 'seated' | 'standing';
  priceAmount: number;
  currency: string;
  seats?: EventAreaSeatSummary;
  tier?: EventAreaTierSummary;
}

export interface EventDetailResponse extends EventSummaryItem {
  areas: EventAreaSummary[];
}

export interface SeatMapSeatItem {
  eventSeatId: number;
  row: string;
  seatNumber: number;
  status: 'available' | 'held' | 'sold' | 'blocked';
}

export interface SeatMapTierItem {
  ticketTierId: number;
  capacity: number;
  heldQty: number;
  soldQty: number;
  remainingApprox: number;
}

export interface SeatMapAreaItem {
  eventAreaId: number;
  name: string;
  type: 'seated' | 'standing';
  priceAmount: number;
  currency: string;
  seats?: SeatMapSeatItem[];
  tier?: SeatMapTierItem;
}

export interface SeatMapSnapshot {
  eventId: string;
  version: number;
  generatedAt: string;
  areas: SeatMapAreaItem[];
}

export interface SeatMapStreamDeltaPayload {
  version: number;
  eventId: string;
  orderId?: string;
  changes: SeatChangeDeltaItem[] | TierChangeDeltaItem[];
}
