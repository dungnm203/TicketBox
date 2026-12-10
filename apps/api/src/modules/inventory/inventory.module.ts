import { Module } from '@nestjs/common';
import { InventoryService } from './application/inventory.service.js';
import { LocalConcurrencyGuard, REDIS_GATE_PORT } from './domain/redis-gate.port.js';
import { RedisGateService } from './infrastructure/redis-gate.service.js';

@Module({
  providers: [
    InventoryService,
    LocalConcurrencyGuard,
    RedisGateService,
    {
      provide: REDIS_GATE_PORT,
      useExisting: RedisGateService,
    },
  ],
  exports: [InventoryService, LocalConcurrencyGuard, REDIS_GATE_PORT],
})
export class InventoryModule {}
