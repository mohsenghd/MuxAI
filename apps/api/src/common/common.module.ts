// Shared infrastructure available to every domain module. Owner: ORION (scaffolded by ASTRA).
// Add global guards, filters, pipes, storage, event bus and port implementations here.
import { Global, Module, type OnModuleDestroy, Inject } from '@nestjs/common';
import { Redis } from 'ioredis';
import { loadEnv, type Env } from '@muxai/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { CLOCK, EVENT_BUS, JOB_REGISTRY, STORAGE_PORT } from '@muxai/contracts';
import { PrincipalGuard } from './auth/principal.guard.ts';
import { DenyAllPrincipalResolver, PrincipalResolver } from './auth/principal-resolver.ts';
import { AppExceptionFilter } from './http/app-exception.filter.ts';
import { notImplementedPort } from './not-implemented.ts';
import { PrismaService } from './prisma.service.ts';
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
    // Replaced by the identity domain's resolver (cookie session + CSRF, API keys).
    { provide: PrincipalResolver, useClass: DenyAllPrincipalResolver },
    { provide: APP_GUARD, useClass: PrincipalGuard },
    { provide: APP_FILTER, useClass: AppExceptionFilter },
    // Stubs until their owners register real implementations (ORION: storage, events; ATLAS: jobs).
    { provide: STORAGE_PORT, useValue: notImplementedPort('StoragePort') },
    { provide: EVENT_BUS, useValue: notImplementedPort('EventBus') },
    { provide: JOB_REGISTRY, useValue: notImplementedPort('JobRegistry') },
  ],
  exports: [ENV, PROCESS_ROLE, REDIS, CLOCK, PrismaService, PrincipalResolver, STORAGE_PORT, EVENT_BUS, JOB_REGISTRY],
})
export class CommonModule implements OnModuleDestroy {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}
