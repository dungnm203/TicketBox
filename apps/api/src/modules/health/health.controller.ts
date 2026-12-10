import { Controller, Get, Inject, Optional, Res } from '@nestjs/common';
import { getPrimaryPool, getReplicaLagMs } from '@ticketbox/database';
import type { FastifyReply } from 'fastify';
import { RedisService } from '../../common/redis/redis.service.js';
import { Public } from '../auth/api/auth.decorators.js';

@Public()
@Controller('health')
export class HealthController {
  constructor(@Optional() @Inject(RedisService) private readonly redisService?: RedisService) {}

  @Get('live')
  live() {
    return {
      status: 'ok',
      instanceId: process.env.API_INSTANCE_ID ?? 'api-1',
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  async ready(@Res({ passthrough: true }) reply: FastifyReply) {
    const instanceId = process.env.API_INSTANCE_ID ?? 'api-1';

    const [primaryOk, replicaLagMs, redisOk] = await Promise.all([
      getPrimaryPool()
        .query('SELECT 1')
        .then(() => true)
        .catch(() => false),
      getReplicaLagMs().catch(() => null),
      this.redisService ? this.redisService.isHealthy().catch(() => false) : Promise.resolve(false),
    ]);

    const primary = primaryOk ? 'up' : 'down';
    const replica =
      replicaLagMs !== null
        ? { status: 'up' as const, lagMs: replicaLagMs }
        : { status: 'down' as const, lagMs: null };
    const redis = redisOk ? 'up' : 'down';

    const status =
      primary === 'up'
        ? replica.status === 'up' && redis === 'up'
          ? 'ready'
          : 'degraded'
        : 'down';

    reply.code(primary === 'down' ? 503 : 200);

    return {
      status,
      instanceId,
      primary,
      replica,
      redis,
      timestamp: new Date().toISOString(),
    };
  }
}
