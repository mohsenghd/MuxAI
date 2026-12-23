import { Prisma, type PrismaClient } from '@muxai/database';

export type Tx = Prisma.TransactionClient;
/** Reads work on the client and inside a transaction. */
export type Reader = PrismaClient | Tx;
