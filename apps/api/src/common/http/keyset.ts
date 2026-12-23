// Keyset pagination, newest first, on a (timestamp, id) pair. The cursor only carries a position:
// scoping always comes from the query's own `where`.
import { AppError } from '@muxai/contracts';

type AfterClause<F extends string> = { [K in F]?: Date | { lt: Date } } & { id?: { lt: string } };

/** Prisma predicate for rows after the cursor in `[{ [field]: 'desc' }, { id: 'desc' }]` order. */
export function afterCursor<F extends string>(
  field: F,
  cursor: string | undefined,
): { OR?: AfterClause<F>[] } {
  if (cursor === undefined) return {};
  // Cursors come from the client: accept only what toPage() produces.
  const match = /^(\d{1,15})\|([\w-]{1,100})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!match) throw AppError.badRequest('VALIDATION_ERROR', 'Invalid cursor');
  const at = new Date(Number(match[1]));
  const id = match[2] as string;
  return {
    OR: [{ [field]: { lt: at } } as AfterClause<F>, { [field]: at, id: { lt: id } } as AfterClause<F>],
  };
}

/** Pass `limit + 1` rows; the extra one only tells whether another page exists. */
export function toPage<R extends { id: string }, T>(
  rows: R[],
  limit: number,
  timestamp: (row: R) => Date,
  map: (row: R) => T,
): { data: T[]; nextCursor: string | null } {
  const visible = rows.slice(0, limit);
  const last = visible.at(-1);
  return {
    data: visible.map(map),
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(`${timestamp(last).getTime()}|${last.id}`, 'utf8').toString('base64url')
        : null,
  };
}
