'use client';

import {
  accountQuotaSchema,
  supplyAccountEconomicsSchema,
  supplyAccountSchema,
  supplyEconomicsSummarySchema,
  type SupplyAccountDto,
} from '@muxai/contracts';
import { useQuery } from '@tanstack/react-query';
import { apiData, apiPage } from '@/lib/api/client';
import { BASE, seg, useProviders } from '../supply/shared.tsx';
import type { Interval } from './ranges.ts';

export const KEY = ['admin', 'supply', 'analytics'] as const;

export type SummaryGroup = 'supplier' | 'agreement' | 'pool' | 'account' | 'model';
export const SUMMARY_GROUPS: SummaryGroup[] = ['supplier', 'agreement', 'pool', 'account', 'model'];

export function useSummary(groupBy: SummaryGroup, interval: Interval | null) {
  return useQuery({
    queryKey: [...KEY, 'summary', groupBy, interval],
    queryFn: () => {
      const params = new URLSearchParams({ groupBy, ...interval! });
      return apiData(`${BASE}/economics/summary?${params}`, supplyEconomicsSummarySchema);
    },
    enabled: interval !== null,
    retry: false,
  });
}

export const quotaQuery = (accountId: string) => ({
  queryKey: ['admin', 'supply', 'quota', accountId],
  queryFn: () => apiData(`${BASE}/accounts/${seg(accountId)}/quota`, accountQuotaSchema),
  retry: false,
});

export function useAccountEconomics(accountId: string) {
  return useQuery({
    queryKey: [...KEY, 'economics', accountId],
    queryFn: () => apiData(`${BASE}/accounts/${seg(accountId)}/economics`, supplyAccountEconomicsSchema),
    retry: false,
  });
}

/** The first 100 accounts that match; `more` says that the list is incomplete. */
export function useAccounts(filter: Record<string, string> = {}) {
  return useQuery({
    queryKey: [...KEY, 'accounts', filter],
    queryFn: async () => {
      const page = await apiPage<SupplyAccountDto>(`${BASE}/accounts`, supplyAccountSchema, { ...filter, limit: 100 });
      return { rows: page.data, more: page.nextCursor !== null };
    },
  });
}

/**
 * IDs of accounts served by the synthetic supplier or a demo connection. Their figures are demo
 * figures and are labelled wherever they appear.
 */
export function useSyntheticAccounts(): ReadonlySet<string> {
  const accounts = useAccounts();
  const providers = useProviders();
  const demo = new Set(providers.data?.filter((p) => p.demo || p.kind === 'synthetic_subscription').map((p) => p.id));
  return new Set(accounts.data?.rows.filter((a) => demo.has(a.providerId)).map((a) => a.id));
}
