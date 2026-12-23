'use client';

import {
  adminInvitationRequestSchema,
  createCustomerRequestSchema,
  createdCustomerSchema,
  createdInvitationSchema,
  createTransferRequestSchema,
  resellerCreditDtoSchema,
  resellerCustomerDtoSchema,
  resellerCustomerUsageDtoSchema,
  transferDtoSchema,
  type ResellerCreditDto,
  type TransferDto,
} from '@muxai/contracts';
import { Card, CardBody, CardHeader, EmptyState, Field, formatDateTime, formatInteger, formatUsd, Ltr, Select } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Building2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';
import { z } from 'zod';
import { ActionDialog, money, text } from '@/components/action-dialog';
import { DataTable, PagedTable, QueryTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { MailStatus } from '@/components/mail-status';
import { LinkResult } from '@/components/secret-box';
import { Stats } from '@/components/stat';
import { Status } from '@/components/status';
import { apiData, apiPage } from '@/lib/api/client';
import { useActiveWorkspace, useMailsLinks } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';
import { SpendChart } from '../overview/spend-chart.tsx';

const CREDIT = '/api/reseller/credit';
const CUSTOMERS = '/api/reseller/customers';

/** Reseller screens need an admin of a reseller workspace; the server enforces the same. */
function ResellerOnly({ children }: { children: (workspaceId: string) => ReactNode }) {
  const t = useTranslations('reseller');
  const workspace = useActiveWorkspace();
  return (
    <RequireWorkspace>
      {(ws) =>
        workspace?.isReseller && ws.isAdmin ? (
          children(ws.id)
        ) : (
          <EmptyState icon={Building2} title={t('onlyReseller')} description={t('onlyResellerBody')} />
        )
      }
    </RequireWorkspace>
  );
}

function useCredit(workspaceId: string) {
  return useQuery({ queryKey: ['ws', workspaceId, 'reseller-credit'], queryFn: () => apiData(CREDIT, resellerCreditDtoSchema) });
}

function CreditStats({ data }: { data: ResellerCreditDto }) {
  const t = useTranslations('reseller');
  const locale = useUiLocale();
  const usd = (value: string) => <bdi>{formatUsd(value, locale)}</bdi>;
  return (
    <Stats
      items={[
        [t('available'), usd(data.available)],
        [t('distributable'), usd(data.distributable)],
        [t('allocated'), usd(data.allocatedTotal)],
        [t('customerCount'), formatInteger(data.customers.length, locale)],
      ]}
    />
  );
}

function Balances({ data, transfer }: { data: ResellerCreditDto; transfer: boolean }) {
  const t = useTranslations('reseller');
  const locale = useUiLocale();
  const usd = (value: string) => <bdi>{formatUsd(value, locale)}</bdi>;
  return (
    <Card>
      <CardHeader title={t('balances')} description={t('distributableHint')} />
      <DataTable
        label={t('balances')}
        rows={data.customers}
        rowKey={(c) => c.workspaceId}
        empty={t('noCustomers')}
        columns={[
          {
            header: t('customer'),
            cell: (c) => (
              <>
                <bdi className="font-medium">{c.name}</bdi>
                <span className="mt-1 block">
                  <Status value={c.status} />
                </span>
              </>
            ),
          },
          { header: t('available'), cell: (c) => usd(c.available) },
          { header: t('allocated'), cell: (c) => usd(c.allocatedTotal) },
          {
            header: t('spend30d'),
            cell: (c) => (
              <>
                {usd(c.spend30d)}
                <span className="block text-xs text-fg-muted">
                  {t('requests30d')}: {formatInteger(c.requests30d, locale)}
                </span>
              </>
            ),
          },
        ]}
        actions={
          transfer
            ? (c) => (
                <ActionDialog
                  testId="transfer-credit"
            trigger={t('transfer')}
                  triggerProps={{ size: 'sm', disabled: c.status !== 'ACTIVE' }}
                  title={t('transferTo', { name: c.name })}
                  description={t('transferHint', { amount: formatUsd(data.distributable, locale) })}
                  submitLabel={t('transferConfirm')}
                  success={t('transferred')}
                  fields={[
                    { name: 'amount', label: t('amountUsd'), type: 'money' },
                    { name: 'note', label: t('note') },
                  ]}
                  toBody={(v, idempotencyKey) => ({
                    customerWorkspaceId: c.workspaceId,
                    amount: money(v, 'amount'),
                    note: text(v, 'note') || undefined,
                    idempotencyKey,
                  })}
                  schema={createTransferRequestSchema}
                  submit={(body) => apiData(`${CREDIT}/transfers`, transferDtoSchema, { method: 'POST', body })}
                />
              )
            : undefined
        }
      />
    </Card>
  );
}

function Credit({ workspaceId, transfer }: { workspaceId: string; transfer: boolean }) {
  const credit = useCredit(workspaceId);
  return (
    <QueryState query={credit} rows={6}>
      {(data) => (
        <div className="grid grid-cols-1 gap-4">
          <CreditStats data={data} />
          <Balances data={data} transfer={transfer} />
        </div>
      )}
    </QueryState>
  );
}

export function ResellerOverviewScreen() {
  const t = useTranslations('reseller');
  return (
    <>
      <PageHeader title={t('overviewTitle')} description={t('overviewSubtitle')} />
      <ResellerOnly>{(id) => <Credit workspaceId={id} transfer={false} />}</ResellerOnly>
    </>
  );
}

export function ResellerCreditScreen() {
  const t = useTranslations('reseller');
  return (
    <>
      <PageHeader title={t('creditTitle')} description={t('creditSubtitle')} />
      <ResellerOnly>{(id) => <Credit workspaceId={id} transfer />}</ResellerOnly>
    </>
  );
}

function Customers({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('reseller');
  const common = useTranslations('common.mail');
  const mails = useMailsLinks();
  const locale = useUiLocale();
  const customers = useQuery({
    queryKey: ['ws', workspaceId, 'reseller-customers'],
    queryFn: () => apiData(CUSTOMERS, z.array(resellerCustomerDtoSchema)),
  });
  return (
    <Card>
      <CardHeader
        title={t('customersTitle')}
        actions={
          <ActionDialog
            testId="add-customer"
            trigger={t('addCustomer')}
            title={t('addCustomer')}
            description={t(mails ? 'addCustomerMailed' : 'addCustomerHint')}
            submitLabel={t('addCustomer')}
            fields={[
              { name: 'name', label: t('name') },
              { name: 'adminEmail', label: t('adminEmail'), type: 'email' },
            ]}
            toBody={(v) => ({ name: text(v, 'name'), adminEmail: text(v, 'adminEmail') })}
            schema={createCustomerRequestSchema}
            submit={(body) => apiData(CUSTOMERS, createdCustomerSchema, { method: 'POST', body })}
            result={(r) => <LinkResult testId="invite-link" value={r.adminInvitation.inviteUrl} email={r.adminInvitation.invitation.email} warning={t('inviteWarning')} />}
          />
        }
      />
      <QueryTable
        query={customers}
        label={t('customersTitle')}
        empty={t('noCustomers')}
        rowKey={(c) => c.id}
        columns={[
          {
            header: t('customer'),
            cell: (c) => (
              <>
                <bdi className="font-medium">{c.name}</bdi>
                <Ltr className="block text-xs break-all text-fg-muted">{c.id}</Ltr>
              </>
            ),
          },
          {
            header: t('status'),
            cell: (c) => (
              <>
                <Status value={c.status} />
                <MailStatus mail={c.adminMail} />
              </>
            ),
          },
          { header: t('created'), cell: (c) => formatDateTime(c.createdAt, locale) },
        ]}
        actions={(c) => (
          <ActionDialog
            trigger={mails ? common('sendInvitation') : t('adminLink')}
            triggerProps={{ size: 'sm', variant: 'secondary' }}
            title={mails ? common('sendInvitation') : t('adminLink')}
            description={t('adminLinkHint')}
            submitLabel={mails ? common('sendInvitation') : t('createLink')}
            fields={[{ name: 'email', label: t('adminEmail'), type: 'email' }]}
            toBody={(v) => ({ email: text(v, 'email') })}
            schema={adminInvitationRequestSchema}
            submit={(body) => apiData(`${CUSTOMERS}/${c.id}/admin-invitation`, createdInvitationSchema, { method: 'POST', body })}
            result={(r) => <LinkResult testId="invite-link" value={r.inviteUrl} email={r.invitation.email} warning={t('inviteWarning')} />}
          />
        )}
      />
    </Card>
  );
}

export function ResellerCustomersScreen() {
  const t = useTranslations('reseller');
  return (
    <>
      <PageHeader title={t('customersTitle')} description={t('customersSubtitle')} />
      <ResellerOnly>{(id) => <Customers workspaceId={id} />}</ResellerOnly>
    </>
  );
}

function CustomerUsage({ workspaceId, customerId }: { workspaceId: string; customerId: string }) {
  const t = useTranslations('reseller');
  const locale = useUiLocale();
  const usage = useQuery({
    queryKey: ['ws', workspaceId, 'reseller-usage', customerId],
    queryFn: () => apiData(`${CREDIT}/customers/${encodeURIComponent(customerId)}/usage`, resellerCustomerUsageDtoSchema),
  });
  return (
    <QueryState query={usage} rows={6}>
      {(data) => (
        <div className="grid grid-cols-1 gap-4">
          <Stats
            items={[
              [t('spend30d'), <bdi key="s">{formatUsd(data.spend30d, locale, { precision: 'cost' })}</bdi>],
              [t('requests30d'), formatInteger(data.requests30d, locale)],
            ]}
          />
          <Card>
            <CardHeader title={t('dailySpend')} />
            <CardBody>
              {data.requests30d > 0 ? <SpendChart days={data.dailySpend} /> : <EmptyState title={t('noUsage')} />}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title={t('byModel')} />
            <DataTable
              label={t('byModel')}
              rows={data.byModel}
              rowKey={(m) => m.modelId}
              empty={t('noUsage')}
              columns={[
                { header: t('model'), cell: (m) => <Ltr className="break-all">{m.modelId}</Ltr> },
                { header: t('spend30d'), cell: (m) => <bdi>{formatUsd(m.amount, locale, { precision: 'cost' })}</bdi> },
                { header: t('requests30d'), cell: (m) => formatInteger(m.requests, locale) },
              ]}
            />
          </Card>
        </div>
      )}
    </QueryState>
  );
}

function Usage({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('reseller');
  const credit = useCredit(workspaceId);
  const [chosen, setChosen] = useState('');
  return (
    <QueryState query={credit}>
      {(data) => {
        const customerId = chosen || data.customers[0]?.workspaceId;
        if (!customerId) return <EmptyState title={t('noCustomers')} />;
        return (
          <div className="grid grid-cols-1 gap-4">
            <Field id="customer" label={t('customer')}>
              <Select id="customer" className="max-w-xs" value={customerId} onChange={(e) => setChosen(e.target.value)}>
                {data.customers.map((c) => (
                  <option key={c.workspaceId} value={c.workspaceId}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </Field>
            <CustomerUsage workspaceId={workspaceId} customerId={customerId} />
          </div>
        );
      }}
    </QueryState>
  );
}

export function ResellerUsageScreen() {
  const t = useTranslations('reseller');
  return (
    <>
      <PageHeader title={t('usageTitle')} description={t('usageSubtitle')} />
      <ResellerOnly>{(id) => <Usage workspaceId={id} />}</ResellerOnly>
    </>
  );
}

function Transfers({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('reseller');
  const locale = useUiLocale();
  return (
    <Card>
      <PagedTable<TransferDto>
        label={t('transactionsTitle')}
        queryKey={['ws', workspaceId, 'transfers']}
        fetchPage={(cursor) => apiPage(`${CREDIT}/transfers`, transferDtoSchema, { cursor })}
        rowKey={(x) => x.id}
        empty={t('noTransfers')}
        columns={[
          { header: t('customer'), cell: (x) => <bdi className="font-medium">{x.customerName}</bdi> },
          { header: t('type'), cell: (x) => t(`types.${x.type}`) },
          { header: t('amountUsd'), cell: (x) => <bdi>{formatUsd(x.amount, locale)}</bdi> },
          { header: t('note'), cell: (x) => <bdi className="break-words">{x.note ?? '—'}</bdi> },
          { header: t('created'), cell: (x) => formatDateTime(x.createdAt, locale) },
        ]}
      />
    </Card>
  );
}

export function ResellerTransactionsScreen() {
  const t = useTranslations('reseller');
  return (
    <>
      <PageHeader title={t('transactionsTitle')} description={t('transactionsSubtitle')} />
      <ResellerOnly>{(id) => <Transfers workspaceId={id} />}</ResellerOnly>
    </>
  );
}
