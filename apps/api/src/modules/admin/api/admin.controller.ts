import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Post } from '@nestjs/common';
import {
  CreateEventAreaSchema,
  CreateEventSchema,
  RefundOrderSchema,
  TriggerReconciliationSchema,
  UuidParamSchema,
  type CreateEventAreaInput,
  type CreateEventInput,
  type RefundOrderInput,
  type TriggerReconciliationInput,
} from '@ticketbox/contracts';
import { DataSource, type TicketboxRequestContext } from '../../../common/context/request-context.js';
import { IdempotencyKey } from '../../../common/decorators/idempotency-key.decorator.js';
import { ReqContext } from '../../../common/decorators/request-context.decorator.js';
import { ZodPipe } from '../../../common/pipes/zod.pipe.js';
import { CurrentUser, RequireRoles } from '../../auth/api/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/domain/authenticated-user.js';
import { AdminService } from '../application/admin.service.js';

@Controller('admin')
@DataSource('primary')
export class AdminController {
  constructor(@Inject(AdminService) private readonly adminService: AdminService) {}

  @Post('events')
  @RequireRoles('admin')
  @HttpCode(HttpStatus.CREATED)
  createEvent(
    @CurrentUser() user: AuthenticatedUser,
    @IdempotencyKey() idempotencyKey: string,
    @ReqContext() ctx: TicketboxRequestContext,
    @Body(new ZodPipe(CreateEventSchema)) body: CreateEventInput,
  ) {
    return this.adminService.createEvent(user, body, idempotencyKey, ctx);
  }

  @Post('events/:eventId/areas')
  @RequireRoles('admin')
  @HttpCode(HttpStatus.CREATED)
  createEventArea(
    @CurrentUser() user: AuthenticatedUser,
    @IdempotencyKey() idempotencyKey: string,
    @ReqContext() ctx: TicketboxRequestContext,
    @Param('eventId', new ZodPipe(UuidParamSchema)) eventId: string,
    @Body(new ZodPipe(CreateEventAreaSchema)) body: CreateEventAreaInput,
  ) {
    return this.adminService.createEventArea(user, eventId, body, idempotencyKey, ctx);
  }

  @Post('events/:eventId/publish')
  @RequireRoles('admin')
  @HttpCode(HttpStatus.OK)
  publishEvent(
    @CurrentUser() user: AuthenticatedUser,
    @ReqContext() ctx: TicketboxRequestContext,
    @Param('eventId', new ZodPipe(UuidParamSchema)) eventId: string,
  ) {
    return this.adminService.publishEvent(user, eventId, ctx);
  }

  @Post('orders/:orderId/refund')
  @RequireRoles('admin')
  @HttpCode(HttpStatus.OK)
  refundOrder(
    @CurrentUser() user: AuthenticatedUser,
    @IdempotencyKey() idempotencyKey: string,
    @ReqContext() ctx: TicketboxRequestContext,
    @Param('orderId', new ZodPipe(UuidParamSchema)) orderId: string,
    @Body(new ZodPipe(RefundOrderSchema)) body: RefundOrderInput,
  ) {
    return this.adminService.refundOrder(user, orderId, body, idempotencyKey, ctx);
  }

  @Get('events/:eventId/inventory')
  @RequireRoles('admin')
  getEventInventory(@Param('eventId', new ZodPipe(UuidParamSchema)) eventId: string) {
    return this.adminService.getEventInventory(eventId);
  }

  @Post('reconciliation/run')
  @RequireRoles('ops', 'admin')
  @HttpCode(HttpStatus.ACCEPTED)
  triggerReconciliation(
    @CurrentUser() user: AuthenticatedUser,
    @ReqContext() ctx: TicketboxRequestContext,
    @Body(new ZodPipe(TriggerReconciliationSchema)) body: TriggerReconciliationInput,
  ) {
    return this.adminService.triggerReconciliation(user, body, ctx);
  }
}
