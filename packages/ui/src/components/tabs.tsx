'use client';

import { Tabs as TabsPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '../lib/cn.ts';

export const Tabs = TabsPrimitive.Root;

export function TabsList({ className, ...props }: ComponentProps<typeof TabsPrimitive.List>) {
  // The baseline is an inset shadow, not a border: triggers can then sit on it without reaching
  // outside the box, which `overflow-x-auto` would turn into a vertical scrollbar.
  return (
    <TabsPrimitive.List
      className={cn('flex gap-1 overflow-x-auto shadow-[inset_0_-1px_0_var(--color-border)]', className)}
      {...props}
    />
  );
}
export function TabsTrigger({ className, ...props }: ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        'border-b-2 border-transparent px-3 py-2 text-sm font-medium whitespace-nowrap text-fg-muted data-[state=active]:border-accent data-[state=active]:text-fg focus-visible:-outline-offset-2',
        className,
      )}
      {...props}
    />
  );
}
export const TabsContent = TabsPrimitive.Content;
