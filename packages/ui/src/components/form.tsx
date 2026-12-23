'use client';

import { Label as LabelPrimitive } from 'radix-ui';
import { createContext, useContext, type ComponentProps, type ReactNode } from 'react';
import { cn } from '../lib/cn.ts';

const control =
  'w-full rounded-md border border-border-strong bg-surface text-sm text-fg shadow-xs placeholder:text-fg-muted disabled:cursor-not-allowed disabled:opacity-55 aria-invalid:border-danger';

/** What a `Field` tells the control whose id it labels. */
const FieldContext = createContext<{ id: string; describedBy: string | undefined; invalid: boolean } | null>(null);

/**
 * Ties a control to the hint and error of its `Field`. Only the control carrying the field's id is
 * touched; what the caller set itself is kept.
 */
function useFieldAria<P extends ComponentProps<'input'> | ComponentProps<'textarea'> | ComponentProps<'select'>>(props: P): P {
  const field = useContext(FieldContext);
  if (!field || props.id !== field.id) return props;
  const describedBy = [props['aria-describedby'], field.describedBy].filter(Boolean).join(' ') || undefined;
  // A form that did not mark the control itself keeps its border as it was: the attribute is for
  // assistive technology.
  const added = field.invalid && props['aria-invalid'] === undefined;
  return {
    ...props,
    'aria-describedby': describedBy,
    'aria-invalid': field.invalid ? true : props['aria-invalid'],
    className: added ? cn(props.className, 'aria-invalid:border-border-strong') : props.className,
  };
}

export function Input(own: ComponentProps<'input'>) {
  const { className, ...props } = useFieldAria(own);
  return <input className={cn(control, 'h-9 px-3', className)} {...props} />;
}

export function Textarea(own: ComponentProps<'textarea'>) {
  const { className, ...props } = useFieldAria(own);
  return <textarea className={cn(control, 'min-h-20 px-3 py-2', className)} {...props} />;
}

/** Native select: fully keyboard accessible and mirrors correctly in RTL. */
export function Select(own: ComponentProps<'select'>) {
  const { className, ...props } = useFieldAria(own);
  return <select className={cn(control, 'h-9 px-2', className)} {...props} />;
}

export function Checkbox(own: Omit<ComponentProps<'input'>, 'type'>) {
  const { className, ...props } = useFieldAria(own);
  return <input type="checkbox" className={cn('size-4 shrink-0 accent-accent', className)} {...props} />;
}

export function Label({ className, ...props }: ComponentProps<typeof LabelPrimitive.Root>) {
  return <LabelPrimitive.Root className={cn('text-sm font-medium', className)} {...props} />;
}

/** Label, control, hint and error message wired together for screen readers. */
export function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
}) {
  const describedBy = [error && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(' ') || undefined;
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <FieldContext value={{ id, describedBy, invalid: Boolean(error) }}>{children}</FieldContext>
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-fg-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
