import { Module, type DynamicModule } from '@nestjs/common';
import { LabChaosController } from './api/lab-chaos.controller.js';
import { LabController } from './api/lab.controller.js';
import { LabService } from './application/lab.service.js';
import { ToxiproxyClient } from './application/toxiproxy.client.js';

@Module({})
export class LabModule {
  static register(): DynamicModule {
    const chaosEnabled =
      process.env.NODE_ENV !== 'production' && process.env.ENABLE_CHAOS_ENDPOINTS === 'true';

    return {
      module: LabModule,
      controllers: chaosEnabled ? [LabController, LabChaosController] : [LabController],
      providers: [LabService, ToxiproxyClient],
      exports: [LabService],
    };
  }
}
