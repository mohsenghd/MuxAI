'use client';

import { EmptyState, Tabs, TabsContent, TabsList, TabsTrigger } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Construction } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { studioApi } from './api.ts';
import { Chat } from './chat.tsx';
import { Allowance } from './meta.tsx';
import { Playground } from './playground.tsx';

/** Listed so people know what is coming; they show no controls and no data. */
const LATER = ['compare', 'assistants', 'knowledge', 'image', 'audio', 'video'] as const;

function Studio({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('studio');
  const common = useTranslations('common');
  const context = useQuery({ queryKey: ['ws', workspaceId, 'studio', 'context'], queryFn: studioApi.context });
  return (
    <>
      <PageHeader title={t('title')} description={t('description')} />
      <QueryState query={context}>
        {(data) => (
          <div className="grid min-w-0 gap-3">
            <Allowance context={data} />
            <Tabs defaultValue="chat" className="min-w-0">
              <TabsList className="mb-3">
                <TabsTrigger value="chat">{t('tabs.chat')}</TabsTrigger>
                <TabsTrigger value="playground">{t('tabs.playground')}</TabsTrigger>
                {LATER.map((tab) => (
                  <TabsTrigger key={tab} value={tab}>
                    {t(`tabs.${tab}`)}
                  </TabsTrigger>
                ))}
              </TabsList>
              {/* Kept mounted so switching tabs does not discard a running or temporary chat. */}
              <TabsContent value="chat" forceMount className="data-[state=inactive]:hidden">
                <Chat workspaceId={workspaceId} context={data} />
              </TabsContent>
              <TabsContent value="playground" forceMount className="data-[state=inactive]:hidden">
                <Playground workspaceId={workspaceId} context={data} />
              </TabsContent>
              {LATER.map((tab) => (
                <TabsContent key={tab} value={tab}>
                  <div className="rounded-lg border border-dashed border-border-strong bg-surface">
                    <EmptyState icon={Construction} title={common('notAvailableTitle')} description={common('notAvailableBody')} />
                  </div>
                </TabsContent>
              ))}
            </Tabs>
          </div>
        )}
      </QueryState>
    </>
  );
}

export function StudioScreen() {
  return <RequireWorkspace>{(workspace) => <Studio workspaceId={workspace.id} />}</RequireWorkspace>;
}
