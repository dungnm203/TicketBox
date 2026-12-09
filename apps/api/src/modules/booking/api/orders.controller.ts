import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Post } from '@nestjs/common';
import {
  CreateOrderSchema,
  UuidParamSchema,
  type CreateOrderInput,
  type LockStrategy,
} from '@ticketbox/contracts';
import {
  DataSource,
  type TicketboxRequestContext,
} from '../../../common/context/request-context.js';
import { IdempotencyKey } from '../../../common/decorators/idempotency-key.decorator.js';
import { LockStrategyHeader } from '../../../common/decorators/lock-strategy.decorator.js';
import { ReqContext } from '../../../common/decorators/request-context.decorator.js';
import { ZodPipe } from '../../../common/pipes/zod.pipe.js';
import { CurrentUser } from '../../auth/api/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import { BookingService } from '../application/booking.service.js';

@Controller('orders')
@DataSource('primary')
export class OrdersController {
  constructor(@Inject(BookingService) private readonly bookingService: BookingService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  createOrder(
    @CurrentUser() user: AuthenticatedUser,
    @IdempotencyKey() idempotencyKey: string,
    @LockStrategyHeader() lockStrategy: LockStrategy,
    @ReqContext() ctx: TicketboxRequestContext,
    @Body(new ZodPipe(CreateOrderSchema)) body: CreateOrderInput,
  ) {
    return this.bookingService.createOrder(user, body, idempotencyKey, lockStrategy, ctx);
  }

  @Get(':orderId')
  getOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ZodPipe(UuidParamSchema)) orderId: string,
  ) {
    return this.bookingService.getOrderByPublicId(user, orderId);
  }

  @Post(':orderId/checkout')
  @HttpCode(HttpStatus.OK)
  checkoutOrder(
    @CurrentUser() user: AuthenticatedUser,
    @IdempotencyKey() idempotencyKey: string,
    @ReqContext() ctx: TicketboxRequestContext,
    @Param('orderId', new ZodPipe(UuidParamSchema)) orderId: string,
  ) {
    return this.bookingService.checkoutOrder(user, orderId, idempotencyKey, ctx);
  }

  @Post(':orderId/cancel')
  @HttpCode(HttpStatus.OK)
  cancelOrder(
    @CurrentUser() user: AuthenticatedUser,
    @IdempotencyKey() idempotencyKey: string,
    @ReqContext() ctx: TicketboxRequestContext,
    @Param('orderId', new ZodPipe(UuidParamSchema)) orderId: string,
  ) {
    return this.bookingService.cancelOrder(user, orderId, idempotencyKey, ctx);
  }
}
