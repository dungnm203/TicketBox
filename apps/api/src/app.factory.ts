import 'reflect-metadata';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyRequest } from 'fastify';
import { AppModule } from './app.module.js';
import { getOrInitRequestContext } from './common/context/request-context.js';
import { setupSwagger } from './common/swagger/setup-swagger.js';

export type RequestWithRawBody = FastifyRequest & { rawBody?: Buffer };

export async function createApiApp(): Promise<NestFastifyApplication> {
  const fastifyAdapter = new FastifyAdapter({ logger: false });
  const fastify = fastifyAdapter.getInstance();

  fastify.addHook('onRequest', async (request) => {
    getOrInitRequestContext(request);
  });

  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body, done) => {
      const bufferBody = Buffer.isBuffer(body) ? body : Buffer.from(body);
      (req as RequestWithRawBody).rawBody = bufferBody;

      if (bufferBody.length === 0) {
        done(null, {});
        return;
      }

      try {
        const parsed: unknown = JSON.parse(bufferBody.toString('utf8'));
        done(null, parsed);
      } catch (err) {
        const parseError = err instanceof Error ? err : new Error('Invalid JSON');
        (parseError as Error & { statusCode?: number }).statusCode = 400;
        done(parseError, undefined);
      }
    },
  );

  const app = await NestFactory.create<NestFastifyApplication>(AppModule, fastifyAdapter, {
    logger: false,
    bodyParser: false,
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  await app.register(helmet, {
    contentSecurityPolicy: false,
  });

  app.setGlobalPrefix('api/v1', {
    exclude: ['health/live', 'health/ready', 'metrics'],
  });

  app.enableShutdownHooks();

  await setupSwagger(app);

  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  return app;
}
