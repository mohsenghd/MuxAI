'use client';

import { budgetDtoSchema, budgetsDtoSchema, setBudgetRequestSchema, type BudgetDto, type BudgetsDto } from '@muxai/contracts';
import { Badge, Card, CardBody, CardHeader, formatDate, Money } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { ActionDialog, money, type FieldDef } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { DataTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { apiData } from '@/lib/api/client';
import { useMembers } from '@/lib/api/options';
import { useUiLocale } from '@/lib/locale';

const BASE = '/api/billing/budgets';

function SetBudget({
  path,
  title,
  current,
  memberField,
  trigger,
}: {
  path: (values: string) => string;
  title: string;
  trigger: string;
  current?: BudgetDto;
  memberField?: FieldDef;
}) {
  const t = useTranslations('billing.budgets');
  return (
    <ActionDialog
      trigger={trigger}
      triggerProps={{ variant: 'secondary', size: 'sm' }}
      title={title}
      description={t('noMoneyMoves')}
      submitLabel={t('save')}
      success={t('saved')}
      initial={{ limit: current ? current.limit.replace(/\.?0+$/, '') : '', period: current?.period ?? 'MONTHLY', member: memberField?.options?.[0]?.value ?? '' }}
      fields={[
        ...(memberField ? [memberField] : []),
        { name: 'limit', label: t('limitUsd'), type: 'money', hint: t('zeroBlocks') },
        {
          name: 'period',
          label: t('period'),
          type: 'select',
          options: [
            { value: 'MONTHLY', label: t('MONTHLY') },
            { value: 'NONE', label: t('NONE') },
          ],
        },
      ]}
      toBody={(v) => ({ limit: money(v, 'limit'), period: v.period, member: v.member })}
      schema={setBudgetRequestSchema}
      submit={(body: { limit: string; period: string; member: string }) =>
        apiData(path(body.member), budgetsDtoSchema, { method: 'PUT', body: { limit: body.limit, period: body.period } })
      }
    />
  );
}

/** Shown only when more was used than the cap allows; new requests are refused until it is zero. */
function OverLimit({ budget }: { budget: BudgetDto }) {
  const t = useTranslations('billing.budgets');
  const locale = useUiLocale();
  if (!/[1-9]/.test(budget.overLimit)) return null;
  return (
    <span className="block text-xs text-danger">
      {t('overLimit')}: <Money value={budget.overLimit} locale={locale} precision="cost" />
    </span>
  );
}

function Amounts({ budget }: { budget: BudgetDto }) {
  const t = useTranslations('billing.budgets');
  const locale = useUiLocale();
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <div className="col-span-full empty:hidden">
        <dt className="sr-only">{t('overLimit')}</dt>
        <dd className="empty:hidden">
          <OverLimit budget={budget} />
        </dd>
      </div>
      {(['limit', 'consumed', 'reserved', 'remaining'] as const).map((key) => (
        <div key={key}>
          <dt className="text-xs text-fg-muted">{t(key)}</dt>
          <dd className="font-semibold">
            <Money value={budget[key]} locale={locale} precision="cost" />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function RemoveBudget({ path }: { path: string }) {
  const t = useTranslations('billing.budgets');
  return (
    <ConfirmButton
      label={t('remove')}
      title={t('remove')}
      description={t('removeBody')}
      success={t('saved')}
      buttonProps={{ variant: 'ghost', className: 'text-danger' }}
      action={() => apiData(path, budgetsDtoSchema, { method: 'DELETE' })}
    />
  );
}

function BudgetRows({ rows, title, member }: { rows: BudgetDto[]; title: string; member: boolean }) {
  const t = useTranslations('billing.budgets');
  const locale = useUiLocale();
  const cell = (key: 'limit' | 'consumed' | 'remaining') => (b: BudgetDto) => (
    <Money value={b[key]} locale={locale} precision="cost" />
  );
  return (
    <DataTable
      label={title}
      rows={rows}
      empty={t('none')}
      rowKey={(b) => b.scopeId}
      columns={[
        { header: t('name'), cell: (b) => b.name ?? b.scopeId },
        { header: t('limit'), cell: cell('limit') },
        { header: t('consumed'), cell: cell('consumed') },
        {
          header: t('remaining'),
          cell: (b) => (
            <>
              {cell('remaining')(b)}
              <OverLimit budget={b} />
            </>
          ),
        },
        {
          header: t('period'),
          cell: (b) => (
            <>
              {t(b.period)}
              {b.resetAt && <span className="block text-xs text-fg-muted">{t('resets', { date: formatDate(b.resetAt, locale) })}</span>}
            </>
          ),
        },
      ]}
      actions={
        member
          ? (b) => (
              <>
                <SetBudget path={() => `${BASE}/members/${b.scopeId}`} title={t('editMember')} trigger={t('edit')} current={b} />
                <RemoveBudget path={`${BASE}/members/${b.scopeId}`} />
              </>
            )
          : undefined
      }
    />
  );
}

function Admin({ workspaceId, data }: { workspaceId: string; data: BudgetsDto }) {
  const t = useTranslations('billing.budgets');
  const locale = useUiLocale();
  const members = useMembers(workspaceId);
  const unbudgeted = (members.data ?? []).filter((m) => !data.members.some((b) => b.scopeId === m.userId));
  return (
    <div className="grid grid-cols-1 gap-4">
      <CardBody className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{t('workspaceBudget')}</h3>
          <div className="flex gap-2">
            <SetBudget path={() => `${BASE}/workspace`} title={t('workspaceBudget')} trigger={data.workspace ? t('edit') : t('set')} current={data.workspace ?? undefined} />
            {data.workspace && <RemoveBudget path={`${BASE}/workspace`} />}
          </div>
        </div>
        {data.workspace ? <Amounts budget={data.workspace} /> : <p className="text-fg-muted">{t('noWorkspaceBudget')}</p>}
        <p className="text-xs text-fg-muted">
          {t('allocated')}: <Money value={data.allocation.allocated} locale={locale} precision="cost" /> · {t('unallocated')}:{' '}
          <Money value={data.allocation.unallocated} locale={locale} precision="cost" />
          {data.allocation.overAllocated && <Badge tone="warning" className="ms-2">{t('overAllocated')}</Badge>}
        </p>
      </CardBody>
      <div>
        <CardHeader
          title={t('memberBudgets')}
          actions={
            unbudgeted.length > 0 && (
              <SetBudget
                path={(userId) => `${BASE}/members/${userId}`}
                title={t('addMember')}
                trigger={t('addMember')}
                memberField={{ name: 'member', label: t('member'), type: 'select', options: unbudgeted.map((m) => ({ value: m.userId, label: `${m.name} (${m.email})` })) }}
              />
            )
          }
        />
        <BudgetRows rows={data.members} title={t('memberBudgets')} member />
      </div>
      <div>
        <CardHeader title={t('keyBudgets')} description={t('keyBudgetsHint')} />
        <BudgetRows rows={data.apiKeys} title={t('keyBudgets')} member={false} />
      </div>
    </div>
  );
}

export function Budgets({ workspaceId }: { workspaceId: string }) {
  const budgets = useQuery({ queryKey: ['ws', workspaceId, 'budgets'], queryFn: () => apiData(BASE, budgetsDtoSchema) });
  return <QueryState query={budgets}>{(data) => <Admin workspaceId={workspaceId} data={data} />}</QueryState>;
}

/** A member's own cap, if one is set. */
export function MyBudget({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('billing.budgets');
  const budget = useQuery({
    queryKey: ['ws', workspaceId, 'my-budget'],
    queryFn: () => apiData(`${BASE}/me`, budgetDtoSchema.nullable()),
  });
  return budget.data ? <MyBudgetCard budget={budget.data} title={t('myBudget')} /> : null;
}

export function MyBudgetCard({ budget, title }: { budget: BudgetDto; title: string }) {
  return (
    <Card>
      <CardHeader title={title} />
      <CardBody>
        <Amounts budget={budget} />
      </CardBody>
    </Card>
  );
}
