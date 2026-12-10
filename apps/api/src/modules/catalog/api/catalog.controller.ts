import { Controller, Get, Inject, Param, Query, Req, Res } from '@nestjs/common';
import {
  ListEventsQuerySchema,
  UuidParamSchema,
  type ListEventsQuery,
} from '@ticketbox/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type TicketboxRequestContext } from '../../../common/context/request-context.js';
import { ReqContext } from '../../../common/decorators/request-context.decorator.js';
import { ZodPipe } from '../../../common/pipes/zod.pipe.js';
import { Public } from '../../auth/api/auth.decorators.js';
import { CatalogService } from '../application/catalog.service.js';
import { SeatMapStreamHub } from '../application/seat-map-stream.hub.js';

@Public()
@Controller('events')
export class CatalogController {
  constructor(
    @Inject(CatalogService) private readonly catalogService: CatalogService,
    @Inject(SeatMapStreamHub) private readonly seatMapStreamHub: SeatMapStreamHub,
  ) {}

  @Get()
  listEvents(
    @Query(new ZodPipe(ListEventsQuerySchema)) query: ListEventsQuery,
    @ReqContext() ctx: TicketboxRequestContext,
  ) {
    return this.catalogService.listEvents(query, ctx);
  }

  @Get(':eventId')
  getEventDetail(
    @Param('eventId', new ZodPipe(UuidParamSchema)) eventId: string,
    @ReqContext() ctx: TicketboxRequestContext,
  ) {
    return this.catalogService.getEventDetail(eventId, ctx);
  }

  @Get(':eventId/seat-map')
  getSeatMap(
    @Param('eventId', new ZodPipe(UuidParamSchema)) eventId: string,
    @ReqContext() ctx: TicketboxRequestContext,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.catalogService.getSeatMap(eventId, ctx, reply);
  }

  @Get(':eventId/seat-map/stream')
  async streamSeatMap(
    @Param('eventId', new ZodPipe(UuidParamSchema)) eventId: string,
    @ReqContext() ctx: TicketboxRequestContext,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    await this.seatMapStreamHub.subscribeClient(eventId, request, reply, ctx);
  }
}
