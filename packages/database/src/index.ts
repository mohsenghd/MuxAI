// @muxai/database — Prisma client factory. Owner: ORION.
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/client.ts';

export * from './generated/client.ts';

export interface DatabaseOptions {
  connectionString: string;
  /** Maximum pool size. */
  max?: number;
}

/** Create a Prisma client on the node-postgres driver adapter. One per process. */
export function createPrismaClient(options: DatabaseOptions): PrismaClient {
  const adapter = new PrismaPg({ connectionString: options.connectionString, max: options.max ?? 20 });
  return new PrismaClient({ adapter });
}
