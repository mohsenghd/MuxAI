'use client';

import type { StudioModelDto } from '@muxai/contracts';
import { Select } from '@muxai/ui';
import type { ComponentProps } from 'react';

export function ModelSelect({
  models,
  ...props
}: Omit<ComponentProps<typeof Select>, 'children'> & { models: StudioModelDto[] }) {
  return (
    <Select dir="ltr" {...props}>
      {models.map((model) => (
        <option key={model.id} value={model.id}>
          {model.displayName}
        </option>
      ))}
    </Select>
  );
}
