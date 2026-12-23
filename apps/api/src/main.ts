// API entrypoint. Owner: ORION.
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { loadEnv } from '@muxai/config';
import { AppModule } from './app.module.ts';

async function bootstrap(): Promise<void> {
  const env = loadEnv();
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: { level: env.LOG_LEVEL }, trustProxy: false }),
  );
  app.enableShutdownHooks();
  // Local only: never bind to a public interface.
  await app.listen({ port: env.API_PORT, host: '127.0.0.1' });
}

bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
