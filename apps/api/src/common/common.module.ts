// Shared infrastructure available to every domain module. Owner: ORION (scaffolded by ASTRA).
// Add global guards, filters, pipes, storage, event bus and port implementations here.
import { Global, Module, type OnModuleDestroy, Inject } from '@nestjs/common';
import { Redis } from 'ioredis';
import { loadEnv, type Env } from '@muxai/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { CLOCK, EVENT_BUS, JOB_REGISTRY, STORAGE_PORT } from '@muxai/contracts';
import { PrincipalGuard } from './auth/principal.guard.ts';
import { InProcessEventBus } from './events/in-process-event-bus.ts';
import { AppExceptionFilter } from './http/app-exception.filter.ts';
import { notImplementedPort } from './not-implemented.ts';
import { PrismaService } from './prisma.service.ts';
import { LocalStorage } from './storage/local-storage.ts';
import { SystemClock } from './system-clock.ts';
import { ENV, PROCESS_ROLE, REDIS, type ProcessRole } from './tokens.ts';

@Global()
@Module({
  providers: [
    { provide: ENV, useFactory: (): Env => loadEnv() },
    {
      provide: PROCESS_ROLE,
      useFactory: (): ProcessRole => (process.env.MUXAI_PROCESS_ROLE === 'worker' ? 'worker' : 'api'),
    },
    {
      provide: REDIS,
      inject: [ENV],
      useFactory: (env: Env): Redis =>
        new Redis(env.REDIS_URL, { keyPrefix: env.REDIS_KEY_PREFIX, maxRetriesPerRequest: 2, lazyConnect: false }),
    },
    { provide: CLOCK, useClass: SystemClock },
    PrismaService,
    // PrincipalResolver comes from the (global) identity domain module.
    { provide: APP_GUARD, useClass: PrincipalGuard },
    { provide: APP_FILTER, useClass: AppExceptionFilter },
    { provide: STORAGE_PORT, useClass: LocalStorage },
    { provide: EVENT_BUS, useClass: InProcessEventBus },
    // Stub until ATLAS registers the driver.
    { provide: JOB_REGISTRY, useValue: notImplementedPort('JobRegistry') },
  ],
  exports: [ENV, PROCESS_ROLE, REDIS, CLOCK, PrismaService, STORAGE_PORT, EVENT_BUS, JOB_REGISTRY],
})
export class CommonModule implements OnModuleDestroy {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}
