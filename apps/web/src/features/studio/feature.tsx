'use client';

// A tab whose feature the plan lacks says so and offers nothing new; what the member already made
// stays listed, to download or delete. The server refuses the same requests; this only explains it.
import type { PlanTool, StudioContextDto } from '@muxai/contracts';
import { EmptyState } from '@muxai/ui';
import { Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';

export function PlanFeature({
  tool,
  context,
  children,
}: {
  tool: PlanTool;
  context: StudioContextDto;
  children: (locked: boolean) => ReactNode;
}) {
  const t = useTranslations('studio.feature');
  if (context.tools.includes(tool)) return children(false);
  const feature = t(`name.${tool}`);
  return (
    <div className="grid min-w-0 gap-3">
      <div className="rounded-lg border border-dashed border-border-strong bg-surface">
        <EmptyState
          icon={Lock}
          title={t(context.allowance ? 'notInPlan' : 'needsSeat', { feature })}
          description={t(context.allowance ? 'notInPlanBody' : 'needsSeatBody')}
        />
      </div>
      {children(true)}
    </div>
  );
}
