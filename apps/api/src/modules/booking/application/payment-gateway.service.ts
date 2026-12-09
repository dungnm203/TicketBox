import { Injectable } from '@nestjs/common';

export interface CreatePaymentSessionInput {
  paymentId: bigint;
  providerRef: string;
  amount: bigint;
  currency: string;
}

export interface PaymentSessionResult {
  paymentUrl: string;
}

@Injectable()
export class PaymentGatewayService {
  async createPaymentSession(input: CreatePaymentSessionInput): Promise<PaymentSessionResult> {
    const baseUrl = (process.env.PUBLIC_BASE_URL ?? 'http://localhost:4000').replace(/\/+$/, '');
    return {
      paymentUrl: `${baseUrl}/mock-pay/${input.providerRef}`,
    };
  }
}
