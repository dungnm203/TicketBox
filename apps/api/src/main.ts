import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { disconnectDatabase } from '@ticketbox/database';
import { AppModule } from './app.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false }),
  );

  app.setGlobalPrefix('api/v1', {
    exclude: ['health/live', 'health/ready', 'metrics'],
  });

  app.enableShutdownHooks();

  const port = Number.parseInt(process.env.API_PORT ?? '4101', 10);
  const instanceId = process.env.API_INSTANCE_ID ?? 'api-1';

  const shutdown = async (signal: string) => {
    console.log(`[${instanceId}] Received ${signal}, draining connections...`);
    await app.close();
    await disconnectDatabase();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen(port, '0.0.0.0');
  console.log(`[${instanceId}] Ticketbox API listening on http://0.0.0.0:${port}`);
}

bootstrap().catch((err) => {
  console.error('Failed to bootstrap API:', err);
  process.exit(1);
});
