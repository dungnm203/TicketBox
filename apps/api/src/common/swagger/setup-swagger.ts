import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import apiReference from '@scalar/fastify-api-reference';
import {
  AddToxicSchema,
  CreateEventAreaSchema,
  CreateEventSchema,
  CreateOrderSchema,
  KeysetPaginationQuerySchema,
  ListEventsQuerySchema,
  MockPaymentCompleteSchema,
  PaymentWebhookPayloadSchema,
  RefundOrderSchema,
  TriggerReconciliationSchema,
  z,
  type ZodType,
} from '@ticketbox/contracts';

const ZOD_CONTRACT_SCHEMAS: ReadonlyArray<readonly [string, ZodType<unknown>]> = [
  ['CreateOrderInput', CreateOrderSchema],
  ['PaymentWebhookPayload', PaymentWebhookPayloadSchema],
  ['MockPaymentCompleteInput', MockPaymentCompleteSchema],
  ['ListEventsQuery', ListEventsQuerySchema],
  ['CreateEventInput', CreateEventSchema],
  ['CreateEventAreaInput', CreateEventAreaSchema],
  ['RefundOrderInput', RefundOrderSchema],
  ['TriggerReconciliationInput', TriggerReconciliationSchema],
  ['AddToxicInput', AddToxicSchema],
  ['KeysetPaginationQuery', KeysetPaginationQuerySchema],
];

type OpenApiSchemaObject = NonNullable<
  NonNullable<OpenAPIObject['components']>['schemas']
>[string];

function zodToOpenApiSchema(schema: ZodType<unknown>): OpenApiSchemaObject {
  const jsonSchema = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
  const { $schema: _draftSchema, ...rest } = jsonSchema;
  return rest as unknown as OpenApiSchemaObject;
}

export function buildOpenApiDocument(app: NestFastifyApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Ticketbox API')
    .setDescription(
      'Ticketbox — High-concurrency event ticketing API (CP/AP boundaries, idempotency, Redis gate, waiting room, payment webhooks, CAP/Chaos lab)',
    )
    .setVersion('1.0.0')
    .addBearerAuth()
    .addApiKey({ type: 'apiKey', in: 'header', name: 'x-dev-user' }, 'dev-user')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  document.components ??= {};
  document.components.schemas ??= {};

  for (const [name, schema] of ZOD_CONTRACT_SCHEMAS) {
    document.components.schemas[name] = zodToOpenApiSchema(schema);
  }

  return document;
}

export async function setupSwagger(
  app: NestFastifyApplication,
  options: { registerScalar?: boolean } = {},
): Promise<OpenAPIObject> {
  const document = buildOpenApiDocument(app);

  if (options.registerScalar !== false) {
    const fastify = app.getHttpAdapter().getInstance();
    await fastify.register(apiReference, {
      routePrefix: '/api/docs',
      configuration: {
        content: document,
      },
    });
  }

  return document;
}
