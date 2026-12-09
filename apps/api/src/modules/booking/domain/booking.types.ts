import type { BookingOrderStatus } from '@ticketbox/contracts';

export interface SeatOrderItem {
  type: 'seat';
  eventSeatId: number;
  label: string;
  priceAmount: number;
}

export interface TierOrderItem {
  type: 'tier';
  ticketTierId: number;
  quantity: number;
  unitPriceAmount: number;
}

export type OrderItem = SeatOrderItem | TierOrderItem;

export interface CreateOrderResponse {
  orderId: string;
  status: BookingOrderStatus;
  expiresAt: string;
  totalAmount: number;
  currency: string;
  items: OrderItem[];
}

export interface OrderDetailResponse {
  orderId: string;
  eventId: string;
  status: BookingOrderStatus;
  totalAmount: number;
  currency: string;
  expiresAt: string;
  paymentDeadlineAt: string | null;
  createdAt: string;
  items: OrderItem[];
}

export interface OrderSummaryItem {
  orderId: string;
  eventId: string;
  status: BookingOrderStatus;
  totalAmount: number;
  currency: string;
  expiresAt: string;
  paymentDeadlineAt: string | null;
  createdAt: string;
}

export interface CheckoutOrderResponse {
  orderId: string;
  status: 'payment_pending';
  paymentId: number;
  paymentUrl: string;
  paymentDeadlineAt: string;
}

export interface CancelOrderResponse {
  orderId: string;
  status: 'cancelled';
}

export interface MyTicketItem {
  ticketId: number;
  ticketCode: string;
  orderId: string;
  eventId: string;
  status: string;
  issuedAt: string;
  seat: {
    eventSeatId: number;
    label: string;
  } | null;
  tier: {
    ticketTierId: number;
    areaName: string;
  } | null;
}

export interface PaginatedResponse<T> {
  items: T[];
  nextCursor: string | null;
}
