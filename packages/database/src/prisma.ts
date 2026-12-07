import { PrismaPg } from '@prisma/adapter-pg';
import { readReplicas } from '@prisma/extension-read-replicas';
import { PrismaClient } from './generated/prisma/index.js';
import { closePgPools, getPrimaryPool } from './pg-pool.js';

function createBaseClient(connectionString: string): PrismaClient {
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}

function buildPrismaClients() {
  const primaryUrl = process.env.DATABASE_URL ?? process.env.DATABASE_DIRECT_URL;
  if (!primaryUrl) {
    throw new Error('DATABASE_URL or DATABASE_DIRECT_URL is required');
  }

  const primaryClient = createBaseClient(primaryUrl);
  const replicaUrl = process.env.DATABASE_REPLICA_URL;

  if (!replicaUrl) {
    return {
      primary: primaryClient,
      routed: primaryClient,
      replica: primaryClient,
    };
  }

  const replicaClient = createBaseClient(replicaUrl);
  const routedClient = primaryClient.$extends(
    readReplicas({
      replicas: [replicaClient],
    }),
  );

  return {
    primary: primaryClient,
    routed: routedClient,
    replica: replicaClient,
  };
}

type PrismaBundle = ReturnType<typeof buildPrismaClients>;
let bundle: PrismaBundle | undefined;

function getBundle(): PrismaBundle {
  if (!bundle) {
    bundle = buildPrismaClients();
  }
  return bundle;
}

/**
 * Luồng CP: luôn đi thẳng PostgreSQL Primary (write, transaction, read-your-writes).
 */
export function prismaPrimary(): PrismaClient {
  return getBundle().primary;
}

/**
 * Luồng AP: định tuyến đọc sang Read Replica khi DATABASE_REPLICA_URL được cấu hình.
 */
export function prismaReplica(): PrismaClient {
  return getBundle().replica;
}

/**
 * Prisma client mở rộng @prisma/extension-read-replicas (chỉ dùng cho read AP).
 */
export function prismaRouted(): PrismaBundle['routed'] {
  return getBundle().routed;
}

export async function disconnectDatabase(): Promise<void> {
  if (bundle) {
    const tasks: Promise<void>[] = [bundle.primary.$disconnect()];
    if (bundle.replica !== bundle.primary) {
      tasks.push(bundle.replica.$disconnect());
    }
    await Promise.all(tasks);
    bundle = undefined;
  }
  await closePgPools();
}

export { getPrimaryPool };
