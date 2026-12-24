'use client';

import type { StudioModelDto } from '@muxai/contracts';
import { Select } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import type { ComponentProps } from 'react';

type Listed = Pick<StudioModelDto, 'id' | 'displayName' | 'unavailable'>;

/** The model to start with: one that can answer, when there is one. */
export const firstUsable = (models: readonly Listed[]): string =>
  (models.find((m) => !m.unavailable) ?? models[0])?.id ?? '';

export function ModelSelect({
  models,
  ...props
}: Omit<ComponentProps<typeof Select>, 'children'> & { models: readonly Listed[] }) {
  const t = useTranslations('studio.modelUnavailable');
  return (
    <Select dir="ltr" {...props}>
      {models.map((model) => (
        <option key={model.id} value={model.id} disabled={!!model.unavailable}>
          {model.unavailable
            ? `${model.displayName} (${t(`${model.unavailable}.short`)})`
            : model.displayName}
        </option>
      ))}
    </Select>
  );
}

/** Said before anything is sent, when the chosen model cannot answer in Studio. */
export function ModelUnavailable({ model, id }: { model: Listed | undefined; id?: string }) {
  const t = useTranslations('studio.modelUnavailable');
  if (!model?.unavailable) return null;
  return (
    <p
      id={id}
      role="status"
      className="rounded-md border border-dashed border-border-strong px-3 py-2 text-sm"
    >
      {t(`${model.unavailable}.notice`)}
    </p>
  );
}
