import { Controller, Get, HttpCode, HttpStatus, Inject, Param, Post } from '@nestjs/common';
import { UuidParamSchema } from '@ticketbox/contracts';
import { DataSource } from '../../../common/context/request-context.js';
import { ZodPipe } from '../../../common/pipes/zod.pipe.js';
import { RequireRoles } from '../../auth/api/auth.decorators.js';
import { LabService } from '../application/lab.service.js';

@Controller('lab')
@DataSource('primary')
@RequireRoles('ops', 'admin')
export class LabController {
  constructor(@Inject(LabService) private readonly labService: LabService) {}

  @Get('invariants')
  checkInvariants() {
    return this.labService.checkInvariants();
  }

  @Get('replication')
  getReplicationStatus() {
    return this.labService.getReplicationStatus();
  }

  @Post('events/:eventId/reset')
  @HttpCode(HttpStatus.OK)
  resetEvent(@Param('eventId', new ZodPipe(UuidParamSchema)) eventId: string) {
    return this.labService.resetEvent(eventId);
  }
}
