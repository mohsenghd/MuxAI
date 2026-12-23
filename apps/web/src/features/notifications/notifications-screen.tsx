'use client';

import { notificationDtoSchema, type NotificationDto } from '@muxai/contracts';
import { Badge, Button, buttonVariants, Card, EmptyState, formatDateTime, LoadMore, toast } from '@muxai/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { useActiveWorkspace, useMe, usePagedList } from '@/lib/api/queries';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { useNotificationText } from './notification-text.ts';

/** What a new term did to an account's planning rates; the rate form is on the economics page. */
const RATE_KINDS = new Set(['supply.rates_republished', 'supply.stated_rate_kept', 'supply.no_rate_after_term']);

function List({ workspaceId, operator }: { workspaceId: string; operator: boolean }) {
  const t = useTranslations('notifications');
  const common = useTranslations('common');
  const locale = useUiLocale();
  const text = useNotificationText();
  const message = useErrorMessage();
  const client = useQueryClient();
  const key = ['ws', workspaceId, 'notifications'];
  const list = usePagedList<NotificationDto>([...key, 'list'], (cursor) =>
    apiPage('/api/notifications', notificationDtoSchema, { cursor }),
  );
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const onError = (error: unknown) => void toast.error(message(error));
  const read = useMutation({
    mutationFn: (id: string) =>
      apiData(`/api/notifications/${encodeURIComponent(id)}/read`, notificationDtoSchema, { method: 'POST' }),
    onSuccess: refresh,
    onError,
  });
  const readAll = useMutation({
    mutationFn: () =>
      apiData('/api/notifications/read-all', z.object({ updated: z.number().int() }), { method: 'POST' }),
    onSuccess: refresh,
    onError,
  });
  const anyUnread = list.rows?.some((n) => !n.readAt) ?? false;

  return (
    <>
      <PageHeader
        title={t('title')}
        description={t(operator ? 'operatorSubtitle' : 'subtitle')}
        actions={
          <Button
            variant="secondary"
            data-testid="read-all"
            disabled={!anyUnread}
            title={anyUnread ? undefined : t('nothingUnread')}
            loading={readAll.isPending}
            onClick={() => readAll.mutate()}
          >
            {t('readAll')}
          </Button>
        }
      />
      <Card>
        <QueryState query={{ data: list.rows, error: list.error, refetch: list.refetch }}>
          {(rows) =>
            rows.length === 0 ? (
              <EmptyState icon={Bell} title={t('empty')} description={t(operator ? 'operatorEmptyBody' : 'emptyBody')} />
            ) : (
              <>
                <ul className="divide-y divide-border" data-testid="notification-list">
                  {rows.map((n) => (
                    <li key={n.id} className="flex flex-wrap items-center justify-between gap-2 p-4">
                      <div className="min-w-0">
                        <p className={n.readAt ? 'break-words text-fg-muted' : 'font-medium break-words'}>{text(n)}</p>
                        <p className="text-xs text-fg-muted">
                          {formatDateTime(n.createdAt, locale)}
                          {operator && n.kind.startsWith('supply.margin_') && (
                          <Link href="/admin/supply/economics" className={buttonVariants({ size: 'sm', variant: 'secondary' })}>
                            {t('openEconomics')}
                          </Link>
                        )}
                        {operator && n.kind.startsWith('billing.exchange_rate_') && (
                          <Link href="/admin/settings" className={buttonVariants({ size: 'sm', variant: 'secondary' })}>
                            {t('openRate')}
                          </Link>
                        )}
                        {!n.readAt && (
                            <Badge tone="warning" className="ms-2">
                              {t('unread')}
                            </Badge>
                          )}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {operator && n.kind.startsWith('provider.') && (
                          <Link href="/admin/providers" className={buttonVariants({ size: 'sm', variant: 'secondary' })}>
                            {t('openProviders')}
                          </Link>
                        )}
                        {operator && RATE_KINDS.has(n.kind) && (
                          <Link href="/admin/supply/economics" className={buttonVariants({ size: 'sm', variant: 'secondary' })}>
                            {t('openEconomics')}
                          </Link>
                        )}
                        {operator && n.kind === 'holds.customer_waiting' && (
                          <Link href="/admin/reports?tab=reconciliation" className={buttonVariants({ size: 'sm', variant: 'secondary' })}>
                            {t('openHeldRequests')}
                          </Link>
                        )}
                        {operator && n.kind === 'holds.capacity_waiting' && (
                          <Link href="/admin/supply/incidents" className={buttonVariants({ size: 'sm', variant: 'secondary' })}>
                            {t('openReservations')}
                          </Link>
                        )}
                        {operator && n.kind.startsWith('supply.expir') && (
                          <Link href="/admin/supply/renewals" className={buttonVariants({ size: 'sm', variant: 'secondary' })}>
                            {t('openRenewals')}
                          </Link>
                        )}
                        {!n.readAt && (
                          <Button size="sm" variant="ghost" onClick={() => read.mutate(n.id)}>
                            {t('markRead')}
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
                <LoadMore
                  hasMore={list.hasNextPage}
                  loading={list.isFetchingNextPage}
                  onClick={() => void list.fetchNextPage()}
                  label={common('loadMore')}
                />
              </>
            )
          }
        </QueryState>
      </Card>
    </>
  );
}

/** An operator also receives platform notifications, with or without a workspace. */
export function NotificationsScreen() {
  const operator = useMe().data?.user.isPlatformOperator === true;
  const active = useActiveWorkspace();
  if (operator) {
    const workspaceId = active?.workspaceId ?? 'platform';
    return <List key={workspaceId} workspaceId={workspaceId} operator />;
  }
  return <RequireWorkspace>{(ws) => <List key={ws.id} workspaceId={ws.id} operator={false} />}</RequireWorkspace>;
}
