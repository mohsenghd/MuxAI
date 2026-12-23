'use client';

import { Button, Dialog, DialogContent, type ButtonProps } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';

/** Read-only details, fetched only while open. */
export function ViewDialog({
  trigger,
  title,
  children,
  triggerProps,
}: {
  trigger: ReactNode;
  title: string;
  children: ReactNode;
  triggerProps?: Omit<ButtonProps, 'onClick' | 'children'>;
}) {
  const t = useTranslations('common');
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="ghost" {...triggerProps} onClick={() => setOpen(true)}>
        {trigger}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        {open && (
          <DialogContent title={title} closeLabel={t('close')}>
            {children}
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
