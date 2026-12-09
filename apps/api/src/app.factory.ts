import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';
import { getOrInitRequestContext } from './common/context/request-context.js';

export async function createApiApp(): Promise<NestFastifyApplication> {
  const fastifyAdapter = new FastifyAdapter({ logger: false });
  fastifyAdapter.getInstance().addHook('onRequest', async (request) => {
    getOrInitRequestContext(request);
  });

  const app = await NestFactory.create<NestFastifyApplication>(AppModule, fastifyAdapter, {
    logger: false,
  });

  app.setGlobalPrefix('api/v1', {
    exclude: ['health/live', 'health/ready', 'metrics'],
  });

  app.enableShutdownHooks();

  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  return app;
}
