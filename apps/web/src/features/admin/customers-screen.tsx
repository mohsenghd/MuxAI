'use client';

import {
  accessRequestDtoSchema,
  adminCreatedWorkspaceSchema,
  adminCreateWorkspaceRequestSchema,
  adminUserDtoSchema,
  adminWorkspaceDtoSchema,
  createdPasswordResetSchema,
  type AccessRequestDto,
  type AdminUserDto,
  type AdminWorkspaceDto,
} from '@muxai/contracts';
import { buttonVariants, Card, Field, formatDateTime, formatInteger, Input, Ltr, Select } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ActionDialog, text } from '@/components/action-dialog';
import { AuditTable } from '@/components/audit-table';
import { ConfirmButton } from '@/components/confirm';
import { PagedTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { MailStatus } from '@/components/mail-status';
import { LinkResult } from '@/components/secret-box';
import { SectionTabs } from '@/components/section-tabs';
import { Status, useEnumLabel } from '@/components/status';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useMe, useMailsLinks } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';
import { DeletionRequests } from './deletion-requests.tsx';

function SearchField({ id, label, onSearch }: { id: string; label: string; onSearch: (value: string) => void }) {
  return (
    <Field id={id} label={label}>
      <Input id={id} type="search" className="w-64 max-w-full" onChange={(e) => onSearch(e.target.value.trim())} />
    </Field>
  );
}

function CreateWorkspace() {
  const t = useTranslations('admin.customers');
  return (
    <ActionDialog
      testId="create-workspace"
            trigger={t('create')}
      title={t('create')}
      description={t('createHint')}
      submitLabel={t('create')}
      fields={[
        { name: 'name', label: t('name') },
        { name: 'adminEmail', label: t('adminEmail'), type: 'email' },
        { name: 'isReseller', label: t('isReseller'), type: 'checkbox' },
        {
          name: 'resellerWorkspaceId',
          label: t('parentReseller'),
          hint: t('parentResellerHint'),
          ltr: true,
          visible: (v) => v.isReseller !== true,
        },
      ]}
      toBody={(v) => ({
        name: text(v, 'name'),
        adminEmail: text(v, 'adminEmail'),
        isReseller: v.isReseller,
        resellerWorkspaceId: v.isReseller ? null : text(v, 'resellerWorkspaceId') || null,
      })}
      schema={adminCreateWorkspaceRequestSchema}
      submit={(body) => apiData('/api/admin/workspaces', adminCreatedWorkspaceSchema, { method: 'POST', body })}
      result={(r) => <LinkResult testId="invite-link" value={r.adminInvitation.inviteUrl} email={r.adminInvitation.invitation.email} warning={t('inviteWarning')} />}
    />
  );
}

function Workspaces() {
  const t = useTranslations('admin.customers');
  const locale = useUiLocale();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <SearchField id="ws-search" label={t('search')} onSearch={setSearch} />
        <Field id="ws-status" label={t('status')}>
          <Select id="ws-status" className="w-40" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">{t('all')}</option>
            <option value="ACTIVE">{t('active')}</option>
            <option value="SUSPENDED">{t('suspended')}</option>
          </Select>
        </Field>
        <div className="ms-auto">
          <CreateWorkspace />
        </div>
      </div>
      <Card>
        <PagedTable<AdminWorkspaceDto>
          label={t('workspaces')}
          queryKey={['admin', 'workspaces', search, status]}
          fetchPage={(cursor) =>
            apiPage('/api/admin/workspaces', adminWorkspaceDtoSchema, {
              search: search || undefined,
              status: status || undefined,
              cursor,
            })
          }
          rowKey={(w) => w.id}
          empty={t('noWorkspaces')}
          columns={[
            {
              header: t('name'),
              cell: (w) => (
                <>
                  <bdi className="font-medium">{w.name}</bdi>
                  <Ltr className="block text-xs break-all text-fg-muted">{w.id}</Ltr>
                </>
              ),
            },
            { header: t('status'), cell: (w) => <Status value={w.status} /> },
            { header: t('relation'), cell: (w) => (w.isReseller ? t('reseller') : w.reseller ? t('customerOf', { name: w.reseller.name }) : t('direct')) },
            { header: t('members'), cell: (w) => formatInteger(w.memberCount, locale) },
            { header: t('created'), cell: (w) => formatDateTime(w.createdAt, locale) },
          ]}
          actions={(w) => (
            <Link href={`/admin/customers/${w.id}`} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
              {t('manage')}
            </Link>
          )}
        />
      </Card>
    </>
  );
}

