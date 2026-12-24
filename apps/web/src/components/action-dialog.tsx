'use client';

import { ApiError } from '@/lib/api/client';

// One dialog for every "fill a few fields and send" action. The body built from the fields is
// validated with the contract's request schema before it is sent.
import { formatNanoUsd, usdDecimalToNano } from '@muxai/contracts';
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  Field,
  formatCalendarDate,
  formatDateTime,
  Input,
  normalizeDigits,
  Select,
  Textarea,
  toast,
  type ButtonProps,
  type UiLocale,
} from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import type { z } from 'zod';
import { changedFields } from './changed-fields.ts';
import { FailureText } from './failure-text.tsx';
import { invalidPaths, useErrorMessage } from '@/lib/errors';
import { RefusalAccountLink } from './refusal-account.tsx';
import { useUiLocale } from '@/lib/locale';
import { priceViolations, PriceViolations, type PriceViolation } from './price-violations.tsx';

export type FieldValue = string | boolean | string[];
export type Values = Record<string, FieldValue>;

export interface FieldDef {
  name: string;
  label: string;
  type?: 'text' | 'email' | 'password' | 'number' | 'money' | 'textarea' | 'select' | 'checkbox' | 'date' | 'datetime-local' | 'multi';
  options?: { value: string; label: string }[];
  /** A select whose options depend on what is chosen in the form. */
  optionsFor?: (values: Values) => { value: string; label: string }[];
  hint?: string;
  /** Latin content (URLs, IDs, references) typed left to right. */
  ltr?: boolean;
  visible?: (values: Values) => boolean;
  /** Hint that depends on what is chosen in the form. */
  hintFor?: (values: Values) => ReactNode;
  /** Shown instead of the generic text when the value is rejected. */
  invalidMessage?: string;
  /** Error codes that are about this field: their sentence is shown here instead of above the button. */
  refusals?: readonly string[];
}

/** Typed text of a field, with Persian digits converted. */
export const text = (values: Values, name: string): string => String(values[name] ?? '').trim();
export const digits = (values: Values, name: string): string => normalizeDigits(text(values, name));

/** A typed USD amount as the nine-digit wire string; invalid input is passed on so the schema rejects it. */
export function money(values: Values, name: string): string {
  const input = digits(values, name);
  try {
    return formatNanoUsd(usdDecimalToNano(input));
  } catch {
    return input;
  }
}

/** Whole number for an integer field, or null when left empty. */
export function integer(values: Values, name: string): number | null {
  const input = digits(values, name);
  return input === '' ? null : Number(input);
}

/** Percent typed by a person ("9.25") to basis points without floating point; NaN when invalid. */
export function bps(values: Values, name: string): number | null {
  const input = digits(values, name);
  if (input === '') return null;
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(input);
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : Number.NaN;
}

export function isoOrNull(values: Values, name: string): string | null {
  const input = text(values, name);
  if (!input) return null;
  const date = new Date(input.length === 10 ? `${input}T23:59:59` : input);
  return Number.isNaN(date.getTime()) ? input : date.toISOString();
}

/** A selected date in the calendar of the language (the input itself is Gregorian). */
function chosenDate(type: FieldDef['type'], value: string, locale: UiLocale): string | undefined {
  if (!value) return undefined;
  if (type === 'date') return formatCalendarDate(value, locale);
  if (type === 'datetime-local' && !Number.isNaN(Date.parse(value))) return formatDateTime(new Date(value).toISOString(), locale);
  return undefined;
}

export interface ActionDialogProps<R> {
  trigger: ReactNode;
  testId?: string;
  triggerProps?: Omit<ButtonProps, 'onClick' | 'children'>;
  title: string;
  description?: ReactNode;
  fields: FieldDef[];
  initial?: Values;
  /** `idempotencyKey` is created once per opened dialog, so a repeated submit is safe. */
  toBody: (values: Values, idempotencyKey: string) => unknown;
  schema?: z.ZodType;
  submit: (body: never) => Promise<R>;
  submitLabel: string;
  danger?: boolean;
  success?: string;
  /** An edit form: only changed fields are sent, and an untouched form closes without a request. */
  changesOnly?: boolean;
  /** When given, the response stays on screen (one-time links and secrets) instead of closing. */
  result?: (response: R) => ReactNode;
  onDone?: (response: R) => void;
  /** Other fields to fill in when one changes, e.g. a documented default address. */
  derive?: (name: string, value: FieldValue) => Values;
  /** A further step offered for a refusal; it replaces the form and gets the refused request. */
  recover?: (error: unknown, body: unknown, close: () => void) => ReactNode | null;
  /** False when nothing on screen may be fetched again, e.g. the submit spends a one-time token. */
  refresh?: boolean;
}

