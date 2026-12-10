import { Module } from '@nestjs/common';
import { WaitingRoomController } from './api/waiting-room.controller.js';
import { WaitingRoomService } from './application/waiting-room.service.js';

@Module({
  controllers: [WaitingRoomController],
  providers: [WaitingRoomService],
  exports: [WaitingRoomService],
})
export class WaitingRoomModule {}
