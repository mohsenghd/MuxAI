import { Inject, Injectable, Optional, type OnApplicationShutdown } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { createPrismaClient, type PrismaClient } from '@muxai/database';
import { DATABASE_POOL_SIZE, ENV } from './tokens.ts';

/**
 * One Prisma client per process. Use `prisma.client` for queries and
 * `prisma.client.$transaction(...)` / `$queryRaw` for row locks and balance updates.
 */
@Injectable()
export class PrismaService implements OnApplicationShutdown {
  readonly client: PrismaClient;

  /** Nothing provides `poolSize` in the application; tests set it (`test/single-connection.ts`). */
  constructor(
    @Inject(ENV) env: Env,
    @Optional() @Inject(DATABASE_POOL_SIZE) poolSize?: number,
  ) {
    this.client = createPrismaClient({
      connectionString: env.DATABASE_URL,
      ...(poolSize === undefined ? {} : { max: poolSize }),
    });
  }

  /**
   * The last phase of a shutdown. While jobs, event handlers and requests still finish they need the
   * database, and a query that waits for a pool being closed never settles.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.client.$disconnect();
  }
}
