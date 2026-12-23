// Shared infrastructure available to every domain module. Owner: ORION (scaffolded by ASTRA).
// Add global guards, filters, pipes, storage, event bus and port implementations here.
import { Global, Module, type OnModuleDestroy, Inject } from '@nestjs/common';
import { Redis } from 'ioredis';
import { loadEnv, type Env } from '@muxai/config';
import { CLOCK } from '@muxai/contracts';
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
  ],
  exports: [ENV, PROCESS_ROLE, REDIS, CLOCK, PrismaService],
})
export class CommonModule implements OnModuleDestroy {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}
