'use client';

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@muxai/ui';
import { useSearchParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { useUiLocale } from '@/lib/locale';

/** Secondary tabs, so the sidebar stays short. Only the open tab is mounted and fetches. */
export function SectionTabs({ label, tabs }: { label: string; tabs: [value: string, label: string, content: ReactNode][] }) {
  const locale = useUiLocale();
  // `?tab=<value>` lets another screen link to a tab.
  const linked = useSearchParams()?.get('tab');
  return (
    <Tabs defaultValue={tabs.some(([value]) => value === linked) ? linked! : tabs[0]![0]} dir={locale === 'fa' ? 'rtl' : 'ltr'} className="grid grid-cols-1 gap-4">
      <TabsList aria-label={label}>
        {tabs.map(([value, title]) => (
          <TabsTrigger key={value} value={value}>
            {title}
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map(([value, , content]) => (
        <TabsContent key={value} value={value} className="grid grid-cols-1 gap-4">
          {content}
        </TabsContent>
      ))}
    </Tabs>
  );
}
