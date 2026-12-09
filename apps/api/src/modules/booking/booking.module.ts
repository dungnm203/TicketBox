import { Module } from '@nestjs/common';
import { IdempotencyModule } from '../idempotency/idempotency.module.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { MeController } from './api/me.controller.js';
import { OrdersController } from './api/orders.controller.js';
import { BookingService } from './application/booking.service.js';
import { PaymentGatewayService } from './application/payment-gateway.service.js';

@Module({
  imports: [IdempotencyModule, InventoryModule],
  controllers: [OrdersController, MeController],
  providers: [BookingService, PaymentGatewayService],
  exports: [BookingService],
})
export class BookingModule {}
