'use client';

import { supplyPoolSchema, supplyQuotaGroupSchema, type AccountQuotaDto, type QuotaWindowDto, type SupplyAccountDto } from '@muxai/contracts';
import { Card, CardBody, CardHeader, formatInteger, Ltr, Select, SkeletonRows } from '@muxai/ui';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { z } from 'zod';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { BASE, useAgreements } from '../supply/shared.tsx';
import { KEY, quotaQuery, SUMMARY_GROUPS, useAccounts, useSummary, useSyntheticAccounts, type SummaryGroup } from './data.ts';
import { shareBps } from './figures.ts';
import { BarList, RangePicker, SyntheticBadge, SyntheticNotice, Unavailable, useRange } from './marks.tsx';
import { QuotaTable } from './quota-table.tsx';

type Scope = 'account' | 'pool' | 'group' | 'agreement' | 'supplier' | 'model';
const SCOPES: Scope[] = ['account', 'pool', 'group', 'agreement', 'supplier', 'model'];

const usePools = () =>
  useQuery({ queryKey: [...KEY, 'pools'], queryFn: async () => (await apiPage(`${BASE}/pools`, supplyPoolSchema, { limit: 100 })).data });
const useQuotaGroups = () =>
  useQuery({ queryKey: [...KEY, 'groups'], queryFn: () => apiData(`${BASE}/quota-groups`, z.array(supplyQuotaGroupSchema)) });

/** Tokens the gateway recorded in the chosen range, per row of the grouping. */
export function ProcessedTokens({ groupBy, range }: { groupBy: SummaryGroup; range: ReturnType<typeof useRange> }) {
  const t = useTranslations('supply-analytics.usage');
  const tl = useTranslations('supply-analytics.lines');
  const locale = useUiLocale();
  const synthetic = useSyntheticAccounts();
  const query = useSummary(groupBy, range.interval);
  if (!range.interval) return null;
  return (
    <QueryState query={query}>
      {(summary) => {
        const rows = summary.rows.filter((r) => r.consumedTokens !== '0');
        const max = rows.reduce((m, r) => (BigInt(r.consumedTokens) > m ? BigInt(r.consumedTokens) : m), 0n);
        return (
          <div className="grid gap-3">
            <p className="text-sm">
              {t('total')} <Ltr className="font-semibold">{formatInteger(summary.totals.consumedTokens, locale)}</Ltr>
            </p>
            {rows.length === 0 ? (
              <p className="text-fg-muted">{t('noActivity')}</p>
            ) : (
              <BarList
                label={t('tokensTitle')}
                items={rows.map((r) => ({
                  key: `${r.line}:${r.key}`,
                  name: (
                    <>
                      <bdi>{r.line === 'GROUP' ? (r.label ?? r.key) : tl(r.line)}</bdi>{' '}
                      {groupBy === 'account' && r.key && synthetic.has(r.key) && <SyntheticBadge />}
                    </>
                  ),
                  share: shareBps(r.consumedTokens, max),
                  value: formatInteger(r.consumedTokens, locale),
                }))}
              />
            )}
            <p className="text-xs text-fg-muted">{t('tokensSource')}</p>
          </div>
        );
      }}
    </QueryState>
  );
}

