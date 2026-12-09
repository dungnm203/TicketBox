export interface ReservedSeat {
  eventSeatId: bigint;
  eventAreaId: bigint;
  areaName: string;
  row: string;
  seatNumber: number;
  priceAmount: bigint;
  currency: string;
}

export interface TierRequestItem {
  ticketTierId: bigint;
  quantity: number;
}

export interface ReservedTier {
  ticketTierId: bigint;
  areaName: string;
  quantity: number;
  unitPriceAmount: bigint;
  currency: string;
}

export interface ReleasedTierSummary {
  ticketTierId: bigint;
  quantity: number;
}

export interface ReleasedInventorySummary {
  releasedSeatIds: bigint[];
  releasedTiers: ReleasedTierSummary[];
}

export interface ConcurrencyRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
}
