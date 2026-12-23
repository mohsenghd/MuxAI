import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { createPrismaClient, type PrismaClient } from '@muxai/database';
import { ENV } from './tokens.ts';

/**
 * One Prisma client per process. Use `prisma.client` for queries and
 * `prisma.client.$transaction(...)` / `$queryRaw` for row locks and balance updates.
 */
@Injectable()
export class PrismaService implements OnModuleDestroy {
  readonly client: PrismaClient;

  constructor(@Inject(ENV) env: Env) {
    this.client = createPrismaClient({ connectionString: env.DATABASE_URL });
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }
}