/** Current quota windows of the chosen accounts. A shared window is listed once. */
export function QuotaWindows({ accounts }: { accounts: SupplyAccountDto[] }) {
  const t = useTranslations('supply-analytics.quota');
  const locale = useUiLocale();
  const agreements = useAgreements();
  const groups = useQuotaGroups();
  const synthetic = useSyntheticAccounts();
  const results = useQueries({ queries: accounts.map((a) => quotaQuery(a.id)) });

  if (accounts.length === 0) return <p className="text-fg-muted">{t('noAccounts')}</p>;
  if (results.some((r) => r.isPending)) return <SkeletonRows label={t('loading')} />;

  const windows = new Map<string, QuotaWindowDto>();
  const unread: SupplyAccountDto[] = [];
  const undefinedQuota: SupplyAccountDto[] = [];
  let inFlight = 0;
  results.forEach((result, i) => {
    const data: AccountQuotaDto | undefined = result.data;
    if (!data) return void unread.push(accounts[i]!);
    inFlight += data.inFlight;
    if (data.windows.length === 0) undefinedQuota.push(accounts[i]!);
    for (const w of data.windows) windows.set(w.definitionId, w);
  });
  const names = (list: SupplyAccountDto[]) => list.map((a) => a.displayName).join(', ');
  const owner = (w: QuotaWindowDto) => {
    const name =
      w.scope === 'ACCOUNT'
        ? accounts.find((a) => a.id === w.scopeId)?.displayName
        : w.scope === 'AGREEMENT'
          ? agreements.data?.find((a) => a.id === w.scopeId)?.name
          : groups.data?.find((g) => g.id === w.scopeId)?.name;
    return (
      <span>
        <bdi>{name ?? w.scopeId}</bdi>
        <span className="block text-xs text-fg-muted">{t(`scopes.${w.scope}`)}</span>
        {w.scope === 'ACCOUNT' && synthetic.has(w.scopeId) && <SyntheticBadge />}
      </span>
    );
  };
  return (
    <div className="grid gap-3">
      {unread.length === 0 && <p className="text-sm">{t('inFlight', { count: formatInteger(inFlight, locale) })}</p>}
      {unread.length > 0 && <p role="alert" className="text-sm font-medium">{t('unread', { names: names(unread) })}</p>}
      {undefinedQuota.length > 0 && <p className="text-sm">{t('undefined', { names: names(undefinedQuota) })}</p>}
      {(windows.size > 0 || unread.length === 0) && <QuotaTable windows={[...windows.values()]} owner={owner} />}
    </div>
  );
}

function Windows({ scope }: { scope: 'account' | 'pool' | 'group' | 'agreement' }) {
  const t = useTranslations('supply-analytics.usage');
  const pools = usePools();
  const groups = useQuotaGroups();
  const agreements = useAgreements();
  const [picked, setPicked] = useState('');
  const options =
    scope === 'pool' ? pools.data : scope === 'group' ? groups.data : scope === 'agreement' ? agreements.data : undefined;
  const filterKey = { account: '', pool: 'poolId', group: 'quotaGroupId', agreement: 'agreementId' }[scope];
  const id = picked && options?.some((o) => o.id === picked) ? picked : (options?.[0]?.id ?? '');
  const accounts = useAccounts(filterKey && id ? { [filterKey]: id } : {});
  if (scope !== 'account' && options?.length === 0) return <p className="text-fg-muted">{t(`none.${scope}`)}</p>;
  return (
    <div className="grid gap-3">
      {scope !== 'account' && (
        <label className="grid max-w-sm gap-1 text-sm">
          {t(`scopes.${scope}`)}
          <Select value={id} onChange={(e) => setPicked(e.target.value)}>
            {options?.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </Select>
        </label>
      )}
      {scope !== 'account' && !id ? null : (
        <QueryState query={accounts}>
          {({ rows, more }) => (
            <>
              {more && <p className="text-sm">{t('truncated')}</p>}
              <QuotaWindows accounts={rows} />
            </>
          )}
        </QueryState>
      )}
    </div>
  );
}

function Usage() {
  const t = useTranslations('supply-analytics.usage');
  const range = useRange('1h');
  const [scope, setScope] = useState<Scope>('account');
  const synthetic = useSyntheticAccounts();
  const groupBy = SUMMARY_GROUPS.find((g) => g === scope);
  return (
    <div className="grid gap-4">
      <PageHeader title={t('title')} description={t('subtitle')} />
      <SyntheticNotice show={synthetic.size > 0} />
      <label className="grid max-w-sm gap-1 text-sm">
        {t('viewBy')}
        <Select value={scope} onChange={(e) => setScope(e.target.value as Scope)}>
          {SCOPES.map((s) => (
            <option key={s} value={s}>
              {t(`scopes.${s}`)}
            </option>
          ))}
        </Select>
      </label>
      <Card>
        <CardHeader title={t('tokensTitle')} description={t('tokensHint')} />
        <CardBody className="grid gap-3">
          <RangePicker state={range} />
          {groupBy ? <ProcessedTokens groupBy={groupBy} range={range} /> : <Unavailable title={t('tokensTitle')} body={t('noGroupTotals')} />}
        </CardBody>
      </Card>
      {scope !== 'supplier' && scope !== 'model' && (
        <Card>
          <CardHeader title={t('windowsTitle')} description={t('windowsHint')} />
          <CardBody>
            <Windows key={scope} scope={scope} />
          </CardBody>
        </Card>
      )}
      <Unavailable title={t('requestsTitle')} body={t('requestsBody')} />
    </div>
  );
}

export function UsageScreen() {
  return (
    <RequireOperator>
      <Usage />
    </RequireOperator>
  );
}
