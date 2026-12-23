'use client';

import { EmptyState, LoadMore, Table, Td, Th } from '@muxai/ui';
import type { ApiPage } from '@muxai/contracts';
import { useTranslations } from 'next-intl';
import { Fragment, type ReactNode } from 'react';
import { usePagedList } from '@/lib/api/queries';
import { QueryState } from './page.tsx';

export interface Column<T> {
  header: string;
  cell: (row: T) => ReactNode;
}

export interface TableProps<T> {
  label: string;
  columns: Column<T>[];
  rowKey: (row: T) => string;
  /** Row actions; kept visible at every width. */
  actions?: (row: T) => ReactNode;
  empty: string;
  emptyBody?: string;
  testId?: string;
}

/** A table from `lg` up and one card per row below it, so actions never scroll out of reach. */
export function DataTable<T>({ label, columns, rows, rowKey, actions, empty, emptyBody, testId = 'data-table' }: TableProps<T> & { rows: T[] }) {
  const t = useTranslations('common');
  if (rows.length === 0) return <EmptyState title={empty} description={emptyBody} />;
  const [first, ...rest] = columns;
  return (
    <div data-testid={testId}>
      <div className="hidden lg:block">
        <Table label={label}>
          <thead>
            <tr>
              {columns.map((column) => (
                <Th key={column.header} className="px-3 whitespace-normal">{column.header}</Th>
              ))}
              {actions && (
                <Th className="sticky end-0 bg-surface px-3">
                  <span className="sr-only">{t('actions')}</span>
                </Th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={rowKey(row)}>
                {columns.map((column) => (
                  <Td key={column.header} className="px-3 whitespace-normal [&_bdi:not(.break-all)]:whitespace-nowrap">
                    {column.cell(row)}
                  </Td>
                ))}
                {actions && (
                  <Td className="sticky end-0 bg-surface px-3">
                    {/* One row of buttons on wide screens, except where a disabled action writes out its reason. */}
                    <div className="flex flex-wrap items-start justify-end gap-2 has-[[data-gated]]:min-w-56 xl:flex-nowrap xl:has-[[data-gated]]:flex-wrap">{actions(row)}</div>
                  </Td>
                )}
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      <ul className="divide-y divide-border lg:hidden" aria-label={label}>
        {rows.map((row) => (
          <li key={rowKey(row)} className="grid gap-2 p-4">
            <div className="font-medium break-words">{first!.cell(row)}</div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              {rest.map((column) => (
                <Fragment key={column.header}>
                  <dt className="text-fg-muted">{column.header}</dt>
                  <dd className="min-w-0 break-words">{column.cell(row)}</dd>
                </Fragment>
              ))}
            </dl>
            {actions && <div className="flex flex-wrap gap-2">{actions(row)}</div>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Plain list from a `{ data: T[] }` query. */
export function QueryTable<T>({
  query,
  ...table
}: TableProps<T> & { query: { data: T[] | undefined; error: unknown; refetch: () => unknown } }) {
  return <QueryState query={query}>{(rows) => <DataTable {...table} rows={rows} />}</QueryState>;
}

/** Cursor-paginated list with "load more". */
export function PagedTable<T>({
  queryKey,
  fetchPage,
  ...table
}: TableProps<T> & { queryKey: readonly unknown[]; fetchPage: (cursor?: string) => Promise<ApiPage<T>> }) {
  const t = useTranslations('common');
  const list = usePagedList(queryKey, fetchPage);
  return (
    <QueryState query={{ data: list.rows, error: list.error, refetch: list.refetch }}>
      {(rows) => (
        <>
          <DataTable {...table} rows={rows} />
          <LoadMore
            hasMore={list.hasNextPage}
            loading={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
            label={t('loadMore')}
          />
        </>
      )}
    </QueryState>
  );
}
