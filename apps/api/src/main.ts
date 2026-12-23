// API entrypoint. Owner: ORION.
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { loadEnv } from '@muxai/config';
import { AppModule } from './app.module.ts';
import { configureApp, createHttpStack } from './common/http/configure-app.ts';
import { PinoNestLogger } from './common/logging/logger.ts';

async function bootstrap(): Promise<void> {
  const env = loadEnv();
  const { adapter, logger } = createHttpStack(env);
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, {
    logger: new PinoNestLogger(logger),
  });
  await configureApp(app, env, logger);
  app.enableShutdownHooks();
  // API_HOST defaults to loopback; only a container sets another interface.
  await app.listen({ port: env.API_PORT, host: env.API_HOST });
}

bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