function initialValues(fields: FieldDef[], initial: Values = {}): Values {
  return Object.fromEntries(
    fields.map((f) => [f.name, initial[f.name] ?? (f.type === 'checkbox' ? false : f.type === 'multi' ? [] : '')]),
  );
}

export function ActionDialog<R>(props: ActionDialogProps<R>) {
  const t = useTranslations('common');
  const [open, setOpen] = useState(false);
  const [session, setSession] = useState(0);
  return (
    <>
      <Button
        {...props.triggerProps}
        data-testid={props.testId}
        onClick={() => {
          setSession((n) => n + 1);
          setOpen(true);
        }}
      >
        {props.trigger}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        {open && (
          <DialogContent
            title={props.title}
            description={props.description}
            closeLabel={t('close')}
            onInteractOutside={(event) => event.preventDefault()}
          >
            <ActionForm key={session} {...props} close={() => setOpen(false)} />
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function ActionForm<R>({ close, ...props }: ActionDialogProps<R> & { close: () => void }) {
  const t = useTranslations('common');
  const locale = useUiLocale();
  const message = useErrorMessage();
  const client = useQueryClient();
  const prefix = useId();
  const [values, setValues] = useState(() => initialValues(props.fields, props.initial));
  // As loaded when the dialog opened: a later refetch must not make an untouched field look changed.
  const [loaded] = useState(values);
  const [key] = useState(() => crypto.randomUUID());
  const [invalid, setInvalid] = useState<string[]>([]);
  const [refused, setRefused] = useState<{ name: string; text: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [violations, setViolations] = useState<PriceViolation[]>([]);
  const [busy, setBusy] = useState(false);
  const [response, setResponse] = useState<{ value: R } | null>(null);
  const [cause, setCause] = useState<unknown>(null);
  const [recovery, setRecovery] = useState<ReactNode>(null);
  const set = (name: string, value: FieldValue) =>
    setValues((v) => ({ ...v, [name]: value, ...props.derive?.(name, value) }));

  const fieldsAt = (paths: string[]) =>
    props.fields.map((f) => f.name).filter((n) => paths.some((p) => p === n || p.startsWith(`${n}.`) || p.endsWith(`.${n}`)));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setFailure(null);
    setCause(null);
    setViolations([]);
    setInvalid([]);
    setRefused(null);
    let body = props.toBody(values, key);
    if (props.changesOnly) {
      const changed = changedFields(body as object, props.toBody(loaded, key) as object);
      if (Object.keys(changed).length === 0) return close();
      body = changed;
    }
    const parsed = props.schema?.safeParse(body);
    if (parsed && !parsed.success) {
      const names = parsed.error.issues.map((i) => i.path.join('.'));
      const known = fieldsAt(names);
      setInvalid(known);
      if (known.length === 0) setFailure(t('invalidInput'));
      return;
    }
    setBusy(true);
    try {
      // The secret or link in a response is held only in this component's state.
      const value = await props.submit(body as never);
      if (props.refresh !== false) await client.invalidateQueries();
      props.onDone?.(value);
      if (props.success) toast.success(props.success);
      if (props.result) setResponse({ value });
      else close();
    } catch (error) {
      const step = props.recover?.(error, body, close);
      if (step) return setRecovery(step);
      const at = props.fields.find((f) => error instanceof ApiError && f.refusals?.includes(error.code));
      if (at) return setRefused({ name: at.name, text: message(error) });
      setCause(error);
      setFailure(message(error));
      setViolations(priceViolations(error));
      // A refusal that is not a validation error can name the field it is about.
      const named = error instanceof ApiError && typeof error.details?.field === 'string' ? [error.details.field] : [];
      setInvalid(fieldsAt([...invalidPaths(error), ...named]));
    } finally {
      setBusy(false);
    }
  };

  if (response && props.result) {
    return (
      <div className="grid gap-4">
        {props.result(response.value)}
        <Button onClick={close}>{t('done')}</Button>
      </div>
    );
  }

  if (recovery) return <>{recovery}</>;

  return (
    <form className="grid gap-4" noValidate onSubmit={submit}>
      {props.fields
        .filter((f) => f.visible?.(values) ?? true)
        .map((field) => {
          const id = `${prefix}-${field.name}`;
          const error =
            refused?.name === field.name ? refused.text : invalid.includes(field.name) ? (field.invalidMessage ?? t('invalidField')) : undefined;
          const common = { id, name: field.name, 'aria-invalid': error ? true : undefined };
          const value = values[field.name]!;
          // Checkboxes and lists are not inside a `Field`, so they are tied to their texts here.
          const hintId = field.hint ? `${id}-hint` : undefined;
          const errorId = error ? `${id}-error` : undefined;
          const describedBy = [errorId, hintId].filter(Boolean).join(' ') || undefined;
          if (field.type === 'checkbox') {
            return (
              <label key={field.name} className="flex items-start gap-2">
                <Checkbox
                  {...common}
                  aria-labelledby={`${id}-label`}
                  aria-describedby={describedBy}
                  className="mt-1"
                  checked={value === true}
                  onChange={(e) => set(field.name, e.target.checked)}
                />
                <span>
                  <span id={`${id}-label`}>{field.label}</span>
                  {field.hint && <span id={hintId} className="block text-xs text-fg-muted">{field.hint}</span>}
                  {error && <span id={errorId} role="alert" className="block text-xs text-danger">{error}</span>}
                </span>
              </label>
            );
          }
          if (field.type === 'multi') {
            const selected = value as string[];
            return (
              <fieldset key={field.name} aria-describedby={describedBy}>
                <legend className="mb-1 font-medium">{field.label}</legend>
                <div className="max-h-40 overflow-y-auto rounded-md border border-border p-2">
                  {field.options?.map((o) => (
                    <label key={o.value} className="flex items-center gap-2 py-1">
                      <Checkbox
                        aria-invalid={error ? true : undefined}
                        checked={selected.includes(o.value)}
                        onChange={(e) =>
                          set(field.name, e.target.checked ? [...selected, o.value] : selected.filter((x) => x !== o.value))
                        }
                      />
                      <bdi>{o.label}</bdi>
                    </label>
                  ))}
                  {!field.options?.length && <p className="text-fg-muted">{t('noOptions')}</p>}
                </div>
                {field.hint && <p id={hintId} className="text-xs text-fg-muted">{field.hint}</p>}
                {error && <p id={errorId} role="alert" className="text-xs text-danger">{error}</p>}
              </fieldset>
            );
          }
          const onChange = (e: { target: { value: string } }) => set(field.name, e.target.value);
          return (
            <Field
              key={field.name}
              id={id}
              label={field.label}
              hint={chosenDate(field.type, value as string, locale) ?? field.hintFor?.(values) ?? field.hint}
              error={error}
            >
              {field.type === 'select' ? (
                <Select {...common} value={value as string} onChange={onChange}>
                  {(field.optionsFor?.(values) ?? field.options)?.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              ) : field.type === 'textarea' ? (
                <Textarea {...common} value={value as string} onChange={onChange} />
              ) : (
                <Input
                  {...common}
                  type={field.type === 'money' || field.type === 'number' ? 'text' : (field.type ?? 'text')}
                  inputMode={field.type === 'money' ? 'decimal' : field.type === 'number' ? 'numeric' : undefined}
                  dir={field.ltr || ['money', 'number', 'email', 'password', 'date', 'datetime-local'].includes(field.type ?? '') ? 'ltr' : undefined}
                  autoComplete={field.type === 'password' ? 'new-password' : 'off'}
                  value={value as string}
                  onChange={onChange}
                />
              )}
            </Field>
          );
        })}
      {failure && (
        <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
          <FailureText text={failure} />
        </p>
      )}
      <RefusalAccountLink error={cause} />
      <PriceViolations violations={violations} />
      <Button type="submit" data-testid={props.testId && `${props.testId}-submit`} variant={props.danger ? 'danger' : 'primary'} loading={busy}>
        {props.submitLabel}
      </Button>
    </form>
  );
}
