import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { createPrismaClient, type PrismaClient } from '@muxai/database';
import { ENV } from './tokens.ts';

/**
 * One Prisma client per process. Use `prisma.client` for queries and
 * `prisma.client.$transaction(...)` / `$queryRaw` for row locks and balance updates.
 */
@Injectable()
export class PrismaService implements OnApplicationShutdown {
  readonly client: PrismaClient;

  constructor(@Inject(ENV) env: Env) {
    this.client = createPrismaClient({ connectionString: env.DATABASE_URL });
  }

  /**
   * The last phase of a shutdown. While jobs, event handlers and requests still finish they need the
   * database, and a query that waits for a pool being closed never settles.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.client.$disconnect();
  }
}
