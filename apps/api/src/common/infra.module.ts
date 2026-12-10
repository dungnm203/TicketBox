import { Global, Module } from '@nestjs/common';
import { MetricsService } from './metrics/metrics.service.js';
import { QueueService } from './queue/queue.service.js';
import { RedisService } from './redis/redis.service.js';

@Global()
@Module({
  providers: [RedisService, QueueService, MetricsService],
  exports: [RedisService, QueueService, MetricsService],
})
export class InfraModule {}
