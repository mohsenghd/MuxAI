'use client';

import {
  supplyAccountEventSchema,
  linkSupplyCredentialSchema,
  supplyAccountSchema,
  supplyCredentialSchema,
  supplyPoolSchema,
  supplyTermSchema,
  type SupplyAccountDto,
  type SupplyAccountEventDto,
  type SupplyTermDto,
} from '@muxai/contracts';
import { Dialog, DialogContent, formatCalendarDate, formatDateTime, formatUsd, formatInteger, formatList, Ltr, Tabs, TabsContent, TabsList, TabsTrigger } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { z } from 'zod';
import { ActionDialog, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { PagedTable, QueryTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { CheckStatus } from './check-status.tsx';
import { AccountActions } from './account-actions.tsx';
import { PlanningRateNotice } from './planning-rate-link.tsx';
import { analyticsTabs } from './account-drawer-tabs.ts';
import { AccountQuotaAdmin } from './quota-admin.tsx';
import { BASE, Facts, Gate, options, seg, SupplyStatus, SyntheticBadge, useAdminModels, useValueLabel, useWorkspaces } from './shared.tsx';
import { ServicePanel } from './service-panel.tsx';
import { ThreeWay } from './three-way.tsx';
import { offersTakeOver, TakeOverStep } from './take-over.tsx';

function Overview({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.accounts');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const locale = useUiLocale();
  const models = useAdminModels();
  const names = a.supportedModelIds?.map((id) => models.data?.find((m) => m.id === id)?.displayName ?? id);
  return (
    <div className="grid gap-4">
      <span>
        <SyntheticBadge providerId={a.providerId} />
      </span>
      <Facts
        rows={[
          [t('id'), <Ltr key="id" className="break-all">{a.id}</Ltr>],
          [t('supplier'), <bdi key="s">{a.supplierName}</bdi>],
          [t('agreement'), <span key="a" className="flex flex-wrap gap-2"><bdi>{a.agreementName}</bdi><SupplyStatus value={a.agreementStatus} /></span>],
          [t('plan'), a.planName && <bdi>{a.planName}</bdi>],
          [t('supplyType'), label(a.supplyType)],
          [t('supplierReference'), a.supplierAccountReference && <Ltr>{a.supplierAccountReference}</Ltr>],
          [t('email'), a.maskedEmail && <Ltr>{a.maskedEmail}</Ltr>],
          [t('models'), names ? <bdi>{formatList(names, locale)}</bdi> : t('allModels')],
          [t('maxConcurrency'), a.maxConcurrency === null ? tc('unlimited') : formatInteger(a.maxConcurrency, locale)],
          [t('autoRenewal'), a.autoRenewal ? tc('yes') : tc('no')],
          [t('renewalDate'), a.renewalDate && formatCalendarDate(a.renewalDate, locale)],
          [t('warningDays'), a.warningDays === null ? t('generalSetting') : formatList(a.warningDays.map((d) => formatInteger(d, locale)), locale) || tc('none')],
          [tc('notes'), a.notes],
        ]}
      />
      <PlanningRateNotice account={a} />
      <AccountActions account={a} />
    </div>
  );
}

function Connection({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.connection');
  const te = useTranslations('supply-connections.attest');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const locale = useUiLocale();
  const credential = useQuery({
    queryKey: ['admin', 'supply', 'credential', a.id],
    queryFn: () => apiData(`${BASE}/accounts/${seg(a.id)}/credential`, supplyCredentialSchema.nullable()),
  });
  return (
    <div className="grid gap-4">
      <p className="rounded-md bg-surface-muted px-3 py-2 text-sm">{t('notAuthorization')}</p>
      <CredentialMoves account={a} />
      <Facts
        rows={[
          [t('check'), <CheckStatus key="cs" check={a.lastCheck} attestation={a.attestation} />],
          ...(a.attestation
            ? ([
                [te('evidence'), te(a.attestation.evidence)],
                [te('reference'), <bdi key="er">{a.attestation.reference}</bdi>],
              ] satisfies [string, ReactNode][])
            : []),
          [t('lastCheck'), a.lastVerifiedAt ? formatDateTime(a.lastVerifiedAt, locale) : t('never')],
          [t('result'), a.lastVerificationOk === null || a.lastCheck?.status === 'VERIFICATION_PENDING' ? t('never') : a.lastVerificationOk ? t('ok') : t('failed')],
          [t('quotaSync'), a.lastQuotaSyncAt ? formatDateTime(a.lastQuotaSyncAt, locale) : t('never')],
          [t('routing'), a.routingEnabled ? tc('enabled') : tc('disabled')],
          [t('address'), a.providerOrigin && <Ltr key="o" className="break-all">{a.providerOrigin}</Ltr>],
        ]}
      />
      <QueryState query={credential}>
        {(c) =>
          c ? (
            <Facts
              rows={[
                [t('credentialKind'), label(c.kind)],
                [t('last4'), c.last4 && <Ltr>{`•••• ${c.last4}`}</Ltr>],
                [t('updated'), formatDateTime(c.updatedAt, locale)],
              ]}
            />
          ) : (
            <p className="text-fg-muted">{t('noCredential')}</p>
          )
        }
      </QueryState>
    </div>
  );
}

/** Moving the key of an archived subscription here, or removing this one's. One key, one subscription. */
function CredentialMoves({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.connection');
  const archived = useQuery({
    queryKey: ['admin', 'supply', 'archived-options', a.agreementId, a.providerId],
    queryFn: async () =>
      (await apiPage(`${BASE}/accounts`, supplyAccountSchema, { limit: 100, includeArchived: 'true', agreementId: a.agreementId, providerId: a.providerId })).data,
  });
  const url = `${BASE}/accounts/${seg(a.id)}/credential`;
  const sources = (archived.data ?? []).filter((o) => o.id !== a.id && o.archivedAt !== null && o.credentialId);
  return (
    <div className="grid gap-2">
      <Gate actions={a.allowedActions} action="set_credential" label={t('link')}>
        <div className="flex flex-wrap items-center gap-2">
          {sources.length > 0 ? (
            <ActionDialog
              testId="credential-link"
              trigger={t('link')}
              triggerProps={{ size: 'sm', variant: 'secondary' }}
              title={t('link')}
              description={t('linkBody')}
              fields={[{ name: 'credentialId', label: t('linkFrom'), type: 'select', options: options(sources, (o) => o.credentialId!, (o) => o.displayName) }]}
              initial={{ credentialId: sources[0]!.credentialId! }}
              toBody={(v) => ({ credentialId: text(v, 'credentialId'), expectedOrigin: a.providerOrigin })}
              schema={linkSupplyCredentialSchema}
              submit={(body) => apiData(`${url}/link`, supplyCredentialSchema, { method: 'POST', body })}
              recover={(error, body, close) =>
                offersTakeOver(error) ? <TakeOverStep refusal={error} body={body as object} url={`${url}/link`} method="POST" close={close} /> : null
              }
              submitLabel={t('link')}
            />
          ) : (
            <span className="text-xs text-fg-muted">{t('nothingToLink')}</span>
          )}
          {a.credentialId && (
            <ConfirmButton
              testId="credential-unlink"
              label={t('unlink')}
              title={t('unlink')}
              description={t('unlinkBody')}
              action={() => apiData(url, supplyAccountSchema, { method: 'DELETE' })}
            />
          )}
        </div>
      </Gate>
    </div>
  );
}

function Terms({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.terms');
  const locale = useUiLocale();
  const query = useQuery({
    queryKey: ['admin', 'supply', 'terms', a.id],
    queryFn: () => apiData(`${BASE}/accounts/${seg(a.id)}/terms`, z.array(supplyTermSchema)),
  });
  return (
    <QueryTable<SupplyTermDto>
      label={t('history')}
      query={query}
      empty={t('empty')}
      rowKey={(r) => r.id}
      columns={[
        { header: t('kind'), cell: (r) => (r.sequence === 1 ? t('purchase') : t('renewal')) },
        { header: t('period'), cell: (r) => `${formatDateTime(r.startsAt, locale)} – ${formatDateTime(r.endsAt, locale)}` },
        { header: t('price'), cell: (r) => <Ltr>{`${r.price} ${r.currency}`}</Ltr> },
        { header: t('landed'), cell: (r) => <Ltr>{formatUsd(r.landedCost, locale)}</Ltr> },
        { header: t('currentLanded'), cell: (r) => (r.currentLandedCost === null ? '—' : <Ltr>{formatUsd(r.currentLandedCost, locale)}</Ltr>) },
        { header: t('purchasedAt'), cell: (r) => formatDateTime(r.purchasedAt, locale) },
        { header: t('reference'), cell: (r) => (r.reference ? <Ltr>{r.reference}</Ltr> : '—') },
      ]}
    />
  );
}

function Workspaces({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.assigned');
  const locale = useUiLocale();
  const workspaces = useWorkspaces();
  const pools = useQuery({ queryKey: ['admin', 'supply', 'pool-options'], queryFn: async () => (await apiPage(`${BASE}/pools`, supplyPoolSchema, { limit: 100 })).data });
  const name = (id: string) => workspaces.data?.find((w) => w.id === id)?.name ?? id;
  return (
    <div className="grid gap-4">
      <Facts rows={[[t('dedicated'), a.dedicatedWorkspaceId ? <bdi>{name(a.dedicatedWorkspaceId)}</bdi> : t('notDedicated')]]} />
      <h3 className="font-medium">{t('pools')}</h3>
      <QueryState query={pools}>
        {(rows) => {
          const mine = rows.filter((p) => a.poolIds.includes(p.id));
          return mine.length === 0 ? (
            <p className="text-fg-muted">{t('noPools')}</p>
          ) : (
            <ul className="grid gap-2">
              {mine.map((p) => (
                <li key={p.id}>
                  <bdi className="font-medium">{p.name}</bdi>
                  <p className="text-sm text-fg-muted">
                    {p.authorizedWorkspaceIds === null ? t('anyWorkspace') : <bdi>{formatList(p.authorizedWorkspaceIds.map(name), locale) || t('noWorkspace')}</bdi>}
                  </p>
                </li>
              ))}
            </ul>
          );
        }}
      </QueryState>
    </div>
  );
}

function Events({ account: a }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.events');
  const label = useValueLabel();
  const locale = useUiLocale();
  return (
    <PagedTable<SupplyAccountEventDto>
      label={t('title')}
      queryKey={['admin', 'supply', 'events', a.id]}
      fetchPage={(cursor) => apiPage(`${BASE}/accounts/${seg(a.id)}/events`, supplyAccountEventSchema, { cursor })}
      empty={t('empty')}
      rowKey={(e) => e.id}
      columns={[
        { header: t('when'), cell: (e) => formatDateTime(e.occurredAt, locale) },
        { header: t('change'), cell: (e) => (e.fromState ? `${label(e.fromState)} → ${label(e.toState)}` : t('created', { state: label(e.toState) })) },
        { header: t('cause'), cell: (e) => (t.has(`causes.${e.causeKind}`) ? t(`causes.${e.causeKind}`) : <Ltr>{e.causeKind}</Ltr>) },
        // What the system wrote is a code with a sentence; what an operator typed stays as typed.
        { header: t('reason'), cell: (e) => (/^[a-z_]+$/.test(e.reason) && t.has(`reasons.${e.reason}`) ? t(`reasons.${e.reason}`) : <bdi>{e.reason}</bdi>) },
      ]}
    />
  );
}

function Body({ account }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.drawer');
  const locale = useUiLocale();
  const own = [
    { id: 'overview', label: t('overview'), content: <Overview account={account} /> },
    ...analyticsTabs.map(({ id, Label, Content }) => ({ id, label: <Label />, content: <Content account={account} /> })),
    { id: 'service', label: t('service'), content: <ServicePanel account={account} /> },
    { id: 'reconciliation', label: t('reconciliation'), content: <ThreeWay account={account} /> },
    { id: 'connection', label: t('connection'), content: <Connection account={account} /> },
    { id: 'quota', label: t('quota'), content: <AccountQuotaAdmin account={account} /> },
    { id: 'renewals', label: t('renewals'), content: <Terms account={account} /> },
    { id: 'workspaces', label: t('workspaces'), content: <Workspaces account={account} /> },
    { id: 'events', label: t('events'), content: <Events account={account} /> },
  ];
  return (
    <Tabs defaultValue="overview" dir={locale === 'fa' ? 'rtl' : 'ltr'} className="grid grid-cols-1 gap-4">
      <TabsList aria-label={t('tabs')}>
        {own.map((tab) => (
          <TabsTrigger key={tab.id} value={tab.id}>
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {own.map((tab) => (
        <TabsContent key={tab.id} value={tab.id} className="min-w-0">
          {tab.content}
        </TabsContent>
      ))}
    </Tabs>
  );
}

/** Side panel for one supplier subscription. The `AccountDetailDrawer` slot of the inventory. */
export function AccountDetailDrawer({ accountId, onClose }: { accountId: string | null; onClose: () => void }) {
  const t = useTranslations('common');
  return (
    <Dialog open={accountId !== null} onOpenChange={(open) => !open && onClose()}>
      {accountId !== null && <Panel key={accountId} accountId={accountId} closeLabel={t('close')} />}
    </Dialog>
  );
}

function Panel({ accountId, closeLabel }: { accountId: string; closeLabel: string }) {
  const query = useQuery({
    queryKey: ['admin', 'supply', 'account', accountId],
    queryFn: () => apiData(`${BASE}/accounts/${seg(accountId)}`, supplyAccountSchema),
  });
  const t = useTranslations('supply.drawer');
  return (
    <DialogContent
      title={query.data ? <bdi>{query.data.displayName}</bdi> : t('title')}
      description={query.data ? <SupplyStatus value={query.data.state} /> : undefined}
      closeLabel={closeLabel}
      className="start-auto end-0 top-0 h-dvh max-h-dvh max-w-3xl translate-y-0 rounded-none ltr:translate-x-0 rtl:translate-x-0 max-sm:w-full sm:w-[90vw]"
    >
      <QueryState query={query}>{(account) => <Body account={account} />}</QueryState>
    </DialogContent>
  );
}
