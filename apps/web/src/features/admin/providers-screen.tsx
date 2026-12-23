'use client';

import {
  confirmBalanceSchema,
  createCreditPurchaseSchema,
  createProviderSchema,
  providerCheckDtoSchema,
  providerCreditEntryDtoSchema,
  providerDtoSchema,
  providerKindDtoSchema,
  setCredentialsSchema,
  updateProviderSchema,
  type ProviderCreditEntryDto,
  type ProviderDto,
} from '@muxai/contracts';
import { buttonVariants, Card, CardHeader, formatDate, formatDateTime, formatInteger, formatUsd, Ltr, toast } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, digits, isoOrNull, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { PagedTable, QueryTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Stats } from '@/components/stat';
import { Status } from '@/components/status';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

const BASE = '/api/admin/providers';

function useKinds() {
  return useQuery({
    queryKey: ['admin', 'provider-kinds'],
    queryFn: () => apiData('/api/admin/provider-kinds', z.array(providerKindDtoSchema)),
  });
}

function Providers() {
  const t = useTranslations('admin.providers');
  const locale = useUiLocale();
  const kinds = useKinds();
  const providers = useQuery({
    queryKey: ['admin', 'providers'],
    queryFn: () => apiData(BASE, z.array(providerDtoSchema)),
  });
  const connectable = (kinds.data ?? []).filter((k) => k.availability !== 'planned');
  const planned = (kinds.data ?? []).filter((k) => k.availability === 'planned');

  return (
    <>
      <PageHeader
        title={t('title')}
        description={t('subtitle')}
        actions={
          <ActionDialog
            testId="add-provider"
            trigger={t('add')}
            triggerProps={{ disabled: connectable.length === 0 }}
            title={t('add')}
            description={t('addHint')}
            submitLabel={t('save')}
            success={t('saved')}
            initial={{ kind: connectable[0]?.kind ?? '' }}
            fields={[
              { name: 'kind', label: t('kind'), type: 'select', options: connectable.map((k) => ({ value: k.kind, label: k.label })) },
              { name: 'name', label: t('name') },
              {
                name: 'baseUrl',
                label: t('baseUrl'),
                ltr: true,
                hint: t('baseUrlHint', {
                  list: connectable.filter((k) => k.defaultBaseUrl).map((k) => `${k.label}: ${k.defaultBaseUrl}`).join(' · '),
                }),
              },
              { name: 'renewalDate', label: t('renewalDate'), type: 'date' },
              { name: 'lowBalanceThreshold', label: t('threshold'), type: 'money' },
            ]}
            toBody={(v) => ({
              kind: v.kind,
              name: text(v, 'name'),
              baseUrl: text(v, 'baseUrl') || connectable.find((k) => k.kind === v.kind)?.defaultBaseUrl || '',
              renewalDate: text(v, 'renewalDate') || null,
              lowBalanceThreshold: digits(v, 'lowBalanceThreshold') || null,
            })}
            schema={createProviderSchema}
            submit={(body) => apiData(BASE, providerDtoSchema, { method: 'POST', body })}
          />
        }
      />
      <Card>
        <QueryTable
          query={providers}
          label={t('title')}
          empty={t('empty')}
          emptyBody={t('emptyBody')}
          rowKey={(p) => p.id}
          columns={[
            {
              header: t('name'),
              cell: (p) => (
                <>
                  <span className="font-medium">{p.name}</span>
                  <Ltr className="block text-xs break-all text-fg-muted">{p.baseUrl}</Ltr>
                </>
              ),
            },
            { header: t('status'), cell: (p) => <Status value={p.status} /> },
            { header: t('credentials'), cell: (p) => (p.credentials.configured ? t('configured') : t('notConfigured')) },
            {
              header: t('estimatedBalance'),
              cell: (p) =>
                p.balance.estimated === null ? (
                  t('noBalance')
                ) : (
                  <>
                    <bdi>{formatUsd(p.balance.estimated, locale)}</bdi>
                    {p.balance.low && <span className="block text-xs text-danger">{t('low')}</span>}
                  </>
                ),
            },
            { header: t('routes'), cell: (p) => formatInteger(p.routeCount, locale) },
          ]}
          actions={(p) => (
            <Link href={`/admin/providers/${p.id}`} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
              {t('manage')}
            </Link>
          )}
        />
      </Card>
      {connectable.some((k) => k.verification === 'unverified') && (
        <p className="mt-3 rounded-md bg-warning-soft px-3 py-2 text-xs text-warning">
          {t('unverified', { list: connectable.filter((k) => k.verification === 'unverified').map((k) => k.label).join(', ') })}
        </p>
      )}
      {planned.length > 0 && (
        <p className="mt-3 text-xs text-fg-muted">{t('planned', { list: planned.map((k) => k.label).join(', ') })}</p>
      )}
    </>
  );
}

