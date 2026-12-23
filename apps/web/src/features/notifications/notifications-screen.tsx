'use client';

import { notificationDtoSchema, type NotificationDto } from '@muxai/contracts';
import { Badge, Button, Card, EmptyState, formatDateTime, LoadMore, toast } from '@muxai/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { apiData, apiPage } from '@/lib/api/client';
import { usePagedList } from '@/lib/api/queries';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { useNotificationText } from './notification-text.ts';

function List({ workspaceId }: { workspaceId: string }) {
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
        description={t('subtitle')}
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
              <EmptyState icon={Bell} title={t('empty')} description={t('emptyBody')} />
            ) : (
              <>
                <ul className="divide-y divide-border" data-testid="notification-list">
                  {rows.map((n) => (
                    <li key={n.id} className="flex flex-wrap items-center justify-between gap-2 p-4">
                      <div className="min-w-0">
                        <p className={n.readAt ? 'break-words text-fg-muted' : 'font-medium break-words'}>{text(n)}</p>
                        <p className="text-xs text-fg-muted">
                          {formatDateTime(n.createdAt, locale)}
                          {!n.readAt && (
                            <Badge tone="warning" className="ms-2">
                              {t('unread')}
                            </Badge>
                          )}
                        </p>
                      </div>
                      {!n.readAt && (
                        <Button size="sm" variant="ghost" onClick={() => read.mutate(n.id)}>
                          {t('markRead')}
                        </Button>
                      )}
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

export function NotificationsScreen() {
  return <RequireWorkspace>{(ws) => <List key={ws.id} workspaceId={ws.id} />}</RequireWorkspace>;
}
