'use client';

import {
  adminSubscriptionDtoSchema,
  adminTransactionDtoSchema,
  adminWalletDtoSchema,
  adminWorkspaceDetailDtoSchema,
  adminWorkspaceDtoSchema,
  createAdjustmentRequestSchema,
  createdInvitationSchema,
  createGrantRequestSchema,
  createReversalRequestSchema,
  adminInvitationRequestSchema,
  linkResellerRequestSchema,
  reasonRequestSchema,
  type AdminSubscriptionDto,
  type AdminTransactionDto,
  type AdminWorkspaceDetailDto,
} from '@muxai/contracts';
import { buttonVariants, Card, CardHeader, formatDate, formatDateTime, formatUsd, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { ActionDialog, isoOrNull, money, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { DataTable, PagedTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { MailStatus } from '@/components/mail-status';
import { LinkResult } from '@/components/secret-box';
import { Stats } from '@/components/stat';
import { Status, useEnumLabel } from '@/components/status';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useMailsLinks } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';

const BILLING = '/api/admin/billing';

function Header({ workspace }: { workspace: AdminWorkspaceDetailDto }) {
  const t = useTranslations('admin.customers');
  const common = useTranslations('common.mail');
  const mails = useMailsLinks();
  const path = `/api/admin/workspaces/${workspace.id}`;
  const suspended = workspace.status === 'SUSPENDED';
  const post = (suffix: string, body?: unknown) => apiData(`${path}/${suffix}`, adminWorkspaceDtoSchema, { method: 'POST', body });
  return (
    <PageHeader
      title={workspace.name}
      description={workspace.reseller ? t('customerOf', { name: workspace.reseller.name }) : workspace.isReseller ? t('reseller') : t('direct')}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Status value={workspace.status} />
          <ConfirmButton
            testId="suspend-workspace"
            label={suspended ? t('reactivate') : t('suspend')}
            title={suspended ? t('reactivate') : t('suspend')}
            description={t(suspended ? 'reactivateBody' : 'suspendBody', { name: workspace.name })}
            danger={!suspended}
            success={t('saved')}
            action={() => post(suspended ? 'reactivate' : 'suspend')}
          />
          {!workspace.reseller && (
            <ConfirmButton
              label={workspace.isReseller ? t('removeReseller') : t('makeReseller')}
              title={workspace.isReseller ? t('removeReseller') : t('makeReseller')}
              description={t(workspace.isReseller ? 'removeResellerBody' : 'makeResellerBody')}
              danger={workspace.isReseller}
              success={t('saved')}
              action={() => post('reseller', { enabled: !workspace.isReseller })}
            />
          )}
          {workspace.reseller ? (
            <ConfirmButton
              label={t('unlink')}
              title={t('unlink')}
              description={t('unlinkBody', { name: workspace.reseller.name })}
              success={t('saved')}
              action={() => post('unlink-reseller')}
            />
          ) : (
            !workspace.isReseller && (
              <ActionDialog
                trigger={t('link')}
                triggerProps={{ size: 'sm', variant: 'secondary' }}
                title={t('link')}
                submitLabel={t('link')}
                success={t('saved')}
                fields={[{ name: 'resellerWorkspaceId', label: t('parentReseller'), ltr: true }]}
                toBody={(v) => ({ resellerWorkspaceId: text(v, 'resellerWorkspaceId') })}
                schema={linkResellerRequestSchema}
                submit={(body) => post('link-reseller', body)}
              />
            )
          )}
          <ActionDialog
            trigger={t('inviteAdmin')}
            triggerProps={{ size: 'sm', variant: 'secondary' }}
            title={t('inviteAdmin')}
            submitLabel={mails ? common('sendInvitation') : t('createLink')}
            fields={[{ name: 'email', label: t('adminEmail'), type: 'email' }]}
            toBody={(v) => ({ email: text(v, 'email') })}
            schema={adminInvitationRequestSchema}
            submit={(body) => apiData(`${path}/admin-invitation`, createdInvitationSchema, { method: 'POST', body })}
            result={(r) => <LinkResult testId="invite-link" value={r.inviteUrl} email={r.invitation.email} warning={t('inviteWarning')} />}
          />
        </div>
      }
    />
  );
}

function Wallet({ id }: { id: string }) {
  const t = useTranslations('admin.wallet');
  const locale = useUiLocale();
  const label = useEnumLabel();
  const wallet = useQuery({
    queryKey: ['admin', 'wallet', id],
    queryFn: () => apiData(`${BILLING}/wallets/${encodeURIComponent(id)}`, adminWalletDtoSchema),
  });
  return (
    <Card>
      <CardHeader
        title={t('title')}
        description={t('hint')}
        actions={
          <div className="flex flex-wrap gap-2">
            <ActionDialog
              testId="grant-credit"
            trigger={t('grant')}
              triggerProps={{ size: 'sm', variant: 'secondary' }}
              title={t('grant')}
              description={t('grantHint')}
              submitLabel={t('grantConfirm')}
              success={t('saved')}
              initial={{ kind: 'PROMO' }}
              fields={[
                { name: 'kind', label: t('kind'), type: 'select', options: ['PROMO', 'TRIAL'].map((v) => ({ value: v, label: label(v) })) },
                { name: 'amount', label: t('amountUsd'), type: 'money' },
                { name: 'expiresAt', label: t('expiresAt'), type: 'date', hint: t('expiresHint') },
                { name: 'note', label: t('note') },
              ]}
              toBody={(v, idempotencyKey) => ({
                workspaceId: id,
                kind: v.kind,
                amount: money(v, 'amount'),
                expiresAt: isoOrNull(v, 'expiresAt'),
                note: text(v, 'note') || undefined,
                idempotencyKey,
              })}
              schema={createGrantRequestSchema}
              submit={(body) => apiData(`${BILLING}/grants`, adminTransactionDtoSchema, { method: 'POST', body })}
            />
            <ActionDialog
              testId="adjust-credit"
            trigger={t('adjust')}
              triggerProps={{ size: 'sm', variant: 'secondary' }}
              title={t('adjust')}
              description={t('adjustHint')}
              submitLabel={t('adjustConfirm')}
              danger
              success={t('saved')}
              initial={{ direction: 'CREDIT', lotKind: 'PROMO' }}
              fields={[
                { name: 'direction', label: t('direction'), type: 'select', options: ['CREDIT', 'DEBIT'].map((v) => ({ value: v, label: t(v) })) },
                {
                  name: 'lotKind',
                  label: t('kind'),
                  type: 'select',
                  options: ['PROMO', 'PAID'].map((v) => ({ value: v, label: label(v) })),
                  visible: (v) => v.direction === 'CREDIT',
                },
                { name: 'amount', label: t('amountUsd'), type: 'money' },
                { name: 'reason', label: t('reason'), type: 'textarea' },
              ]}
              toBody={(v, idempotencyKey) => ({
                workspaceId: id,
                direction: v.direction,
                lotKind: v.lotKind,
                amount: money(v, 'amount'),
                reason: text(v, 'reason'),
                idempotencyKey,
              })}
              schema={createAdjustmentRequestSchema}
              submit={(body) => apiData(`${BILLING}/adjustments`, adminTransactionDtoSchema, { method: 'POST', body })}
            />
          </div>
        }
      />
      <QueryState query={wallet}>
        {(data) => (
          <>
            <div className="p-4">
              <Stats
                items={[
                  [t('available'), <bdi key="a">{formatUsd(data.available, locale)}</bdi>],
                  [t('reserved'), <bdi key="r">{formatUsd(data.reserved, locale, { precision: 'cost' })}</bdi>],
                ]}
              />
            </div>
            <DataTable
              label={t('lots')}
              rows={data.lots}
              rowKey={(l) => l.id}
              empty={t('noLots')}
              columns={[
                { header: t('kind'), cell: (l) => <Status value={l.kind} /> },
                { header: t('original'), cell: (l) => <bdi>{formatUsd(l.originalAmount, locale)}</bdi> },
                { header: t('remaining'), cell: (l) => <bdi>{formatUsd(l.remaining, locale)}</bdi> },
                { header: t('expiresAt'), cell: (l) => (l.expiresAt ? formatDate(l.expiresAt, locale) : t('never')) },
              ]}
            />
          </>
        )}
      </QueryState>
    </Card>
  );
}

function Transactions({ id }: { id: string }) {
  const t = useTranslations('admin.wallet');
  const locale = useUiLocale();
  const reversible = ['PAYMENT', 'GRANT', 'TRANSFER_IN', 'TRANSFER_OUT', 'TRANSFER'];
  return (
    <Card>
      <CardHeader title={t('transactions')} />
      <PagedTable<AdminTransactionDto>
        label={t('transactions')}
        queryKey={['admin', 'transactions', id]}
        fetchPage={(cursor) => apiPage(`${BILLING}/transactions`, adminTransactionDtoSchema, { workspaceId: id, cursor })}
        rowKey={(x) => x.id}
        empty={t('noTransactions')}
        columns={[
          {
            header: t('type'),
            cell: (x) => (
              <>
                <Ltr className="text-xs">{x.type}</Ltr>
                <span className="block text-xs text-fg-muted">{formatDateTime(x.createdAt, locale)}</span>
              </>
            ),
          },
          {
            header: t('movements'),
            cell: (x) =>
              x.legs.map((leg, i) => (
                <span key={i} className="block text-xs">
                  <bdi>{formatUsd(leg.amount, locale, { precision: 'cost' })}</bdi> <Ltr className="break-all">{`${leg.from} → ${leg.to}`}</Ltr>
                </span>
              )),
          },
          { header: t('note'), cell: (x) => <bdi className="break-words">{x.note ?? x.externalReference ?? '—'}</bdi> },
        ]}
        actions={(x) =>
          reversible.includes(x.type) ? (
            <ActionDialog
              trigger={t('reverse')}
              triggerProps={{ size: 'sm', variant: 'secondary' }}
              title={t('reverse')}
              description={t('reverseHint')}
              submitLabel={t('reverseConfirm')}
              danger
              success={t('saved')}
              fields={[
                { name: 'amount', label: t('amountUsd'), type: 'money', hint: t('reverseAllHint') },
                { name: 'reason', label: t('reason'), type: 'textarea' },
              ]}
              toBody={(v, idempotencyKey) => ({
                transactionId: x.id,
                amount: text(v, 'amount') ? money(v, 'amount') : undefined,
                reason: text(v, 'reason'),
                idempotencyKey,
              })}
              schema={createReversalRequestSchema}
              submit={(body) => apiData(`${BILLING}/reversals`, adminTransactionDtoSchema, { method: 'POST', body })}
            />
          ) : null
        }
      />
    </Card>
  );
}

function Subscriptions({ id }: { id: string }) {
  const t = useTranslations('admin.wallet');
  const locale = useUiLocale();
  return (
    <Card>
      <CardHeader title={t('subscriptions')} />
      <PagedTable<AdminSubscriptionDto>
        label={t('subscriptions')}
        queryKey={['admin', 'subscriptions', id]}
        fetchPage={(cursor) => apiPage('/api/admin/subscriptions', adminSubscriptionDtoSchema, { workspaceId: id, cursor })}
        rowKey={(s) => s.id}
        empty={t('noSubscriptions')}
        columns={[
          { header: t('plan'), cell: (s) => <bdi>{s.plan.name}</bdi> },
          { header: t('status'), cell: (s) => <Status value={s.status} /> },
          { header: t('endsAt'), cell: (s) => (s.endsAt ? formatDate(s.endsAt, locale) : '—') },
        ]}
        actions={(s) =>
          s.status === 'ACTIVE' || s.status === 'PENDING_PAYMENT' ? (
            <ActionDialog
              trigger={t('cancelNow')}
              triggerProps={{ size: 'sm', variant: 'secondary' }}
              title={t('cancelNow')}
              description={t('cancelNowHint')}
              submitLabel={t('cancelNow')}
              danger
              success={t('saved')}
              fields={[{ name: 'reason', label: t('reason'), type: 'textarea' }]}
              toBody={(v) => ({ reason: text(v, 'reason') })}
              schema={reasonRequestSchema}
              submit={(body) =>
                apiData(`/api/admin/subscriptions/${s.id}/cancel`, adminSubscriptionDtoSchema, { method: 'POST', body })
              }
            />
          ) : null
        }
      />
    </Card>
  );
}

function Workspace({ id }: { id: string }) {
  const t = useTranslations('admin.customers');
  const common = useTranslations('common.mail');
  const mails = useMailsLinks();
  const label = useEnumLabel();
  const detail = useQuery({
    queryKey: ['admin', 'workspaces', 'detail', id],
    queryFn: () => apiData(`/api/admin/workspaces/${encodeURIComponent(id)}`, adminWorkspaceDetailDtoSchema),
  });
  return (
    <div className="grid grid-cols-1 gap-4">
      <div>
        <Link href="/admin/customers" className={buttonVariants({ variant: 'ghost' })}>
          {t('back')}
        </Link>
      </div>
      <QueryState query={detail} rows={8}>
        {(w) => (
          <>
            <Header workspace={w} />
            <Wallet id={w.id} />
            <Transactions id={w.id} />
            <Subscriptions id={w.id} />
            <Card>
              <CardHeader title={t('members')} />
              <DataTable
                label={t('members')}
                rows={w.members}
                rowKey={(m) => m.userId}
                empty={t('noUsers')}
                columns={[
                  {
                    header: t('name'),
                    cell: (m) => (
                      <>
                        <bdi className="font-medium">{m.name}</bdi>
                        <Ltr className="block text-xs break-all text-fg-muted">{m.email}</Ltr>
                      </>
                    ),
                  },
                  { header: t('role'), cell: (m) => label(m.role) },
                  { header: t('status'), cell: (m) => <Status value={m.status} /> },
                ]}
              />
            </Card>
            {w.openInvitations.length > 0 && (
              <Card>
                <CardHeader title={t('invitations')} />
                <DataTable
                  label={t('invitations')}
                  rows={w.openInvitations}
                  // One open invitation per address; sending again replaces it with a new one, and
                  // the row (with its open result dialog) has to stay.
                  rowKey={(i) => i.email}
                  empty=""
                  columns={[
                    { header: t('adminEmail'), cell: (i) => <Ltr className="break-all">{i.email}</Ltr> },
                    { header: t('role'), cell: (i) => label(i.role) },
                    {
                      header: t('status'),
                      cell: (i) => (
                        <>
                          <Status value={i.status} />
                          <MailStatus mail={i.mail} />
                        </>
                      ),
                    },
                  ]}
                  // Only an admin invitation can be sent again from here; it replaces the open one.
                  actions={(i) =>
                    i.role !== 'ADMIN' ? null : (
                      <ActionDialog
                        trigger={t('resendInvitation')}
                        triggerProps={{ size: 'sm', variant: 'secondary' }}
                        title={t('resendInvitation')}
                        description={t('resendInvitationBody', { email: i.email })}
                        submitLabel={mails ? common('sendInvitation') : t('createLink')}
                        fields={[]}
                        toBody={() => undefined}
                        submit={() =>
                          apiData(`/api/admin/workspaces/${encodeURIComponent(w.id)}/admin-invitation`, createdInvitationSchema, {
                            method: 'POST',
                            body: { email: i.email },
                          })
                        }
                        result={(r) => (
                          <LinkResult testId="invite-link" value={r.inviteUrl} email={r.invitation.email} warning={t('inviteWarning')} />
                        )}
                      />
                    )
                  }
                />
              </Card>
            )}
            {w.isReseller && (
              <Card>
                <CardHeader title={t('resellerCustomers')} />
                <DataTable
                  label={t('resellerCustomers')}
                  rows={w.customers}
                  rowKey={(c) => c.id}
                  empty={t('noWorkspaces')}
                  columns={[
                    { header: t('name'), cell: (c) => <bdi>{c.name}</bdi> },
                    { header: t('status'), cell: (c) => <Status value={c.status} /> },
                  ]}
                  actions={(c) => (
                    <Link href={`/admin/customers/${c.id}`} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
                      {t('manage')}
                    </Link>
                  )}
                />
              </Card>
            )}
          </>
        )}
      </QueryState>
    </div>
  );
}

export function AdminWorkspaceScreen({ id }: { id: string }) {
  return (
    <RequireOperator>
      <Workspace id={id} />
    </RequireOperator>
  );
}
