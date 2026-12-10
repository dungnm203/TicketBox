import { Module } from '@nestjs/common';
import { CatalogController } from './api/catalog.controller.js';
import { CatalogService } from './application/catalog.service.js';
import { SeatMapStreamHub } from './application/seat-map-stream.hub.js';

@Module({
  controllers: [CatalogController],
  providers: [CatalogService, SeatMapStreamHub],
  exports: [CatalogService, SeatMapStreamHub],
})
export class CatalogModule {}