function CheckButton({ provider }: { provider: ProviderDto }) {
  const t = useTranslations('admin.providers');
  return (
    <ConfirmButton
      label={t('check')}
      title={t('check')}
      description={t('checkBody')}
      danger={false}
      action={async () => {
        const result = await apiData(`${BASE}/${provider.id}/check`, providerCheckDtoSchema, { method: 'POST' });
        const detail = t(result.ok ? 'checkOk' : 'checkFailed', { detail: result.detail ?? '' });
        if (result.ok) toast.success(detail);
        else toast.error(detail);
      }}
    />
  );
}

function Provider({ id }: { id: string }) {
  const t = useTranslations('admin.providers');
  const locale = useUiLocale();
  const kinds = useKinds();
  const path = `${BASE}/${encodeURIComponent(id)}`;
  const provider = useQuery({ queryKey: ['admin', 'providers', id], queryFn: () => apiData(path, providerDtoSchema) });
  const money = (value: string | null) => (value === null ? t('noBalance') : <bdi>{formatUsd(value, locale)}</bdi>);

  return (
    <>
      <Link href="/admin/providers" className={buttonVariants({ variant: 'ghost' })}>
        {t('back')}
      </Link>
      <QueryState query={provider} rows={8}>
        {(p) => {
          const kind = kinds.data?.find((k) => k.kind === p.kind);
          const fields = kind?.credentialFields ?? [];
          return (
            <>
              <PageHeader
                title={p.name}
                description={p.baseUrl}
                actions={
                  <div className="flex flex-wrap items-center gap-2">
                    <Status value={p.status} />
                    <ConfirmButton
                      label={p.enabled ? t('disable') : t('enable')}
                      title={p.enabled ? t('disable') : t('enable')}
                      description={p.enabled ? t('disableBody') : t('enableBody')}
                      danger={p.enabled}
                      success={t('saved')}
                      action={() => apiData(path, providerDtoSchema, { method: 'PATCH', body: { enabled: !p.enabled } })}
                    />
                    <CheckButton provider={p} />
                    <ActionDialog
                      trigger={t('edit')}
                      triggerProps={{ size: 'sm', variant: 'secondary' }}
                      title={t('edit')}
                      description={t('editHint')}
                      submitLabel={t('save')}
                      success={t('saved')}
                      initial={{
                        name: p.name,
                        baseUrl: p.baseUrl,
                        renewalDate: p.renewalDate ?? '',
                        lowBalanceThreshold: p.balance.lowBalanceThreshold ?? '',
                      }}
                      fields={[
                        { name: 'name', label: t('name') },
                        { name: 'baseUrl', label: t('baseUrl'), ltr: true },
                        { name: 'renewalDate', label: t('renewalDate'), type: 'date' },
                        { name: 'lowBalanceThreshold', label: t('threshold'), type: 'money' },
                      ]}
                      toBody={(v) => ({
                        name: text(v, 'name'),
                        baseUrl: text(v, 'baseUrl'),
                        renewalDate: text(v, 'renewalDate') || null,
                        lowBalanceThreshold: digits(v, 'lowBalanceThreshold') || null,
                      })}
                      schema={updateProviderSchema}
                      submit={(body) => apiData(path, providerDtoSchema, { method: 'PATCH', body })}
                    />
                  </div>
                }
              />
              {kind?.verification === 'unverified' && (
                <p className="mb-3 rounded-md bg-warning-soft px-3 py-2 text-xs text-warning">{t('unverified', { list: kind.label })}</p>
              )}
              <Stats
                items={[
                  [t('estimatedBalance'), money(p.balance.estimated)],
                  [t('confirmedBalance'), money(p.balance.confirmed)],
                  [t('lastCheck'), p.health.checkedAt ? formatDateTime(p.health.checkedAt, locale) : t('never')],
                  [t('renewalDate'), p.renewalDate ? formatDate(`${p.renewalDate}T12:00:00Z`, locale) : '—'],
                ]}
              />
              {p.balance.unmeteredAttempts > 0 && (
                <p className="text-xs text-warning">{t('unmetered', { count: p.balance.unmeteredAttempts })}</p>
              )}
              {p.health.detail && (
                <p className="text-xs text-fg-muted">
                  <Ltr>{p.health.detail}</Ltr>
                </p>
              )}
              <Card>
                <CardHeader
                  title={t('credentials')}
                  description={t('credentialsHint')}
                  actions={
                    <div className="flex flex-wrap gap-2">
                      <ActionDialog
                        testId="set-credentials"
            trigger={t('setCredentials')}
                        triggerProps={{ size: 'sm', variant: 'secondary', disabled: fields.length === 0 }}
                        title={t('setCredentials')}
                        description={t('setCredentialsHint')}
                        submitLabel={t('save')}
                        success={t('saved')}
                        fields={fields.map((f) => ({ name: f.name, label: f.label, type: 'password' as const }))}
                        toBody={(v) => ({
                          credentials: Object.fromEntries(
                            fields.map((f) => [f.name, text(v, f.name)]).filter(([, value]) => value !== ''),
                          ),
                        })}
                        schema={setCredentialsSchema}
                        submit={(body) => apiData(`${path}/credentials`, providerDtoSchema, { method: 'PUT', body })}
                      />
                      {p.credentials.configured && (
                        <ConfirmButton
                          label={t('removeCredentials')}
                          title={t('removeCredentials')}
                          description={t('removeCredentialsBody')}
                          success={t('saved')}
                          action={() => apiData(`${path}/credentials`, providerDtoSchema, { method: 'DELETE' })}
                        />
                      )}
                    </div>
                  }
                />
                <dl className="grid gap-1 p-4">
                  <div>
                    <dt className="sr-only">{t('status')}</dt>
                    <dd>{p.credentials.configured ? t('configured') : t('notConfigured')}</dd>
                  </div>
                  {Object.entries(p.credentials.hints).map(([name, hint]) => (
                    <div key={name} className="flex flex-wrap gap-2 text-xs text-fg-muted">
                      <dt>
                        <Ltr>{name}</Ltr>
                      </dt>
                      <dd>{hint ? <Ltr>…{hint}</Ltr> : t('hidden')}</dd>
                    </div>
                  ))}
                </dl>
              </Card>
              <Card>
                <CardHeader
                  title={t('creditHistory')}
                  actions={
                    <div className="flex flex-wrap gap-2">
                      <ActionDialog
                        trigger={t('addPurchase')}
                        triggerProps={{ size: 'sm', variant: 'secondary' }}
                        title={t('addPurchase')}
                        description={t('addPurchaseHint')}
                        submitLabel={t('record')}
                        success={t('saved')}
                        fields={[
                          { name: 'amount', label: t('amountUsd'), type: 'money' },
                          { name: 'fees', label: t('feesUsd'), type: 'money' },
                          { name: 'reference', label: t('reference'), ltr: true },
                          { name: 'note', label: t('note') },
                          { name: 'occurredAt', label: t('occurredAt'), type: 'datetime-local' },
                        ]}
                        toBody={(v) => ({
                          amount: digits(v, 'amount'),
                          fees: digits(v, 'fees') || '0',
                          reference: text(v, 'reference') || null,
                          note: text(v, 'note') || null,
                          occurredAt: isoOrNull(v, 'occurredAt') ?? undefined,
                        })}
                        schema={createCreditPurchaseSchema}
                        submit={(body) => apiData(`${path}/credit-purchases`, providerDtoSchema, { method: 'POST', body })}
                      />
                      <ActionDialog
                        trigger={t('confirmBalance')}
                        triggerProps={{ size: 'sm', variant: 'secondary' }}
                        title={t('confirmBalance')}
                        description={t('confirmBalanceHint')}
                        submitLabel={t('record')}
                        success={t('saved')}
                        fields={[
                          { name: 'amount', label: t('amountUsd'), type: 'money' },
                          { name: 'note', label: t('note') },
                        ]}
                        toBody={(v) => ({ amount: digits(v, 'amount'), note: text(v, 'note') || null })}
                        schema={confirmBalanceSchema}
                        submit={(body) => apiData(`${path}/confirmed-balances`, providerDtoSchema, { method: 'POST', body })}
                      />
                    </div>
                  }
                />
                <PagedTable<ProviderCreditEntryDto>
                  label={t('creditHistory')}
                  queryKey={['admin', 'providers', id, 'entries']}
                  fetchPage={(cursor) => apiPage(`${path}/credit-entries`, providerCreditEntryDtoSchema, { cursor })}
                  rowKey={(e) => e.id}
                  empty={t('noEntries')}
                  columns={[
                    { header: t('occurredAt'), cell: (e) => formatDateTime(e.occurredAt, locale) },
                    { header: t('entryType'), cell: (e) => t(`entry.${e.type}`) },
                    { header: t('amountUsd'), cell: (e) => <bdi>{formatUsd(e.amount, locale)}</bdi> },
                    { header: t('feesUsd'), cell: (e) => (e.fees === null ? '—' : <bdi>{formatUsd(e.fees, locale)}</bdi>) },
                    { header: t('note'), cell: (e) => [e.reference, e.note].filter(Boolean).join(' · ') || '—' },
                  ]}
                />
              </Card>
            </>
          );
        }}
      </QueryState>
    </>
  );
}

export function ProvidersScreen() {
  return (
    <RequireOperator>
      <Providers />
    </RequireOperator>
  );
}

export function ProviderScreen({ id }: { id: string }) {
  return (
    <RequireOperator>
      <Provider id={id} />
    </RequireOperator>
  );
}
