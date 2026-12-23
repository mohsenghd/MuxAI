'use client';

import { Check, X } from 'lucide-react';
import { AlertDialog as Alert, Dialog as Modal, DropdownMenu as Menu, Tooltip as Tip } from 'radix-ui';
import { useRef, type ComponentProps, type ReactNode } from 'react';
import { cn } from '../lib/cn.ts';

const overlay = 'fixed inset-0 z-40 bg-black/40';
const panel =
  'fixed start-1/2 top-1/2 z-50 max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-surface p-5 shadow-md ltr:-translate-x-1/2 rtl:translate-x-1/2';

/**
 * Radix returns focus to a dialog's Trigger. These dialogs are mostly opened from state, without
 * one, so the element that had focus when the dialog took it is remembered and given it back.
 */
function useReturnFocus() {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus: () => {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    },
    onCloseAutoFocus: (event: Event) => {
      if (!opener.current?.isConnected || opener.current === document.body) return;
      event.preventDefault();
      opener.current.focus();
    },
  };
}

export const Dialog = Modal.Root;
export const DialogTrigger = Modal.Trigger;
export const DialogClose = Modal.Close;

export function DialogContent({
  title,
  description,
  closeLabel,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof Modal.Content>, 'title'> & { title: ReactNode; description?: ReactNode; closeLabel: string }) {
  const focus = useReturnFocus();
  return (
    <Modal.Portal>
      <Modal.Overlay className={overlay} />
      <Modal.Content className={cn(panel, className)} {...(description ? {} : { 'aria-describedby': undefined })} {...focus} {...props}>
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <Modal.Title className="text-base font-semibold">{title}</Modal.Title>
            {description && <Modal.Description className="text-sm text-fg-muted">{description}</Modal.Description>}
          </div>
          <Modal.Close aria-label={closeLabel} className="rounded-sm p-1 text-fg-muted hover:bg-surface-muted">
            <X className="size-4" aria-hidden="true" />
          </Modal.Close>
        </div>
        {children}
      </Modal.Content>
    </Modal.Portal>
  );
}

/** Confirmation for destructive and financial actions. */
export const AlertDialog = Alert.Root;
export const AlertDialogTrigger = Alert.Trigger;
export const AlertDialogCancel = Alert.Cancel;

export function AlertDialogContent({
  title,
  description,
  children,
}: {
  title: ReactNode;
  description: ReactNode;
  children: ReactNode;
}) {
  const focus = useReturnFocus();
  return (
    <Alert.Portal>
      <Alert.Overlay className={overlay} />
      <Alert.Content className={panel} {...focus}>
        <Alert.Title className="text-base font-semibold">{title}</Alert.Title>
        <Alert.Description asChild>
          <div className="mt-1 text-sm text-fg-muted">{description}</div>
        </Alert.Description>
        <div className="mt-5 flex flex-wrap justify-end gap-2">{children}</div>
      </Alert.Content>
    </Alert.Portal>
  );
}

export const DropdownMenu = Menu.Root;
export const DropdownMenuTrigger = Menu.Trigger;

export function DropdownMenuContent({ className, ...props }: ComponentProps<typeof Menu.Content>) {
  return (
    <Menu.Portal>
      <Menu.Content
        sideOffset={6}
        className={cn('z-50 min-w-48 rounded-lg border border-border bg-surface p-1 shadow-md', className)}
        {...props}
      />
    </Menu.Portal>
  );
}

export function DropdownMenuItem({ className, ...props }: ComponentProps<typeof Menu.Item>) {
  return (
    <Menu.Item
      className={cn(
        'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none select-none data-[highlighted]:bg-surface-muted [&_svg]:size-4',
        className,
      )}
      {...props}
    />
  );
}

export const DropdownMenuRadioGroup = Menu.RadioGroup;

export function DropdownMenuRadioItem({ className, children, ...props }: ComponentProps<typeof Menu.RadioItem>) {
  return (
    <Menu.RadioItem
      className={cn(
        'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none select-none data-[highlighted]:bg-surface-muted [&_svg]:size-4',
        className,
      )}
      {...props}
    >
      {children}
      <Menu.ItemIndicator className="ms-auto">
        <Check aria-hidden="true" />
      </Menu.ItemIndicator>
    </Menu.RadioItem>
  );
}

export function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof Menu.Label>) {
  return <Menu.Label className={cn('px-2 py-1.5 text-xs text-fg-muted', className)} {...props} />;
}

export function DropdownMenuSeparator() {
  return <Menu.Separator className="my-1 h-px bg-border" />;
}

export const TooltipProvider = Tip.Provider;

export function Tooltip({ content, children }: { content: ReactNode; children: ReactNode }) {
  return (
    <Tip.Root>
      <Tip.Trigger asChild>{children}</Tip.Trigger>
      <Tip.Portal>
        <Tip.Content sideOffset={6} className="z-50 max-w-xs rounded-md bg-fg px-2 py-1 text-xs text-surface">
          {content}
        </Tip.Content>
      </Tip.Portal>
    </Tip.Root>
  );
}
