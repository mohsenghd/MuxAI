import { Card } from '@muxai/ui';
import type { ReactNode } from 'react';

export function Stats({ items }: { items: [label: string, value: ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {items.map(([label, value]) => (
        <Card key={label} className="min-w-0 p-4">
          <dt className="text-xs text-fg-muted">{label}</dt>
          <dd className="mt-1 text-lg font-semibold break-words tabular-nums">{value}</dd>
        </Card>
      ))}
    </dl>
  );
}
