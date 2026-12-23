'use client';

import type { ApiPage } from '@muxai/contracts';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ApiError, setCsrfToken } from './client.ts';
import { api } from './endpoints.ts';

export const ME_KEY = ['me'] as const;

export function useMe() {
  return useQuery({
    queryKey: ME_KEY,
    queryFn: async () => {
      const me = await api.me();
      setCsrfToken(me.csrfToken);
      return me;
    },
    staleTime: 60_000,
  });
}

export function useActiveWorkspace() {
  const { data: me } = useMe();
  return me?.memberships.find((m) => m.workspaceId === me.activeWorkspaceId) ?? null;
}

/** Cursor-paginated list flattened to rows. */
export function usePagedList<T>(queryKey: readonly unknown[], fetchPage: (cursor?: string) => Promise<ApiPage<T>>) {
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  return { ...query, rows: query.data?.pages.flatMap((page) => page.data) };
}

export function isUnauthenticated(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

/** True when the server mails invitation and reset links instead of returning them. */
export function useMailsLinks(): boolean {
  return useQuery({ queryKey: ['meta'], queryFn: api.meta, retry: false }).data?.mail === 'smtp';
}
