import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  QUEUE_NAMES,
  sanitizeBullMqJobId,
  type PaymentProcessJobPayload,
  type ReconciliationJobPayload,
} from '@ticketbox/contracts';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { apiLogger } from '../context/logger.js';
import { RedisService } from '../redis/redis.service.js';

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly bullMqConnection: Redis;
  private connectPromise: Promise<void> | undefined;
  private paymentQueue: Queue<PaymentProcessJobPayload> | undefined;
  private reconciliationQueue: Queue<ReconciliationJobPayload> | undefined;

  constructor(@Inject(RedisService) private readonly redisService: RedisService) {
    this.bullMqConnection = new Redis(this.redisService.getRedisUrl(), {
      lazyConnect: true,
      connectTimeout: parsePositiveInt(process.env.REDIS_CONNECT_TIMEOUT_MS, 500),
      maxRetriesPerRequest: null,
      enableOfflineQueue: true,
      enableReadyCheck: false,
      retryStrategy: (times: number) => Math.min(times * 100, 1000),
    });

    this.bullMqConnection.on('error', (error: Error) => {
      apiLogger.warn({ err: error.message }, 'BullMQ Redis connection error');
    });
  }

  async enqueuePaymentProcess(payload: PaymentProcessJobPayload): Promise<string> {
    const timeoutMs = parsePositiveInt(process.env.REDIS_COMMAND_TIMEOUT_MS, 500);
    const jobId = sanitizeBullMqJobId(`${payload.provider}-${payload.providerEventId}`);

    await withTimeout(this.ensureConnected(), timeoutMs, 'BullMQ Redis connect');
    const queue = this.getPaymentQueue();
    const job = await withTimeout(
      queue.add(QUEUE_NAMES.PAYMENT_PROCESS, payload, {
        jobId,
        attempts: 5,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      }),
      timeoutMs,
      'enqueuePaymentProcess',
    );

    return job.id ?? jobId;
  }

  async enqueueReconciliation(payload: ReconciliationJobPayload): Promise<string> {
    const timeoutMs = parsePositiveInt(process.env.REDIS_COMMAND_TIMEOUT_MS, 500);
    const jobId = sanitizeBullMqJobId(
      `recon-${payload.scope}-${payload.eventId ?? 'all'}-${payload.requestId}`,
    );

    await withTimeout(this.ensureConnected(), timeoutMs, 'BullMQ Redis connect');
    const queue = this.getReconciliationQueue();
    const job = await withTimeout(
      queue.add(QUEUE_NAMES.RECONCILIATION, payload, {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      }),
      timeoutMs,
      'enqueueReconciliation',
    );

    return job.id ?? jobId;
  }

  async onModuleDestroy(): Promise<void> {
    const queues: Array<Queue<PaymentProcessJobPayload> | Queue<ReconciliationJobPayload>> = [];
    if (this.paymentQueue) {
      queues.push(this.paymentQueue);
    }
    if (this.reconciliationQueue) {
      queues.push(this.reconciliationQueue);
    }

    await Promise.all(queues.map((queue) => queue.close().catch(() => undefined)));

    if (this.bullMqConnection.status === 'wait' || this.bullMqConnection.status === 'end') {
      this.bullMqConnection.disconnect(false);
      return;
    }

    try {
      await this.bullMqConnection.quit();
    } catch {
      this.bullMqConnection.disconnect(false);
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }

    if (this.bullMqConnection.status === 'wait') {
      this.connectPromise = (async () => {
        try {
          await this.bullMqConnection.connect();
        } finally {
          this.connectPromise = undefined;
        }
      })();
      await this.connectPromise;
    }
  }

  private getPaymentQueue(): Queue<PaymentProcessJobPayload> {
    if (!this.paymentQueue) {
      this.paymentQueue = new Queue<PaymentProcessJobPayload>(QUEUE_NAMES.PAYMENT_PROCESS, {
        connection: this.bullMqConnection,
      });
      this.paymentQueue.on('error', (error: Error) => {
        apiLogger.warn({ err: error.message }, 'Payment queue error');
      });
    }
    return this.paymentQueue;
  }

  private getReconciliationQueue(): Queue<ReconciliationJobPayload> {
    if (!this.reconciliationQueue) {
      this.reconciliationQueue = new Queue<ReconciliationJobPayload>(QUEUE_NAMES.RECONCILIATION, {
        connection: this.bullMqConnection,
      });
      this.reconciliationQueue.on('error', (error: Error) => {
        apiLogger.warn({ err: error.message }, 'Reconciliation queue error');
      });
    }
    return this.reconciliationQueue;
  }
}
