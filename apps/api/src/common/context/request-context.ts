import { randomUUID } from 'node:crypto';
import { SetMetadata } from '@nestjs/common';
import type { LockStrategy } from '@ticketbox/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedUser } from '../../modules/auth/domain/authenticated-user.js';

export type DataSourceKind = 'primary' | 'replica' | 'cache' | 'stale-cache';

export const DATA_SOURCE_METADATA_KEY = 'ticketbox:data_source';

export const DataSource = (source: DataSourceKind) =>
  SetMetadata(DATA_SOURCE_METADATA_KEY, source);

export interface TicketboxRequestContext {
  requestId: string;
  instanceId: string;
  dataSource?: DataSourceKind;
  lockStrategy?: LockStrategy;
  replicaLagMs?: number;
  idempotentReplayed?: boolean;
  overrideStatusCode?: number;
  user?: AuthenticatedUser;
  startedAtMs: number;
}

const requestContextStore = new WeakMap<FastifyRequest, TicketboxRequestContext>();

function extractRequestIdHeader(req: FastifyRequest): string | undefined {
  const raw = req.headers['x-request-id'];
  if (typeof raw === 'string' && raw.trim().length > 0 && raw.trim().length <= 128) {
    return raw.trim();
  }
  return undefined;
}

export function getOrInitRequestContext(req: FastifyRequest): TicketboxRequestContext {
  const existing = requestContextStore.get(req);
  if (existing) {
    return existing;
  }

  const created: TicketboxRequestContext = {
    requestId: extractRequestIdHeader(req) ?? randomUUID(),
    instanceId: process.env.API_INSTANCE_ID ?? 'api-1',
    startedAtMs: Date.now(),
  };
  requestContextStore.set(req, created);
  return created;
}

export function applyDiagnosticHeaders(
  reply: FastifyReply,
  ctx: TicketboxRequestContext,
  extraHeaders?: Record<string, string>,
): void {
  reply.header('x-request-id', ctx.requestId);
  reply.header('x-upstream-instance', ctx.instanceId);

  if (ctx.dataSource) {
    reply.header('x-data-source', ctx.dataSource);
  }
  if (ctx.lockStrategy) {
    reply.header('x-lock-strategy', ctx.lockStrategy);
  }
  if (ctx.replicaLagMs !== undefined) {
    reply.header('x-replica-lag-ms', String(ctx.replicaLagMs));
  }
  if (ctx.idempotentReplayed === true) {
    reply.header('Idempotent-Replayed', 'true');
  }
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      reply.header(key, value);
    }
  }
}
