import { Prisma, type PrismaClient } from '@muxai/database';

export type Tx = Prisma.TransactionClient;

/** Reservations under one contractual limit serialize on its row, so waiting is normal. */
export function inTransaction<T>(client: PrismaClient, work: (tx: Tx) => Promise<T>): Promise<T> {
  return client.$transaction(work, { maxWait: 15_000, timeout: 20_000 });
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
