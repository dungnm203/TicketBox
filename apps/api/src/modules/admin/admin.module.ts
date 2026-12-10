import { Module } from '@nestjs/common';
import { IdempotencyModule } from '../idempotency/idempotency.module.js';
import { AdminController } from './api/admin.controller.js';
import { AdminService } from './application/admin.service.js';

@Module({
  imports: [IdempotencyModule],
  controllers: [AdminController],
  providers: [AdminService],
  exports: [AdminService],
})
export class AdminModule {}
