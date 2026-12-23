'use client';

import {
  createdInvitationSchema,
  createInvitationRequestSchema,
  invitationDtoSchema,
  memberDtoSchema,
  updateMemberRequestSchema,
  type MemberDto,
} from '@muxai/contracts';
import { buttonVariants, Card, CardHeader, formatDateTime, Ltr } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { PagedTable, QueryTable } from '@/components/data-table';
import { PageHeader } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { MailStatus } from '@/components/mail-status';
import { LinkResult } from '@/components/secret-box';
import { Status, useEnumLabel } from '@/components/status';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useMembers, useModels } from '@/lib/api/options';
import { useMe, useMailsLinks } from '@/lib/api/queries';
import { useUiLocale } from '@/lib/locale';

const BASE = '/api/workspaces/current';
const okSchema = z.unknown();

function useRoleOptions() {
  const label = useEnumLabel();
  return ['MEMBER', 'ADMIN'].map((value) => ({ value, label: label(value) }));
}

function EditMember({ member, workspaceId }: { member: MemberDto; workspaceId: string }) {
  const t = useTranslations('people');
  const models = useModels(workspaceId);
  const roles = useRoleOptions();
  return (
    <ActionDialog
      trigger={t('edit')}
      triggerProps={{ variant: 'secondary', size: 'sm', 'aria-label': t('editNamed', { name: member.name }) }}
      title={t('editNamed', { name: member.name })}
      submitLabel={t('save')}
      success={t('saved')}
      initial={{
        role: member.role,
        restrict: member.allowedModels !== null,
        allowedModels: member.allowedModels ?? [],
      }}
      fields={[
        { name: 'role', label: t('role'), type: 'select', options: roles },
        { name: 'restrict', label: t('restrictModels'), type: 'checkbox' },
        {
          name: 'allowedModels',
          label: t('allowedModels'),
          type: 'multi',
          options: (models.data ?? []).map((m) => ({ value: m.id, label: m.id })),
          visible: (v) => v.restrict === true,
        },
      ]}
      toBody={(v) => ({ role: v.role, allowedModels: v.restrict ? v.allowedModels : null })}
      schema={updateMemberRequestSchema}
      submit={(body) => apiData(`${BASE}/members/${member.userId}`, memberDtoSchema, { method: 'PATCH', body })}
    />
  );
}

