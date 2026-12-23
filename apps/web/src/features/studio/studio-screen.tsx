'use client';

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { studioApi } from './api.ts';
import { Assistants } from './assistants.tsx';
import { Chat } from './chat.tsx';
import { PlanFeature } from './feature.tsx';
import { Knowledge } from './knowledge.tsx';
import { MediaStudio } from './media.tsx';
import { Compare } from './compare.tsx';
import { Allowance } from './meta.tsx';
import { Playground } from './playground.tsx';

function Studio({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('studio');
  const [tab, setTab] = useState('chat');
  const [start, setStart] = useState<{ assistantId: string; at: number } | null>(null);
  const context = useQuery({ queryKey: ['ws', workspaceId, 'studio', 'context'], queryFn: studioApi.context });
  return (
    <>
      <PageHeader title={t('title')} description={t('description')} />
      <QueryState query={context}>
        {(data) => (
          <div className="grid min-w-0 gap-3">
            <Allowance context={data} />
            <Tabs value={tab} onValueChange={setTab} className="min-w-0">
              <TabsList className="mb-3">
                <TabsTrigger value="chat">{t('tabs.chat')}</TabsTrigger>
                <TabsTrigger value="playground">{t('tabs.playground')}</TabsTrigger>
                <TabsTrigger value="compare">{t('tabs.compare')}</TabsTrigger>
                <TabsTrigger value="assistants">{t('tabs.assistants')}</TabsTrigger>
                <TabsTrigger value="knowledge">{t('tabs.knowledge')}</TabsTrigger>
                <TabsTrigger value="image">{t('tabs.image')}</TabsTrigger>
                <TabsTrigger value="audio">{t('tabs.audio')}</TabsTrigger>
                <TabsTrigger value="video">{t('tabs.video')}</TabsTrigger>
              </TabsList>
              {/* Kept mounted so switching tabs does not discard a running or temporary chat. */}
              <TabsContent value="chat" forceMount className="data-[state=inactive]:hidden">
                <Chat workspaceId={workspaceId} context={data} start={start} />
              </TabsContent>
              <TabsContent value="playground" forceMount className="data-[state=inactive]:hidden">
                <Playground workspaceId={workspaceId} context={data} />
              </TabsContent>
              <TabsContent value="compare" forceMount className="data-[state=inactive]:hidden">
                <Compare workspaceId={workspaceId} context={data} />
              </TabsContent>
              <TabsContent value="assistants">
                <PlanFeature tool="assistants" context={data}>
                  {(locked) => (
                    <Assistants
                      workspaceId={workspaceId}
                      context={data}
                      locked={locked}
                      onChat={(assistantId) => {
                        setStart({ assistantId, at: Date.now() });
                        setTab('chat');
                      }}
                    />
                  )}
                </PlanFeature>
              </TabsContent>
              <TabsContent value="knowledge">
                <PlanFeature tool="knowledge" context={data}>
                  {(locked) => <Knowledge workspaceId={workspaceId} locked={locked} />}
                </PlanFeature>
              </TabsContent>
              <TabsContent value="image">
                <PlanFeature tool="image" context={data}>
                  {(locked) => <MediaStudio workspaceId={workspaceId} context={data} operation="image" locked={locked} />}
                </PlanFeature>
              </TabsContent>
              <TabsContent value="audio" className="grid gap-4">
                <PlanFeature tool="audio" context={data}>
                  {(locked) => (
                    <>
                      <MediaStudio workspaceId={workspaceId} context={data} operation="speech" locked={locked} />
                      <MediaStudio workspaceId={workspaceId} context={data} operation="transcription" locked={locked} />
                    </>
                  )}
                </PlanFeature>
              </TabsContent>
              <TabsContent value="video">
                <PlanFeature tool="video" context={data}>
                  {(locked) => <MediaStudio workspaceId={workspaceId} context={data} operation="video" locked={locked} />}
                </PlanFeature>
              </TabsContent>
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
