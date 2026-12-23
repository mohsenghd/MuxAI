// Worker entrypoint: same modules as the API, no HTTP listener. Owner: ATLAS.
// Domains register job handlers through the JobRegistry; handlers run only in this process.
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@muxai/config';
import { AppModule } from './app.module.ts';

async function bootstrap(): Promise<void> {
  process.env.MUXAI_PROCESS_ROLE = 'worker';
  loadEnv();
  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks();
  console.warn('[worker] started');
}

bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
