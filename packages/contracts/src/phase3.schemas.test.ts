import { describe, expect, it } from 'vitest';
import {
  AddToxicSchema,
  CreateEventAreaSchema,
  CreateEventSchema,
  ListEventsQuerySchema,
  MockPaymentCompleteSchema,
  PUBSUB_CHANNELS,
  PaymentProviderSchema,
  PaymentWebhookPayloadSchema,
  QUEUE_NAMES,
  REDIS_KEYS,
  RefundOrderSchema,
  ToxiproxyNameSchema,
  TriggerReconciliationSchema,
  sanitizeBullMqJobId,
} from './index.js';

const VALID_EVENT_ID = '0193a100-1111-7000-8000-000000000001';

describe('phase3.schemas & queues-redis', () => {
  it('sanitizes BullMQ job IDs by replacing colons with underscores', () => {
    expect(sanitizeBullMqJobId('mock:evt:123:abc')).toBe('mock_evt_123_abc');
    expect(sanitizeBullMqJobId('outbox-42')).toBe('outbox-42');
  });

  it('builds deterministic Redis keys and Pub/Sub channel names', () => {
    expect(QUEUE_NAMES.PAYMENT_PROCESS).toBe('payment.process');
    expect(REDIS_KEYS.waitingRoomQueue(VALID_EVENT_ID)).toBe(`wr:${VALID_EVENT_ID}:queue`);
    expect(REDIS_KEYS.waitingRoomJti('jti-1')).toBe('wr:jti:jti-1');
    expect(REDIS_KEYS.tierGate(VALID_EVENT_ID, 7n)).toBe(`gate:${VALID_EVENT_ID}:tier:7`);
    expect(REDIS_KEYS.seatMapVersion(VALID_EVENT_ID)).toBe(`seatmap:${VALID_EVENT_ID}:version`);
    expect(REDIS_KEYS.seatMapLatest(VALID_EVENT_ID)).toBe(`seatmap:${VALID_EVENT_ID}:latest`);
    expect(REDIS_KEYS.seatMapRebuildLock(VALID_EVENT_ID)).toBe(
      `seatmap:${VALID_EVENT_ID}:rebuild-lock`,
    );
    expect(PUBSUB_CHANNELS.seatChanges(VALID_EVENT_ID)).toBe(`seat-changes:${VALID_EVENT_ID}`);
  });

  it('validates PaymentProviderSchema, PaymentWebhookPayloadSchema, and MockPaymentCompleteSchema', () => {
    expect(PaymentProviderSchema.parse('mock')).toBe('mock');
    expect(PaymentProviderSchema.safeParse('stripe').success).toBe(false);

    const webhook = PaymentWebhookPayloadSchema.parse({
      providerEventId: 'evt-1',
      providerRef: 'pay-ref-1',
      status: 'succeeded',
      amount: 500000,
    });
    expect(webhook.currency).toBe('VND');

    expect(
      PaymentWebhookPayloadSchema.safeParse({
        providerEventId: '',
        providerRef: 'ref',
        status: 'succeeded',
        amount: -1,
      }).success,
    ).toBe(false);

    const mockComplete = MockPaymentCompleteSchema.parse({});
    expect(mockComplete.status).toBe('succeeded');
  });

  it('validates ListEventsQuerySchema with keyset pagination', () => {
    expect(ListEventsQuerySchema.parse({})).toEqual({
      status: undefined,
      cursor: undefined,
      limit: 20,
    });
    expect(
      ListEventsQuerySchema.parse({ status: 'on_sale', cursor: '15', limit: '50' }),
    ).toEqual({
      status: 'on_sale',
      cursor: 15n,
      limit: 50,
    });
    expect(ListEventsQuerySchema.safeParse({ status: 'archived' }).success).toBe(false);
  });

  it('validates CreateEventSchema and CreateEventAreaSchema', () => {
    const event = CreateEventSchema.parse({
      venueId: '1',
      name: 'Ticketbox Live',
      startsAt: '2026-12-20T12:00:00Z',
      saleStartsAt: '2026-12-10T02:00:00Z',
    });
    expect(event.venueId).toBe(1n);
    expect(event.maxTicketsPerUser).toBe(4);
    expect(event.holdTtlSeconds).toBe(600);
    expect(event.waitingRoomEnabled).toBe(false);

    const seated = CreateEventAreaSchema.parse({
      name: 'VIP A',
      type: 'seated',
      priceAmount: 1500000,
      rows: [{ row: 'A', seats: 20 }],
    });
    expect(seated.type).toBe('seated');
    expect(seated.currency).toBe('VND');

    const standing = CreateEventAreaSchema.parse({
      name: 'GA Standing',
      type: 'standing',
      priceAmount: 500000,
      capacity: 1000,
    });
    expect(standing.type).toBe('standing');

    expect(
      CreateEventAreaSchema.safeParse({
        name: 'Bad Seated',
        type: 'seated',
        priceAmount: 100,
        rows: [],
      }).success,
    ).toBe(false);
  });

  it('validates RefundOrderSchema, TriggerReconciliationSchema, ToxiproxyNameSchema, and AddToxicSchema', () => {
    expect(RefundOrderSchema.parse({ reason: 'Customer requested' })).toEqual({
      reason: 'Customer requested',
    });
    expect(RefundOrderSchema.safeParse({ reason: 'no' }).success).toBe(false);

    expect(
      TriggerReconciliationSchema.parse({ scope: 'redis_gate', eventId: VALID_EVENT_ID }),
    ).toEqual({
      scope: 'redis_gate',
      eventId: VALID_EVENT_ID,
    });

    expect(ToxiproxyNameSchema.parse('pg_replication')).toBe('pg_replication');
    expect(ToxiproxyNameSchema.safeParse('unknown_proxy').success).toBe(false);

    expect(AddToxicSchema.parse({ type: 'latency', attributes: { latency: 2000 } })).toEqual({
      type: 'latency',
      stream: 'downstream',
      toxicity: 1,
      attributes: { latency: 2000 },
    });
  });
});
