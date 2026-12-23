'use client';

import { EmptyState } from '@muxai/ui';
import { Building2, ShieldAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useActiveWorkspace, useMe } from '@/lib/api/queries';

/** Workspace screens need an active workspace; the server enforces the actual authorization. */
export function RequireWorkspace({ children }: { children: (workspace: { id: string; name: string; isAdmin: boolean }) => ReactNode }) {
  const t = useTranslations('common');
  const workspace = useActiveWorkspace();
  if (!workspace) return <EmptyState icon={Building2} title={t('noWorkspace')} description={t('noWorkspaceBody')} />;
  return (
    <div key={workspace.workspaceId}>
      {children({ id: workspace.workspaceId, name: workspace.workspaceName, isAdmin: workspace.role === 'ADMIN' })}
    </div>
  );
}

export function RequireOperator({ children }: { children: ReactNode }) {
  const t = useTranslations('common');
  const { data: me } = useMe();
  if (!me?.user.isPlatformOperator) {
    return <EmptyState icon={ShieldAlert} title={t('operatorOnly')} />;
  }
  return <>{children}</>;
}
