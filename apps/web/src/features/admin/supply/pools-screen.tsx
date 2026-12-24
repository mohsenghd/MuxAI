'use client';

import {
  createSupplyPoolSchema,
  setPoolMemberSchema,
  supplyAccountSchema,
  SUPPLY_POOL_STATUSES,
  supplyPoolMemberSchema,
  supplyPoolSchema,
  updateSupplyPoolSchema,
  type SupplyPoolDto,
  type SupplyPoolMemberDto,
} from '@muxai/contracts';
import { buttonVariants, Card, CardBody, CardHeader, formatInteger, formatList } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, integer, text, type FieldDef, type Values } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { PagedTable, QueryTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { DistributionPreview, DrainText, PoolShares, useDrain, WeightText } from './distribution.tsx';
import { WorkspaceProfiles } from './workspace-profiles.tsx';
import { BASE, Facts, Gate, okSchema, options, orNull, seg, SupplyStatus, useAccountOptions, useAdminModels, useSuppliers, useValueLabel, useWorkspaces } from './shared.tsx';

export function PoolDialog({ pool }: { pool?: SupplyPoolDto }) {
  const t = useTranslations('supply.pools');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const models = useAdminModels();
  const workspaces = useWorkspaces();
  const suppliers = useSuppliers();
  const workspaceOptions = options(workspaces.data, (w) => w.id, (w) => w.name);
  const fields: FieldDef[] = [
    { name: 'name', label: t('name') },
    { name: 'description', label: t('description'), type: 'textarea' },
    ...(pool ? [{ name: 'status', label: t('status'), type: 'select', options: SUPPLY_POOL_STATUSES.map((s) => ({ value: s, label: label(s) })) } as FieldDef] : []),
    { name: 'modelIds', label: t('models'), type: 'multi', hint: t('modelsHint'), options: options(models.data, (m) => m.id, (m) => m.displayName) },
    { name: 'eligibleSupplierIds', label: t('suppliers'), type: 'multi', hint: t('suppliersHint'), options: options(suppliers.data, (s) => s.id, (s) => s.name) },
    { name: 'restrict', label: t('restrict'), type: 'checkbox' },
    { name: 'authorizedWorkspaceIds', label: t('workspaces'), type: 'multi', visible: (v) => v.restrict === true, options: workspaceOptions },
    { name: 'dedicatedWorkspaceId', label: t('dedicatedWorkspace'), type: 'select', options: [{ value: '', label: tc('none') }, ...workspaceOptions] },
    { name: 'sharedOverflowAllowed', label: t('overflow'), type: 'checkbox' },
    { name: 'priority', label: t('priority'), type: 'number', hint: t('priorityHint') },
    { name: 'maxConcurrency', label: t('maxConcurrency'), type: 'number', hint: tc('emptyUnlimited') },
    { name: 'allowDegraded', label: t('allowDegraded'), type: 'checkbox' },
  ];
  const toBody = (v: Values) => {
    const modelIds = v.modelIds as string[];
    const priority = integer(v, 'priority');
    return {
      name: text(v, 'name'),
      ...(pool ? { status: text(v, 'status') } : {}),
      description: orNull(v, 'description'),
      modelIds: modelIds.length ? modelIds : null,
      eligibleSupplierIds: v.eligibleSupplierIds as string[],
      authorizedWorkspaceIds: v.restrict === true ? (v.authorizedWorkspaceIds as string[]) : null,
      dedicatedWorkspaceId: orNull(v, 'dedicatedWorkspaceId'),
      sharedOverflowAllowed: v.sharedOverflowAllowed === true,
      ...(priority === null ? {} : { priority }),
      maxConcurrency: integer(v, 'maxConcurrency'),
      allowDegraded: v.allowDegraded === true,
    };
  };
  return (
    <ActionDialog
      testId={pool ? 'pool-edit' : 'pool-create'}
      trigger={pool ? tc('edit') : t('create')}
      triggerProps={pool ? { size: 'sm', variant: 'secondary' } : undefined}
      title={pool ? t('editTitle') : t('create')}
      fields={fields}
      initial={
        pool
          ? {
              name: pool.name,
              description: pool.description ?? '',
              status: pool.status,
              modelIds: pool.modelIds ?? [],
              eligibleSupplierIds: pool.eligibleSupplierIds,
              restrict: pool.authorizedWorkspaceIds !== null,
              authorizedWorkspaceIds: pool.authorizedWorkspaceIds ?? [],
              dedicatedWorkspaceId: pool.dedicatedWorkspaceId ?? '',
              sharedOverflowAllowed: pool.sharedOverflowAllowed,
              priority: String(pool.priority),
              maxConcurrency: pool.maxConcurrency?.toString() ?? '',
              allowDegraded: pool.allowDegraded,
            }
          : undefined
      }
      toBody={toBody}
      changesOnly={pool !== undefined}
      schema={pool ? updateSupplyPoolSchema : createSupplyPoolSchema}
      submit={(body) =>
        apiData(pool ? `${BASE}/pools/${seg(pool.id)}` : `${BASE}/pools`, supplyPoolSchema, { method: pool ? 'PATCH' : 'POST', body })
      }
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

export function PoolsScreen() {
  const t = useTranslations('supply.pools');
  const tc = useTranslations('supply.common');
  const locale = useUiLocale();
  return (
    <RequireOperator>
      <PageHeader title={t('title')} description={t('subtitle')} actions={<PoolDialog />} />
      <Card>
        <PagedTable<SupplyPoolDto>
          label={t('title')}
          queryKey={['admin', 'supply', 'pools']}
          fetchPage={(cursor) => apiPage(`${BASE}/pools`, supplyPoolSchema, { cursor })}
          empty={t('empty')}
          emptyBody={t('emptyBody')}
          rowKey={(p) => p.id}
          columns={[
            { header: t('name'), cell: (p) => <bdi>{p.name}</bdi> },
            { header: t('status'), cell: (p) => <SupplyStatus value={p.status} /> },
            { header: t('members'), cell: (p) => formatInteger(p.memberCount, locale) },
            { header: t('priority'), cell: (p) => formatInteger(p.priority, locale) },
          ]}
          actions={(p) => (
            <Link className={buttonVariants({ variant: 'secondary', size: 'sm' })} href={`/admin/supply/pools/${p.id}`}>
              {tc('open')}
            </Link>
          )}
        />
      </Card>
      <WorkspaceProfiles />
    </RequireOperator>
  );
}

function MemberDialog({ pool, member }: { pool: SupplyPoolDto; member?: SupplyPoolMemberDto }) {
  const t = useTranslations('supply.pools');
  const tc = useTranslations('supply.common');
  const td = useTranslations('supply-connections.distribution');
  const accounts = useAccountOptions();
  const fields: FieldDef[] = [
    ...(member
      ? []
      : [{ name: 'accountId', label: t('account'), type: 'select', options: [{ value: '', label: tc('none') }, ...options(accounts.data, (a) => a.id, (a) => `${a.supplierName} — ${a.displayName}`)] } as FieldDef]),
    { name: 'weight', label: t('weight'), type: 'number', hint: td('weightHint') },
    { name: 'priority', label: t('priority'), type: 'number', hint: t('priorityHint') },
    { name: 'enabled', label: tc('enabled'), type: 'checkbox' },
  ];
  return (
    <ActionDialog
      testId={member ? 'member-edit' : 'member-add'}
      trigger={member ? tc('edit') : t('addMember')}
      triggerProps={{ size: 'sm', variant: member ? 'secondary' : 'primary' }}
      title={member ? t('editMember') : t('addMember')}
      fields={fields}
      initial={member ? { weight: String(member.weight), priority: String(member.priority), enabled: member.enabled } : { weight: '1', priority: '100', enabled: true }}
      toBody={(v) => ({
        accountId: member?.accountId ?? text(v, 'accountId'),
        member: { weight: integer(v, 'weight') ?? undefined, priority: integer(v, 'priority') ?? undefined, enabled: v.enabled === true },
      })}
      schema={z.object({ accountId: z.string().min(1), member: setPoolMemberSchema })}
      submit={(body: { accountId: string; member: unknown }) =>
        apiData(`${BASE}/pools/${seg(pool.id)}/members/${seg(body.accountId)}`, supplyPoolMemberSchema, { method: 'PUT', body: body.member })
      }
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

function Pool({ id }: { id: string }) {
  const t = useTranslations('supply.pools');
  const tc = useTranslations('supply.common');
  const locale = useUiLocale();
  const url = `${BASE}/pools/${seg(id)}`;
  const td = useTranslations('supply-connections.distribution');
  const drain = useDrain(id);
  const drainOf = (accountId: string) => drain.data?.find((a) => a.accountId === accountId);
  const query = useQuery({ queryKey: ['admin', 'supply', 'pool', id], queryFn: () => apiData(url, supplyPoolSchema) });
  const members = useQuery({ queryKey: ['admin', 'supply', 'members', id], queryFn: () => apiData(`${url}/members`, z.array(supplyPoolMemberSchema)) });
  const models = useAdminModels();
  const workspaces = useWorkspaces();
  const suppliers = useSuppliers();
  const named = <T extends { id: string }>(rows: T[] | undefined, ids: string[], name: (row: T) => string) =>
    <bdi>{formatList(ids.map((x) => { const row = rows?.find((r) => r.id === x); return row ? name(row) : x; }), locale)}</bdi>;
  return (
    <QueryState query={query}>
      {(p) => (
        <div className="grid grid-cols-1 gap-4">
          <PageHeader
            title={p.name}
            description={p.description ?? undefined}
            actions={
              <Gate actions={p.allowedActions} action="edit" label={tc('edit')}>
                <PoolDialog pool={p} />
              </Gate>
            }
          />
          <Card>
            <CardBody>
              <Facts
                rows={[
                  [t('status'), <SupplyStatus key="s" value={p.status} />],
                  [t('models'), p.modelIds === null ? t('allModels') : named(models.data, p.modelIds, (m) => m.displayName)],
                  [t('suppliers'), p.eligibleSupplierIds.length ? named(suppliers.data, p.eligibleSupplierIds, (s) => s.name) : t('anySupplier')],
                  [t('workspaces'), p.authorizedWorkspaceIds === null ? t('anyWorkspace') : named(workspaces.data, p.authorizedWorkspaceIds, (w) => w.name)],
                  [t('dedicatedWorkspace'), p.dedicatedWorkspaceId && named(workspaces.data, [p.dedicatedWorkspaceId], (w) => w.name)],
                  [t('overflow'), p.sharedOverflowAllowed ? tc('yes') : tc('no')],
                  [t('priority'), formatInteger(p.priority, locale)],
                  [t('maxConcurrency'), p.maxConcurrency === null ? tc('unlimited') : formatInteger(p.maxConcurrency, locale)],
                  [t('allowDegraded'), p.allowDegraded ? tc('yes') : tc('no')],
                ]}
              />
            </CardBody>
          </Card>
          <Link className="justify-self-start text-sm underline" href="/admin/supply/routing">
            {t('policyLink')}
          </Link>
          <Card>
            <CardHeader
              title={t('members')}
              actions={
                <Gate actions={p.allowedActions} action="add_member" label={t('addMember')}>
                  <MemberDialog pool={p} />
                </Gate>
              }
            />
            <QueryTable<SupplyPoolMemberDto>
              label={t('members')}
              query={members}
              empty={t('noMembers')}
              rowKey={(m) => m.accountId}
              columns={[
                { header: t('account'), cell: (m) => <bdi>{m.accountName}</bdi> },
                { header: t('status'), cell: (m) => <SupplyStatus value={m.accountState} /> },
                { header: t('accountRouting'), cell: (m) => (m.routingEnabled ? tc('enabled') : tc('disabled')) },
                { header: t('weight'), cell: (m) => <WeightText weight={m.weight} /> },
                { header: t('priority'), cell: (m) => formatInteger(m.priority, locale) },
                { header: t('membership'), cell: (m) => (m.enabled ? tc('enabled') : tc('disabled')) },
                { header: td('drainColumn'), cell: (m) => <DrainText drain={drainOf(m.accountId)} /> },
              ]}
              actions={(m) => (
                <>
                  <MemberDialog pool={p} member={m} />
                  {/* Pausing is open and immediate; resuming asks for the second factor. */}
                  <ConfirmButton
                    testId="member-pause"
                    danger={m.routingEnabled}
                    label={m.routingEnabled ? td('pause') : td('resume')}
                    title={m.routingEnabled ? td('pause') : td('resume')}
                    description={m.routingEnabled ? td('pauseBody', { account: m.accountName }) : td('resumeBody', { account: m.accountName })}
                    action={() => apiData(`${BASE}/accounts/${seg(m.accountId)}/routing`, supplyAccountSchema, { method: 'POST', body: { enabled: !m.routingEnabled } })}
                  />
                  <ConfirmButton
                    label={t('remove')}
                    title={t('remove')}
                    description={t('removeBody', { account: m.accountName })}
                    action={() => apiData(`${url}/members/${seg(m.accountId)}`, okSchema, { method: 'DELETE' })}
                  />
                </>
              )}
            />
          </Card>
          <DistributionPreview pool={p} />
          <PoolShares pool={p} />
        </div>
      )}
    </QueryState>
  );
}

export function PoolScreen({ id }: { id: string }) {
  return (
    <RequireOperator>
      <Pool id={id} />
    </RequireOperator>
  );
}
