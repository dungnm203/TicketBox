import { randomUUID } from 'node:crypto';
import {
  QUEUE_NAMES,
  type PaymentProcessJobPayload,
  type ReconciliationJobPayload,
  type RefundProcessJobPayload,
  type TicketIssueJobPayload,
} from '@ticketbox/contracts';
import { disconnectDatabase } from '@ticketbox/database';
import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { runHoldSweeperOnce } from './jobs/hold-sweeper.js';
import { runOutboxRelayOnce } from './jobs/outbox-relay.js';
import { processPaymentWebhookJob } from './jobs/payment-processor.js';
import { runReconciliationJob } from './jobs/reconciliation.js';
import { processRefundJob } from './jobs/refund-processor.js';
import { processTicketIssueJob } from './jobs/ticket-issuer.js';
import { WORKER_INSTANCE_ID, workerLogger } from './lib/logger.js';
import { createBullMqConnection, createWorkerRedisClient } from './lib/redis.js';

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const holdSweeperIntervalMs = parsePositiveInt(process.env.HOLD_SWEEPER_INTERVAL_MS, 2000);
const outboxRelayIntervalMs = parsePositiveInt(process.env.OUTBOX_RELAY_INTERVAL_MS, 500);
const reconciliationIntervalMs = parsePositiveInt(process.env.RECONCILIATION_INTERVAL_MS, 60_000);
const workerConcurrency = parsePositiveInt(process.env.WORKER_CONCURRENCY, 10);

async function closeRedisSafely(client: Redis): Promise<void> {
  if (client.status === 'wait' || client.status === 'end') {
    client.disconnect();
    return;
  }
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}

async function bootstrap(): Promise<void> {
  const redisClient = createWorkerRedisClient();
  const queueConn = createBullMqConnection();
  const workerConnections: Redis[] = [
    createBullMqConnection(),
    createBullMqConnection(),
    createBullMqConnection(),
    createBullMqConnection(),
  ];

  const ticketQueue = new Queue<TicketIssueJobPayload>(QUEUE_NAMES.TICKET_ISSUE, {
    connection: queueConn,
  });
  const refundQueue = new Queue<RefundProcessJobPayload>(QUEUE_NAMES.REFUND_PROCESS, {
    connection: queueConn,
  });
  const paymentQueue = new Queue<PaymentProcessJobPayload>(QUEUE_NAMES.PAYMENT_PROCESS, {
    connection: queueConn,
  });

  const paymentWorker = new Worker<PaymentProcessJobPayload>(
    QUEUE_NAMES.PAYMENT_PROCESS,
    async (job: Job<PaymentProcessJobPayload>) => processPaymentWebhookJob(job.data),
    {
      connection: workerConnections[0]!,
      concurrency: workerConcurrency,
    },
  );

  const ticketWorker = new Worker<TicketIssueJobPayload>(
    QUEUE_NAMES.TICKET_ISSUE,
    async (job: Job<TicketIssueJobPayload>) => processTicketIssueJob(job.data),
    {
      connection: workerConnections[1]!,
      concurrency: workerConcurrency,
    },
  );

  const refundWorker = new Worker<RefundProcessJobPayload>(
    QUEUE_NAMES.REFUND_PROCESS,
    async (job: Job<RefundProcessJobPayload>) => processRefundJob(job.data),
    {
      connection: workerConnections[2]!,
      concurrency: workerConcurrency,
    },
  );

  const reconciliationWorker = new Worker<ReconciliationJobPayload>(
    QUEUE_NAMES.RECONCILIATION,
    async (job: Job<ReconciliationJobPayload>) =>
      runReconciliationJob(job.data, {
        redis: redisClient,
        paymentQueue,
      }),
    {
      connection: workerConnections[3]!,
      concurrency: 2,
    },
  );

  const workers = [paymentWorker, ticketWorker, refundWorker, reconciliationWorker];
  for (const worker of workers) {
    worker.on('failed', (job, err) => {
      workerLogger.error(
        {
          queue: worker.name,
          jobId: job?.id,
          attemptsMade: job?.attemptsMade,
          err: err.message,
        },
        'BullMQ job failed',
      );
    });
    worker.on('error', (err) => {
      workerLogger.error({ queue: worker.name, err: err.message }, 'BullMQ worker error');
    });
  }

  let shuttingDown = false;
  let sweeperRunning = false;
  let relayRunning = false;
  let reconcileRunning = false;
  let sweeperPromise: Promise<void> | undefined;
  let relayPromise: Promise<void> | undefined;
  let reconcilePromise: Promise<void> | undefined;

  const sweeperTimer = setInterval(() => {
    if (shuttingDown || sweeperRunning) return;
    sweeperRunning = true;
    sweeperPromise = runHoldSweeperOnce()
      .then(() => undefined)
      .catch((err: unknown) => {
        workerLogger.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Hold sweeper tick failed',
        );
      })
      .finally(() => {
        sweeperRunning = false;
        sweeperPromise = undefined;
      });
  }, holdSweeperIntervalMs);

  const relayTimer = setInterval(() => {
    if (shuttingDown || relayRunning) return;
    relayRunning = true;
    relayPromise = runOutboxRelayOnce({
      redis: redisClient,
      ticketQueue,
      refundQueue,
    })
      .then(() => undefined)
      .catch((err: unknown) => {
        workerLogger.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Outbox relay tick failed',
        );
      })
      .finally(() => {
        relayRunning = false;
        relayPromise = undefined;
      });
  }, outboxRelayIntervalMs);

  const reconcileTimer = setInterval(() => {
    if (shuttingDown || reconcileRunning) return;
    reconcileRunning = true;
    const requestId = `reconcile-${randomUUID()}`;
    reconcilePromise = (async () => {
      await runReconciliationJob(
        {
          scope: 'redis_gate',
          requestedBy: `worker:${WORKER_INSTANCE_ID}`,
          requestId,
        },
        { redis: redisClient },
      );
      await runReconciliationJob(
        {
          scope: 'payments',
          requestedBy: `worker:${WORKER_INSTANCE_ID}`,
          requestId,
        },
        { paymentQueue },
      );
    })()
      .catch((err: unknown) => {
        workerLogger.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Periodic reconciliation tick failed',
        );
      })
      .finally(() => {
        reconcileRunning = false;
        reconcilePromise = undefined;
      });
  }, reconciliationIntervalMs);

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    workerLogger.info({ signal }, 'Shutting down Ticketbox worker');

    clearInterval(sweeperTimer);
    clearInterval(relayTimer);
    clearInterval(reconcileTimer);

    const inflightTicks = [sweeperPromise, relayPromise, reconcilePromise].filter(
      (p): p is Promise<void> => Boolean(p),
    );
    if (inflightTicks.length > 0) {
      await Promise.allSettled(inflightTicks);
    }

    await Promise.allSettled(workers.map((w) => w.close()));
    await Promise.allSettled([ticketQueue.close(), refundQueue.close(), paymentQueue.close()]);
    await Promise.allSettled([
      closeRedisSafely(redisClient),
      closeRedisSafely(queueConn),
      ...workerConnections.map((c) => closeRedisSafely(c)),
    ]);
    await disconnectDatabase();

    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  workerLogger.info(
    {
      holdSweeperIntervalMs,
      outboxRelayIntervalMs,
      reconciliationIntervalMs,
      workerConcurrency,
    },
    'Ticketbox worker started',
  );
}

void bootstrap().catch((err: unknown) => {
  workerLogger.fatal(
    { err: err instanceof Error ? err.message : String(err) },
    'Ticketbox worker failed to start',
  );
  process.exit(1);
});
