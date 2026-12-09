import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { RequestContextInterceptor } from './common/context/request-context.interceptor.js';
import { DomainExceptionFilter } from './common/errors/domain-exception.filter.js';
import { AuthGuard } from './modules/auth/api/auth.guard.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { BookingModule } from './modules/booking/booking.module.js';
import { HealthController } from './modules/health/health.controller.js';
import { IdempotencyModule } from './modules/idempotency/idempotency.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';

@Module({
  imports: [AuthModule, IdempotencyModule, InventoryModule, BookingModule],
  controllers: [HealthController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: RequestContextInterceptor,
    },
    {
      provide: APP_FILTER,
      useClass: DomainExceptionFilter,
    },
  ],
})
export class AppModule {}
