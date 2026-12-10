import { Controller, Get, HttpCode, HttpStatus, Inject, Param, Post } from '@nestjs/common';
import { UuidParamSchema } from '@ticketbox/contracts';
import { DataSource } from '../../../common/context/request-context.js';
import { ZodPipe } from '../../../common/pipes/zod.pipe.js';
import { CurrentUser } from '../../auth/api/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import { WaitingRoomService } from '../application/waiting-room.service.js';

@Controller('events/:eventId/waiting-room')
@DataSource('cache')
export class WaitingRoomController {
  constructor(
    @Inject(WaitingRoomService) private readonly waitingRoomService: WaitingRoomService,
  ) {}

  @Post('join')
  @HttpCode(HttpStatus.ACCEPTED)
  joinQueue(
    @Param('eventId', new ZodPipe(UuidParamSchema)) eventId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.waitingRoomService.joinQueue(eventId, user.userId);
  }

  @Get('status')
  getStatus(
    @Param('eventId', new ZodPipe(UuidParamSchema)) eventId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.waitingRoomService.getStatus(eventId, user.userId);
  }
}
