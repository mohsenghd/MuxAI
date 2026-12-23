// Transaction helpers shared by the billing services.
import { AppError } from '@muxai/contracts';
import { Prisma, type PrismaClient } from '@muxai/database';

export type Tx = Prisma.TransactionClient;

/** Balance changes serialize on wallet row locks, so waiting for a lock is normal under load. */
export function inTransaction<T>(client: PrismaClient, work: (tx: Tx) => Promise<T>): Promise<T> {
  return client.$transaction(work, { maxWait: 15_000, timeout: 20_000 });
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

// ---------- keyset pagination over (createdAt desc, id desc) ----------
interface CursorPosition {
  createdAt: Date;
  id: string;
}

function encodeCursor(row: CursorPosition): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString('base64url');
}

function decodeCursor(cursor: string): CursorPosition {
  const [iso, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const createdAt = new Date(iso ?? '');
  if (!id || Number.isNaN(createdAt.getTime())) {
    throw AppError.badRequest('INVALID_CURSOR', 'Invalid pagination cursor');
  }
  return { createdAt, id };
}

export const NEWEST_FIRST = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

/** Prisma `where` fragment selecting the rows after the cursor. */
export function afterCursor(cursor: string | undefined) {
  if (!cursor) return {};
  const { createdAt, id } = decodeCursor(cursor);
  return { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] };
}

/** Rows must have been fetched with `take: limit + 1`. */
export function toPage<R extends CursorPosition, D>(
  rows: R[],
  limit: number,
  map: (row: R) => D,
): { data: D[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    data: page.map(map),
    nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
  };
}
