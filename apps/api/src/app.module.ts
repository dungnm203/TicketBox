import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { RequestContextInterceptor } from './common/context/request-context.interceptor.js';
import { DomainExceptionFilter } from './common/errors/domain-exception.filter.js';
import { InfraModule } from './common/infra.module.js';
import { AdminModule } from './modules/admin/admin.module.js';
import { AuthGuard } from './modules/auth/api/auth.guard.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { BookingModule } from './modules/booking/booking.module.js';
import { CatalogModule } from './modules/catalog/catalog.module.js';
import { HealthController } from './modules/health/health.controller.js';
import { IdempotencyModule } from './modules/idempotency/idempotency.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';
import { LabModule } from './modules/lab/lab.module.js';
import { MetricsModule } from './modules/metrics/metrics.module.js';
import { PaymentModule } from './modules/payment/payment.module.js';
import { WaitingRoomModule } from './modules/waiting-room/waiting-room.module.js';

@Module({
  imports: [
    InfraModule,
    AuthModule,
    IdempotencyModule,
    InventoryModule,
    BookingModule,
    CatalogModule,
    WaitingRoomModule,
    PaymentModule,
    AdminModule,
    LabModule.register(),
    MetricsModule,
  ],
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
