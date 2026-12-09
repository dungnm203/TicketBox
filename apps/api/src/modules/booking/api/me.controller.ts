import { Controller, Get, Inject, Query } from '@nestjs/common';
import { KeysetPaginationQuerySchema, type KeysetPaginationQuery } from '@ticketbox/contracts';
import { DataSource } from '../../../common/context/request-context.js';
import { ZodPipe } from '../../../common/pipes/zod.pipe.js';
import { CurrentUser } from '../../auth/api/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import { BookingService } from '../application/booking.service.js';

@Controller('me')
@DataSource('primary')
export class MeController {
  constructor(@Inject(BookingService) private readonly bookingService: BookingService) {}

  @Get('orders')
  listMyOrders(
    @CurrentUser() user: AuthenticatedUser,
    @Query(new ZodPipe(KeysetPaginationQuerySchema)) query: KeysetPaginationQuery,
  ) {
    return this.bookingService.listMyOrders(user, query);
  }

  @Get('tickets')
  listMyTickets(
    @CurrentUser() user: AuthenticatedUser,
    @Query(new ZodPipe(KeysetPaginationQuerySchema)) query: KeysetPaginationQuery,
  ) {
    return this.bookingService.listMyTickets(user, query);
  }
}