function Users() {
  const t = useTranslations('admin.customers');
  const common = useTranslations('common.mail');
  const mails = useMailsLinks();
  const label = useEnumLabel();
  const me = useMe();
  const [search, setSearch] = useState('');
  return (
    <>
      <SearchField id="user-search" label={t('searchUsers')} onSearch={setSearch} />
      <Card>
        <PagedTable<AdminUserDto>
          label={t('users')}
          queryKey={['admin', 'users', search]}
          fetchPage={(cursor) => apiPage('/api/admin/users', adminUserDtoSchema, { search: search || undefined, cursor })}
          rowKey={(u) => u.id}
          empty={t('noUsers')}
          columns={[
            {
              header: t('name'),
              cell: (u) => (
                <>
                  <bdi className="font-medium">{u.name}</bdi>
                  <Ltr className="block text-xs break-all text-fg-muted">{u.email}</Ltr>
                </>
              ),
            },
            {
              header: t('status'),
              cell: (u) => (
                <>
                  <Status value={u.status} />
                  <MailStatus mail={u.resetMail} />
                </>
              ),
            },
            { header: t('operator'), cell: (u) => (u.isPlatformOperator ? t('yes') : t('no')) },
            {
              header: t('memberships'),
              cell: (u) =>
                u.memberships.map((m) => (
                  <span key={m.workspaceId} className="block text-xs">
                    <bdi>{m.workspaceName}</bdi> · {label(m.role)}
                  </span>
                )),
            },
          ]}
          actions={(u) => (
            <>
              <ActionDialog
                trigger={mails ? common('sendReset') : t('resetLink')}
                triggerProps={{ size: 'sm', variant: 'secondary' }}
                title={mails ? common('sendReset') : t('resetLink')}
                description={t('resetLinkBody', { email: u.email })}
                fields={[]}
                toBody={() => undefined}
                submitLabel={mails ? common('sendReset') : t('createLink')}
                submit={() => apiData(`/api/admin/users/${u.id}/password-reset`, createdPasswordResetSchema, { method: 'POST' })}
                result={(r) => <LinkResult testId="reset-link" value={r.resetUrl} email={u.email} warning={t('resetWarning')} />}
              />
              {u.id !== me.data?.user.id && u.secondFactorEnabled && (
                <ConfirmButton
                  testId="second-factor-reset"
                  label={t('resetFactor')}
                  title={t('resetFactor')}
                  description={t('resetFactorBody', { email: u.email })}
                  success={t('saved')}
                  action={() => apiData(`/api/admin/users/${u.id}/second-factor/reset`, adminUserDtoSchema, { method: 'POST' })}
                />
              )}
              {u.id !== me.data?.user.id && (
                <ConfirmButton
                  label={u.isPlatformOperator ? t('removeOperator') : t('makeOperator')}
                  title={u.isPlatformOperator ? t('removeOperator') : t('makeOperator')}
                  description={t(u.isPlatformOperator ? 'removeOperatorBody' : 'makeOperatorBody', { email: u.email })}
                  success={t('saved')}
                  action={() =>
                    apiData(`/api/admin/users/${u.id}/operator`, adminUserDtoSchema, {
                      method: 'POST',
                      body: { enabled: !u.isPlatformOperator },
                    })
                  }
                />
              )}
            </>
          )}
        />
      </Card>
    </>
  );
}

function AccessRequests() {
  const t = useTranslations('admin.customers');
  const locale = useUiLocale();
  return (
    <Card>
      <PagedTable<AccessRequestDto>
        label={t('requests')}
        queryKey={['admin', 'access-requests']}
        fetchPage={(cursor) => apiPage('/api/admin/access-requests', accessRequestDtoSchema, { cursor })}
        rowKey={(r) => r.id}
        empty={t('noRequests')}
        columns={[
          {
            header: t('company'),
            cell: (r) => (
              <>
                <bdi className="font-medium">{r.company}</bdi>
                <bdi className="block text-xs">{r.name}</bdi>
                <Ltr className="block text-xs break-all text-fg-muted">{r.email}</Ltr>
              </>
            ),
          },
          { header: t('message'), cell: (r) => <bdi className="break-words whitespace-pre-wrap">{r.message || '—'}</bdi> },
          { header: t('status'), cell: (r) => <Status value={r.status} /> },
          { header: t('created'), cell: (r) => formatDateTime(r.createdAt, locale) },
        ]}
        actions={(r) =>
          r.status === 'NEW' ? (
            <ConfirmButton
              testId="handle-access-request"
            label={t('markHandled')}
              title={t('markHandled')}
              description={t('markHandledBody', { company: r.company })}
              danger={false}
              success={t('saved')}
              action={() => apiData(`/api/admin/access-requests/${r.id}/handle`, accessRequestDtoSchema, { method: 'POST' })}
            />
          ) : null
        }
      />
    </Card>
  );
}

export function AdminCustomersScreen() {
  const t = useTranslations('admin.customers');
  return (
    <RequireOperator>
      <PageHeader title={t('title')} description={t('subtitle')} />
      <SectionTabs
        label={t('title')}
        tabs={[
          ['workspaces', t('workspaces'), <Workspaces key="w" />],
          ['users', t('users'), <Users key="u" />],
          ['requests', t('requests'), <AccessRequests key="r" />],
          ['deletions', t('deletions'), <DeletionRequests key="d" />],
          [
            'audit',
            t('audit'),
            <Card key="a">
              <AuditTable path="/api/admin/audit" queryKey={['admin', 'audit']} />
            </Card>,
          ],
        ]}
      />
    </RequireOperator>
  );
}
