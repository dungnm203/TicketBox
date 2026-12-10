import { Module } from '@nestjs/common';
import { MetricsController } from './api/metrics.controller.js';

@Module({
  controllers: [MetricsController],
})
export class MetricsModule {}
