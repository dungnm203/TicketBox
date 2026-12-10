import { Module } from '@nestjs/common';
import { PaymentController } from './api/payment.controller.js';
import { PaymentService } from './application/payment.service.js';

@Module({
  controllers: [PaymentController],
  providers: [PaymentService],
  exports: [PaymentService],
})
export class PaymentModule {}
