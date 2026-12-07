import { disconnectDatabase } from '@ticketbox/database';

const workerId = process.env.WORKER_INSTANCE_ID ?? 'worker-1';
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[${workerId}] Received ${signal}, shutting down worker...`);
  await disconnectDatabase();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

console.log(
  `[${workerId}] Ticketbox worker skeleton ready (hold-sweeper, outbox-relay, payment-processor).`,
);
