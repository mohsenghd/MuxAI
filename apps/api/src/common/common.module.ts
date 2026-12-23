// Shared infrastructure available to every domain module. Owner: ORION (scaffolded by ASTRA).
// Add global guards, filters, pipes, storage, event bus and port implementations here.
import { Global, Logger, Module, type OnApplicationShutdown, Inject } from '@nestjs/common';
import { Redis } from 'ioredis';
import { loadEnv, type Env } from '@muxai/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { CLOCK, EVENT_BUS, JOB_REGISTRY, STORAGE_PORT } from '@muxai/contracts';
import { PrincipalGuard } from './auth/principal.guard.ts';
import { DownloadLinks } from './downloads/download-links.service.ts';
import { DownloadController } from './downloads/download.controller.ts';
import { InProcessEventBus } from './events/in-process-event-bus.ts';
import { AppExceptionFilter } from './http/app-exception.filter.ts';
import { jobRegistryProvider } from './jobs/index.ts';
import { PrismaService } from './prisma.service.ts';
import { assertProductionConfig } from './security/production-config.ts';
import { LocalStorage } from './storage/local-storage.ts';
import { SystemClock } from './system-clock.ts';
import { ENV, PROCESS_ROLE, REDIS, type ProcessRole } from './tokens.ts';

/**
 * Commands wait in ioredis' offline queue while it reconnects with growing delays. The timeout
 * bounds that wait, so callers that fail closed do so quickly during an outage.
 */
function createRedis(env: Env): Redis {
  const redis = new Redis(env.REDIS_URL, {
    keyPrefix: env.REDIS_KEY_PREFIX,
    maxRetriesPerRequest: 2,
    commandTimeout: 1500,
    connectTimeout: 3000,
    lazyConnect: false,
  });
  const logger = new Logger('Redis');
  let down = false;
  redis.on('error', (error: Error & { code?: string }) => {
    if (!down) logger.error(`connection lost: ${error.code ?? error.name}`);
    down = true;
  });
  redis.on('ready', () => {
    if (down) logger.log('connection restored');
    down = false;
  });
  return redis;
}

@Global()
@Module({
  controllers: [DownloadController],
  providers: [
    // The API and the worker both refuse to start on an unsafe production configuration.
    { provide: ENV, useFactory: (): Env => assertProductionConfig(loadEnv()) },
    {
      provide: PROCESS_ROLE,
      useFactory: (): ProcessRole => (process.env.MUXAI_PROCESS_ROLE === 'worker' ? 'worker' : 'api'),
    },
    {
      provide: REDIS,
      inject: [ENV],
      useFactory: createRedis,
    },
    { provide: CLOCK, useClass: SystemClock },
    PrismaService,
    // PrincipalResolver comes from the (global) identity domain module.
    { provide: APP_GUARD, useClass: PrincipalGuard },
    { provide: APP_FILTER, useClass: AppExceptionFilter },
    { provide: STORAGE_PORT, useClass: LocalStorage },
    DownloadLinks,
    { provide: EVENT_BUS, useClass: InProcessEventBus },
    jobRegistryProvider,
  ],
  exports: [ENV, PROCESS_ROLE, REDIS, CLOCK, PrismaService, STORAGE_PORT, DownloadLinks, EVENT_BUS, JOB_REGISTRY],
})
export class CommonModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** After everything that may still count or rate-limit something, like the database. */
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
