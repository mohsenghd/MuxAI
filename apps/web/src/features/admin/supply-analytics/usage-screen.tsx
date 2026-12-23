'use client';

import { type AccountQuotaDto, type QuotaWindowDto, type SupplyAccountDto } from '@muxai/contracts';
import { Card, CardBody, CardHeader, formatInteger, Select, SkeletonRows } from '@muxai/ui';
import { useQueries } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { useUiLocale } from '@/lib/locale';
import { useAgreements } from '../supply/shared.tsx';
import { quotaQuery, useAccounts, usePools, useQuotaGroups, useSyntheticAccounts } from './data.ts';
import { RangePicker, SyntheticBadge, SyntheticNotice, useRange } from './marks.tsx';
import { QuotaTable } from './quota-table.tsx';
import { UsageReport, type UsageGroup } from './usage-report.tsx';

const SCOPES: UsageGroup[] = ['account', 'pool', 'group', 'agreement', 'supplier', 'model'];

/** Current quota windows of the chosen accounts. A shared window is listed once. */
export function QuotaWindows({ accounts, cards }: { accounts: SupplyAccountDto[]; cards?: boolean }) {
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
        {/* The table keeps isolated text on one line; a long name has to wrap here. */}
        <bdi className="break-words whitespace-normal!">{name ?? w.scopeId}</bdi>
        <span className="block text-xs text-fg-muted">{t(`scopes.${w.scope}`)}</span>
        {w.scope === 'ACCOUNT' && synthetic.has(w.scopeId) && <SyntheticBadge />}
      </span>
    );
  };
  return (
    <div className="grid grid-cols-1 gap-3">
      {unread.length === 0 && <p className="text-sm">{t('inFlight', { count: formatInteger(inFlight, locale) })}</p>}
      {unread.length > 0 && <p role="alert" className="text-sm font-medium">{t('unread', { names: names(unread) })}</p>}
      {undefinedQuota.length > 0 && <p className="text-sm">{t('undefined', { names: names(undefinedQuota) })}</p>}
      {(windows.size > 0 || unread.length === 0) && <QuotaTable windows={[...windows.values()]} owner={owner} cards={cards} />}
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
    <div className="grid grid-cols-1 gap-3">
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
  const [scope, setScope] = useState<UsageGroup>('account');
  const synthetic = useSyntheticAccounts();
  return (
    <div className="grid grid-cols-1 gap-4">
      <PageHeader title={t('title')} description={t('subtitle')} />
      <SyntheticNotice show={synthetic.size > 0} />
      <label className="grid max-w-sm gap-1 text-sm">
        {t('viewBy')}
        <Select value={scope} onChange={(e) => setScope(e.target.value as UsageGroup)}>
          {SCOPES.map((s) => (
            <option key={s} value={s}>
              {t(`scopes.${s}`)}
            </option>
          ))}
        </Select>
      </label>
      <Card>
        <CardHeader title={t('tokensTitle')} description={t('tokensHint')} />
        <CardBody className="grid grid-cols-1 gap-3">
          <RangePicker state={range} />
          <UsageReport groupBy={scope} interval={range.interval} />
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
