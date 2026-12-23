'use client';

import { Toaster as Sonner } from 'sonner';

export { toast } from 'sonner';

export function Toaster({ dir }: { dir: 'rtl' | 'ltr' }) {
  return (
    <Sonner
      dir={dir}
      position={dir === 'rtl' ? 'bottom-left' : 'bottom-right'}
      toastOptions={{
        classNames: {
          toast: '!font-sans !rounded-lg !border-border !bg-surface !text-fg !shadow-md',
          description: '!text-fg-muted',
        },
      }}
    />
  );
}
