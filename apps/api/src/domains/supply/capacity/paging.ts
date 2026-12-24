import type { ApiPage, PageQuery } from '@muxai/contracts';

/** Newest first; the cursor is the last ID of the page before. */
export const paging = ({ cursor, limit }: PageQuery) => ({
  take: limit + 1,
  ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
});

export function toPage<R extends { id: string }, D>(
  rows: R[],
  limit: number,
  map: (row: R) => D,
): ApiPage<D> {
  const page = rows.slice(0, limit);
  return {
    data: page.map(map),
    nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}
