'use client';

import {
  assignSeatRequestSchema,
  createSubscriptionRequestSchema,
  planDtoSchema,
  subscriptionCheckoutDtoSchema,
  subscriptionDtoSchema,
  subscriptionAllowanceDtoSchema,
  type SubscriptionAllowanceDto,
  type PlanDto,
  type SubscriptionDto,
  planToolsOf,
} from '@muxai/contracts';
import { buttonVariants, Card, CardBody, CardHeader, EmptyState, formatDate, formatInteger, Money } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { DataTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { Status } from '@/components/status';
import { Link, useRouter } from '@/i18n/navigation';
import { apiData } from '@/lib/api/client';
import { useMembers } from '@/lib/api/options';
import { useUiLocale } from '@/lib/locale';

const BASE = '/api/subscriptions';

/** What a plan includes, by name. Stored values outside PLAN_TOOLS are never shown. */
export function PlanFeatures({ tools }: { tools: readonly string[] }) {
  const t = useTranslations('common.planTools');
  return (
    <div className="grid gap-1" data-testid="plan-features">
      <p className="text-xs text-fg-muted">{t('included')}</p>
      <ul className="flex flex-wrap gap-1.5">
        {[...(['chat', 'playground', 'compare'] as const), ...planToolsOf(tools)].map((key) => (
          <li key={key} className="rounded-md border border-border px-2 py-0.5 text-xs">
            {t(key)}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AllowanceCard({ workspaceId }: { workspaceId: string }) {
  const allowance = useQuery({
    queryKey: ['ws', workspaceId, 'allowance'],
    queryFn: () => apiData(`${BASE}/allowance`, subscriptionAllowanceDtoSchema.nullable()),
  });
  return allowance.data ? <Allowance allowance={allowance.data} /> : null;
}

export function Allowance({ allowance: a }: { allowance: SubscriptionAllowanceDto }) {
  const t = useTranslations('billing.subscriptions');
  const locale = useUiLocale();
  return (
    <Card>
      <CardHeader title={t('myAllowance', { plan: a.planName })} description={t('resets', { date: formatDate(a.resetAt, locale) })} />
      <CardBody className="grid gap-3">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {(['limit', 'consumed', 'reserved', 'remaining'] as const).map((key) => (
            <div key={key}>
              <dt className="text-xs text-fg-muted">{t(key)}</dt>
              <dd className="font-semibold">
                <Money value={a[key]} locale={locale} precision="cost" />
              </dd>
            </div>
          ))}
        </dl>
        <PlanFeatures tools={a.tools} />
      </CardBody>
    </Card>
  );
}

function Seats({ workspaceId, subscription }: { workspaceId: string; subscription: SubscriptionDto }) {
  const t = useTranslations('billing.subscriptions');
  const locale = useUiLocale();
  const members = useMembers(workspaceId);
  const seated = new Set(subscription.seats.map((s) => s.user?.id));
  const free = (members.data ?? []).filter((m) => m.status === 'ACTIVE' && !seated.has(m.userId));
  const path = (seatId: string, action: string) => `${BASE}/${subscription.id}/seats/${seatId}/${action}`;
  return (
    <DataTable
      label={t('seats')}
      rows={subscription.seats}
      empty={t('noSeats')}
      rowKey={(s) => s.id}
      columns={[
        { header: t('seat'), cell: (s) => (s.user ? <>{s.user.name} <bdi dir="ltr" className="block text-xs text-fg-muted">{s.user.email}</bdi></> : t('unassigned')) },
        {
          header: t('consumed'),
          cell: (s) => (s.usage ? <Money value={s.usage.consumed} locale={locale} precision="cost" /> : '—'),
        },
        {
          header: t('remaining'),
          cell: (s) => (s.usage ? <Money value={s.usage.remaining} locale={locale} precision="cost" /> : '—'),
        },
      ]}
      actions={(s) =>
        s.user ? (
          <ConfirmButton
            label={t('unassign')}
            title={t('unassign')}
            description={t('unassignBody', { name: s.user.name })}
            success={t('saved')}
            action={() => apiData(path(s.id, 'unassign'), subscriptionDtoSchema, { method: 'POST' })}
          />
        ) : (
          <ActionDialog
            trigger={t('assign')}
            triggerProps={{ variant: 'secondary', size: 'sm' }}
            title={t('assign')}
            submitLabel={t('assign')}
            success={t('saved')}
            initial={{ userId: free[0]?.userId ?? '' }}
            fields={[{ name: 'userId', label: t('member'), type: 'select', options: free.map((m) => ({ value: m.userId, label: `${m.name} (${m.email})` })) }]}
            toBody={(v) => ({ userId: v.userId })}
            schema={assignSeatRequestSchema}
            submit={(body) => apiData(path(s.id, 'assign'), subscriptionDtoSchema, { method: 'POST', body })}
          />
        )
      }
    />
  );
}

function SubscriptionCard({ workspaceId, subscription: s }: { workspaceId: string; subscription: SubscriptionDto }) {
  const t = useTranslations('billing.subscriptions');
  const locale = useUiLocale();
  const router = useRouter();
  return (
    <Card>
      <CardHeader
        title={t('planTitle', { plan: s.plan.name, interval: t(s.interval) })}
        description={
          s.startsAt && s.endsAt
            ? t('term', { from: formatDate(s.startsAt, locale), to: formatDate(s.endsAt, locale) })
            : t('notStarted')
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Status value={s.status} />
            {s.cancelAtPeriodEnd && <span className="text-xs text-warning">{t('endsNoRenewal')}</span>}
            {s.openPaymentId && (
              <Link href={`/billing/invoice/${s.openPaymentId}`} className={buttonVariants({ size: 'sm' })}>
                {t('openInvoice')}
              </Link>
            )}
            {(s.status === 'ACTIVE' || s.status === 'EXPIRED') && !s.openPaymentId && (
              <ActionDialog
                trigger={t('renew')}
                triggerProps={{ variant: 'secondary', size: 'sm' }}
                title={t('renew')}
                submitLabel={t('createInvoice')}
                initial={{ interval: s.interval }}
                fields={[{ name: 'interval', label: t('interval'), type: 'select', options: intervals(s.plan, t) }]}
                toBody={(v) => ({ interval: v.interval })}
                submit={(body) => apiData(`${BASE}/${s.id}/renew`, subscriptionCheckoutDtoSchema, { method: 'POST', body })}
                onDone={(r) => router.push(`/billing/invoice/${r.payment.id}`)}
              />
            )}
            {((s.status === 'ACTIVE' && !s.cancelAtPeriodEnd) || s.status === 'PENDING_PAYMENT') && (
              <ConfirmButton
                label={t('cancel')}
                title={t('cancel')}
                description={t(s.status === 'ACTIVE' ? 'cancelActiveBody' : 'cancelPendingBody')}
                success={t('saved')}
                action={() => apiData(`${BASE}/${s.id}/cancel`, subscriptionDtoSchema, { method: 'POST' })}
              />
            )}
          </div>
        }
      />
      <CardBody>
        <PlanFeatures tools={s.plan.tools} />
      </CardBody>
      {s.seats.length > 0 && <Seats workspaceId={workspaceId} subscription={s} />}
    </Card>
  );
}

function intervals(plan: PlanDto, t: (key: 'MONTHLY' | 'ANNUAL') => string) {
  return [
    ...(plan.monthlyPrice ? [{ value: 'MONTHLY', label: t('MONTHLY') }] : []),
    ...(plan.annualPrice ? [{ value: 'ANNUAL', label: t('ANNUAL') }] : []),
  ];
}

function PlanCard({ plan }: { plan: PlanDto }) {
  const t = useTranslations('billing.subscriptions');
  const locale = useUiLocale();
  const router = useRouter();
  return (
    <Card className="grid content-start gap-2 p-4">
      <h3 className="font-semibold">{plan.name}</h3>
      {plan.description && <p className="text-fg-muted">{plan.description}</p>}
      <p>
        {t('planSummary', { seats: formatInteger(plan.seatCount, locale) })}{' '}
        <Money value={plan.allowancePerSeat} locale={locale} precision="cost" />
      </p>
      <p className="flex flex-wrap gap-x-4">
        {plan.monthlyPrice && (
          <span>
            {t('MONTHLY')}: <Money value={plan.monthlyPrice} locale={locale} />
          </span>
        )}
        {plan.annualPrice && (
          <span>
            {t('ANNUAL')}: <Money value={plan.annualPrice} locale={locale} />
          </span>
        )}
      </p>
      <PlanFeatures tools={plan.tools} />
      <ActionDialog
        trigger={t('subscribe')}
        title={t('subscribeTo', { plan: plan.name })}
        description={t('subscribeHint')}
        submitLabel={t('createInvoice')}
        initial={{ interval: plan.monthlyPrice ? 'MONTHLY' : 'ANNUAL' }}
        fields={[{ name: 'interval', label: t('interval'), type: 'select', options: intervals(plan, t) }]}
        toBody={(v) => ({ planId: plan.id, interval: v.interval })}
        schema={createSubscriptionRequestSchema}
        submit={(body) => apiData(BASE, subscriptionCheckoutDtoSchema, { method: 'POST', body })}
        onDone={(r) => router.push(`/billing/invoice/${r.payment.id}`)}
      />
    </Card>
  );
}

export function Subscriptions({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('billing.subscriptions');
  const subscriptions = useQuery({
    queryKey: ['ws', workspaceId, 'subscriptions'],
    queryFn: () => apiData(BASE, z.array(subscriptionDtoSchema)),
  });
  const plans = useQuery({
    queryKey: ['ws', workspaceId, 'plans'],
    queryFn: () => apiData(`${BASE}/plans`, z.array(planDtoSchema)),
  });
  return (
    <div className="grid grid-cols-1 gap-4 p-4">
      <QueryState query={subscriptions}>
        {(list) => list.map((s) => <SubscriptionCard key={s.id} workspaceId={workspaceId} subscription={s} />)}
      </QueryState>
      <h3 className="font-semibold">{t('plans')}</h3>
      <QueryState query={plans}>
        {(list) =>
          list.length === 0 ? (
            <EmptyState title={t('noPlans')} />
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {list.map((plan) => (
                <PlanCard key={plan.id} plan={plan} />
              ))}
            </div>
          )
        }
      </QueryState>
    </div>
  );
}
