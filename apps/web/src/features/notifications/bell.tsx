'use client';

import { buttonVariants } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { Link } from '@/i18n/navigation';
import { apiData } from '@/lib/api/client';

/** Header entry to the notifications of the active workspace, with the unread count. */
export function NotificationBell({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('notifications');
  const unread = useQuery({
    queryKey: ['ws', workspaceId, 'notifications', 'unread'],
    queryFn: () => apiData('/api/notifications/unread-count', z.object({ count: z.number().int() })),
    refetchInterval: 60_000,
  });
  const count = unread.data?.count ?? 0;
  return (
    <Link
      href="/notifications"
      className={buttonVariants({ variant: 'ghost', size: 'icon', className: 'relative' })}
      aria-label={count ? t('bellUnread', { count }) : t('title')}
      data-testid="notification-bell"
    >
      <Bell aria-hidden="true" />
      {count > 0 && (
        <span
          aria-hidden="true"
          className="absolute end-0 top-0 min-w-4 rounded-full bg-accent px-1 text-center text-[10px] leading-4 text-surface"
        >
          {count > 99 ? '99+' : count}
        </span>
      )}
    </Link>
  );
}