function Members({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('people');
  const locale = useUiLocale();
  const label = useEnumLabel();
  const me = useMe();
  const members = useMembers(workspaceId);
  return (
    <Card>
      <CardHeader title={t('members')} />
      <QueryTable
        query={members}
        label={t('members')}
        empty={t('noMembers')}
        rowKey={(m) => m.userId}
        columns={[
          {
            header: t('member'),
            cell: (m) => (
              <>
                <span className="font-medium">{m.name}</span>
                <Ltr className="block text-xs text-fg-muted">{m.email}</Ltr>
              </>
            ),
          },
          { header: t('role'), cell: (m) => label(m.role) },
          { header: t('status'), cell: (m) => <Status value={m.status} /> },
          {
            header: t('allowedModels'),
            cell: (m) => (m.allowedModels === null ? t('allModels') : <Ltr className="text-xs">{m.allowedModels.join(', ') || '—'}</Ltr>),
          },
          { header: t('joined'), cell: (m) => formatDateTime(m.joinedAt, locale) },
        ]}
        actions={(m) => {
          const self = m.userId === me.data?.user.id;
          const action = m.status === 'ACTIVE' ? 'suspend' : 'reactivate';
          return (
            <>
              <EditMember member={m} workspaceId={workspaceId} />
              {!self && (
                <>
                  <ConfirmButton
                    label={t(action)}
                    title={t(action)}
                    description={t(`${action}Body`, { name: m.name })}
                    danger={action === 'suspend'}
                    success={t('saved')}
                    action={() => apiData(`${BASE}/members/${m.userId}/${action}`, memberDtoSchema, { method: 'POST' })}
                  />
                  <ConfirmButton
                    label={t('remove')}
                    title={t('remove')}
                    description={t('removeBody', { name: m.name })}
                    success={t('removed')}
                    buttonProps={{ variant: 'ghost', className: 'text-danger' }}
                    action={() => apiData(`${BASE}/members/${m.userId}`, okSchema, { method: 'DELETE' })}
                  />
                </>
              )}
            </>
          );
        }}
      />
    </Card>
  );
}

function Invitations({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('people');
  const common = useTranslations('common.mail');
  const mails = useMailsLinks();
  const locale = useUiLocale();
  const label = useEnumLabel();
  return (
    <Card>
      <CardHeader title={t('invitations')} description={t(mails ? 'emailed' : 'noEmail')} />
      <PagedTable
        queryKey={['ws', workspaceId, 'invitations']}
        fetchPage={(cursor) => apiPage(`${BASE}/invitations`, invitationDtoSchema, { cursor })}
        label={t('invitations')}
        empty={t('noInvitations')}
        rowKey={(i) => i.id}
        columns={[
          { header: t('email'), cell: (i) => <Ltr>{i.email}</Ltr> },
          { header: t('role'), cell: (i) => label(i.role) },
          { header: t('status'), cell: (i) => (
            <>
              <Status value={i.status} />
              {i.status === 'PENDING' && <MailStatus mail={i.mail} />}
            </>
          ) },
          { header: t('invitedBy'), cell: (i) => i.invitedByName ?? '—' },
          { header: t('expires'), cell: (i) => formatDateTime(i.expiresAt, locale) },
        ]}
        actions={(i) =>
          i.status === 'ACCEPTED' || i.status === 'REVOKED' ? null : (
            <>
              <ActionDialog
                trigger={mails ? common('sendInvitation') : t('resend')}
                triggerProps={{ variant: 'secondary', size: 'sm' }}
                title={mails ? common('sendInvitation') : t('resend')}
                description={t('resendBody', { email: i.email })}
                submitLabel={mails ? common('sendInvitation') : t('newLink')}
                fields={[]}
                toBody={() => undefined}
                submit={() => apiData(`${BASE}/invitations/${i.id}/resend`, createdInvitationSchema, { method: 'POST' })}
                result={(r) => <LinkResult testId="invite-link" value={r.inviteUrl} email={r.invitation.email} warning={t('linkWarning')} />}
              />
              <ConfirmButton
                label={t('revoke')}
                title={t('revoke')}
                description={t('revokeBody', { email: i.email })}
                success={t('revoked')}
                buttonProps={{ variant: 'ghost', className: 'text-danger' }}
                action={() => apiData(`${BASE}/invitations/${i.id}/revoke`, invitationDtoSchema, { method: 'POST' })}
              />
            </>
          )
        }
      />
    </Card>
  );
}

function InviteButton() {
  const t = useTranslations('people');
  const common = useTranslations('common.mail');
  const mails = useMailsLinks();
  const roles = useRoleOptions();
  return (
    <ActionDialog
      testId="invite-member"
      trigger={t('invite')}
      title={t('invite')}
      description={t(mails ? 'emailed' : 'noEmail')}
      submitLabel={mails ? common('sendInvitation') : t('createLink')}
      initial={{ role: 'MEMBER' }}
      fields={[
        { name: 'email', label: t('email'), type: 'email' },
        { name: 'role', label: t('role'), type: 'select', options: roles },
      ]}
      toBody={(v) => ({ email: text(v, 'email'), role: v.role })}
      schema={createInvitationRequestSchema}
      submit={(body) => apiData(`${BASE}/invitations`, createdInvitationSchema, { method: 'POST', body })}
      result={(r) => <LinkResult testId="invite-link" value={r.inviteUrl} email={r.invitation.email} warning={t('linkWarning')} />}
    />
  );
}

export function PeopleScreen() {
  const t = useTranslations('people');
  const me = useMe();
  const mails = useMailsLinks();
  return (
    <RequireWorkspace>
      {(ws) =>
        ws.isAdmin ? (
          <>
            <PageHeader
              title={t('title')}
              description={t('subtitle')}
              actions={
                <div className="flex flex-wrap gap-2">
                  {/* Mailed links do not reach the development mailbox. */}
                  {me.data?.mode === 'demo' && !mails && (
                    <Link href="/dev-mailbox" className={buttonVariants({ variant: 'secondary' })}>
                      {t('devMailbox')}
                    </Link>
                  )}
                  <InviteButton />
                </div>
              }
            />
            <div className="grid grid-cols-1 gap-4">
              <Members workspaceId={ws.id} />
              <Invitations workspaceId={ws.id} />
            </div>
          </>
        ) : (
          <>
            <PageHeader title={t('title')} />
            <Card className="p-6 text-fg-muted">{t('adminOnly')}</Card>
          </>
        )
      }
    </RequireWorkspace>
  );
}
