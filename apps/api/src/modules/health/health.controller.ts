import { Controller, Get } from '@nestjs/common';
import { getPrimaryPool } from '@ticketbox/database';
import { Public } from '../auth/api/auth.decorators.js';

@Public()
@Controller('health')
export class HealthController {
  @Get('live')
  live() {
    return {
      status: 'ok',
      instanceId: process.env.API_INSTANCE_ID ?? 'api-1',
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  async ready() {
    const instanceId = process.env.API_INSTANCE_ID ?? 'api-1';
    try {
      await getPrimaryPool().query('SELECT 1');
      return {
        status: 'ready',
        instanceId,
        primary: 'up',
        timestamp: new Date().toISOString(),
      };
    } catch {
      return {
        status: 'degraded',
        instanceId,
        primary: 'down',
        timestamp: new Date().toISOString(),
      };
    }
  }
}
