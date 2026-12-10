import { Inject, Injectable } from '@nestjs/common';
import { REDIS_KEYS } from '@ticketbox/contracts';
import type { Redis } from 'ioredis';
import { apiLogger } from '../../../common/context/logger.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import { RedisService } from '../../../common/redis/redis.service.js';
import type { TierRequestItem } from '../domain/inventory.types.js';
import type { RedisGateAcquireResult, RedisGatePort } from '../domain/redis-gate.port.js';

export const DECR_TIER_LUA_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return -2
end
local current = tonumber(raw)
local qty = tonumber(ARGV[1])
if not current or not qty or qty <= 0 then
  return -2
end
if current < qty then
  return -1
end
return redis.call('DECRBY', KEYS[1], qty)
`.trim();

function isNoScriptError(error: unknown): boolean {
  return error instanceof Error && error.message.toUpperCase().includes('NOSCRIPT');
}

@Injectable()
export class RedisGateService implements RedisGatePort {
  private scriptSha: string | null = null;

  constructor(
    @Inject(RedisService) private readonly redisService: RedisService,
    @Inject(MetricsService) private readonly metricsService: MetricsService,
  ) {}

  async acquireTiers(
    eventPublicId: string,
    tiers: readonly TierRequestItem[],
  ): Promise<RedisGateAcquireResult> {
    if (tiers.length === 0) {
      return { status: 'acquired' };
    }

    const sortedTiers = [...tiers].sort((a, b) =>
      a.ticketTierId < b.ticketTierId ? -1 : a.ticketTierId > b.ticketTierId ? 1 : 0,
    );
    const acquired: TierRequestItem[] = [];

    try {
      const client = await this.redisService.ensureConnected();

      for (const tier of sortedTiers) {
        const key = REDIS_KEYS.tierGate(eventPublicId, tier.ticketTierId);
        const result = await this.evalAcquireTier(client, key, tier.quantity);

        if (result === -2) {
          if (acquired.length > 0) {
            await this.compensateTiers(eventPublicId, acquired);
          }
          return { status: 'fallback', reason: 'gate_not_warmed' };
        }

        if (result === -1) {
          if (acquired.length > 0) {
            await this.compensateTiers(eventPublicId, acquired);
          }
          return { status: 'sold_out', ticketTierId: tier.ticketTierId };
        }

        acquired.push(tier);
      }

      return { status: 'acquired' };
    } catch (error) {
      if (acquired.length > 0) {
        await this.compensateTiers(eventPublicId, acquired);
      }
      this.metricsService.recordRedisFallback('cp', 'redis_gate_error');
      apiLogger.warn(
        {
          eventId: eventPublicId,
          err: error instanceof Error ? error.message : String(error),
        },
        'Redis gate unavailable or errored; falling back to PostgreSQL',
      );
      return { status: 'fallback', reason: 'redis_unavailable' };
    }
  }

  async compensateTiers(eventPublicId: string, tiers: readonly TierRequestItem[]): Promise<void> {
    if (tiers.length === 0) {
      return;
    }

    try {
      const client = await this.redisService.ensureConnected();
      for (const tier of tiers) {
        if (tier.quantity <= 0) {
          continue;
        }
        await client.incrby(REDIS_KEYS.tierGate(eventPublicId, tier.ticketTierId), tier.quantity);
      }
    } catch (error) {
      apiLogger.warn(
        {
          eventId: eventPublicId,
          err: error instanceof Error ? error.message : String(error),
        },
        'Failed to compensate Redis gate tier counters',
      );
    }
  }

  async warmEventGate(
    eventPublicId: string,
    tiers: ReadonlyArray<{ ticketTierId: bigint; remaining: number }>,
  ): Promise<void> {
    if (tiers.length === 0) {
      return;
    }

    try {
      const client = await this.redisService.ensureConnected();
      for (const tier of tiers) {
        const clamped = Math.max(0, Math.trunc(tier.remaining));
        await client.set(REDIS_KEYS.tierGate(eventPublicId, tier.ticketTierId), String(clamped));
      }
    } catch (error) {
      this.metricsService.recordRedisFallback('cp', 'redis_gate_warm_error');
      apiLogger.warn(
        {
          eventId: eventPublicId,
          err: error instanceof Error ? error.message : String(error),
        },
        'Failed to warm Redis gate counters',
      );
    }
  }

  private async evalAcquireTier(client: Redis, key: string, quantity: number): Promise<number> {
    if (!this.scriptSha) {
      const loaded = await client.script('LOAD', DECR_TIER_LUA_SCRIPT);
      this.scriptSha = String(loaded);
    }

    try {
      const raw = await client.evalsha(this.scriptSha, 1, key, String(quantity));
      return Number(raw);
    } catch (error) {
      if (!isNoScriptError(error)) {
        throw error;
      }

      this.scriptSha = null;
      const raw = await client.eval(DECR_TIER_LUA_SCRIPT, 1, key, String(quantity));
      return Number(raw);
    }
  }
}
