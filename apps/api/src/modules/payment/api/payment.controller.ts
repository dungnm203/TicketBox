import { Body, Controller, HttpCode, HttpStatus, Inject, Param, Post, Req } from '@nestjs/common';
import {
  MockPaymentCompleteSchema,
  PaymentProviderSchema,
  PaymentWebhookPayloadSchema,
  type MockPaymentCompleteInput,
  type PaymentProvider,
  type PaymentWebhookPayload,
} from '@ticketbox/contracts';
import type { FastifyRequest } from 'fastify';
import { DataSource, type TicketboxRequestContext } from '../../../common/context/request-context.js';
import { ReqContext } from '../../../common/decorators/request-context.decorator.js';
import { ZodPipe } from '../../../common/pipes/zod.pipe.js';
import { Public } from '../../auth/api/auth.decorators.js';
import { PaymentService } from '../application/payment.service.js';

@Controller()
@Public()
@DataSource('primary')
export class PaymentController {
  constructor(@Inject(PaymentService) private readonly paymentService: PaymentService) {}

  @Post('webhooks/payments/:provider')
  @HttpCode(HttpStatus.OK)
  ingestWebhook(
    @Param('provider', new ZodPipe(PaymentProviderSchema)) provider: PaymentProvider,
    @Body(new ZodPipe(PaymentWebhookPayloadSchema)) body: PaymentWebhookPayload,
    @Req() request: FastifyRequest,
    @ReqContext() ctx: TicketboxRequestContext,
  ) {
    const rawBody =
      (request as FastifyRequest & { rawBody?: Buffer }).rawBody ??
      Buffer.from(JSON.stringify(request.body ?? {}), 'utf8');
    const rawSignature = request.headers['x-webhook-signature'];
    const signatureHeader = typeof rawSignature === 'string' ? rawSignature : undefined;

    return this.paymentService.ingestWebhook(provider, body, rawBody, signatureHeader, ctx.requestId);
  }

  @Post('mock-payments/:providerRef/complete')
  @HttpCode(HttpStatus.OK)
  completeMockPayment(
    @Param('providerRef') providerRef: string,
    @Body(new ZodPipe(MockPaymentCompleteSchema)) body: MockPaymentCompleteInput,
    @ReqContext() ctx: TicketboxRequestContext,
  ) {
    return this.paymentService.completeMockPayment(providerRef, body, ctx.requestId);
  }
}
