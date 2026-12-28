'use client';

import {
  adminModelDtoSchema,
  adminWorkspaceDtoSchema,
  providerDtoSchema,
  supplierAgreementSchema,
  supplierSchema,
  supplyAccountSchema,
  SUPPLY_ADMIN_BASE,
  type AllowedAction,
  type ReasonCode,
} from '@muxai/contracts';
import { Badge, Button, normalizeDigits, type BadgeTone } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useId, type ReactNode } from 'react';
import { z } from 'zod';
import { text, type Values } from '@/components/action-dialog';
import { apiAllPages, apiData } from '@/lib/api/client';
import { useReason } from '@/lib/reasons';

export const BASE = SUPPLY_ADMIN_BASE;
export const seg = encodeURIComponent;
export const okSchema = z.object({ ok: z.boolean() });

const TONES: Record<string, BadgeTone> = {
  ACTIVE: 'success', APPROVED: 'success', READY: 'success',
  PENDING_SETUP: 'warning', PENDING_VERIFICATION: 'warning', LIMITED: 'warning', AWAITING_RESET: 'warning', DEGRADED: 'warning', EXPIRING: 'warning', PAUSED: 'warning', MAINTENANCE: 'warning',
  SUSPENDED: 'danger', TERMINATED: 'danger', EXPIRED: 'danger', QUOTA_EXHAUSTED: 'danger',
};

/** Translation of a server enum value (messages/…/supply.json, "values"). */
export function useValueLabel() {
  const t = useTranslations('supply.values');
  return (value: string) => (t.has(value) ? t(value) : value);
}

export function SupplyStatus({ value }: { value: string }) {
  const label = useValueLabel();
  return <Badge tone={TONES[value] ?? 'neutral'}>{label(value)}</Badge>;
}

export function useReasonText() {
  const t = useTranslations('supply.reasons');
  const sentence = useReason();
  return (reason: ReasonCode | undefined): string => (reason && sentence(reason)) ?? t('unknown');
}

export const actionOf = (actions: AllowedAction[], name: string) => actions.find((a) => a.action === name);

/**
 * Renders `children` when the server allows the action. When it does not, a disabled button with
 * the reason in text. An action the server does not list is not shown.
 */
export function Gate({ actions, action, label, children }: { actions: AllowedAction[]; action: string; label: string; children: ReactNode }) {
  const found = actionOf(actions, action);
  const reason = useReasonText();
  const id = useId();
  if (!found) return null;
  if (found.allowed) return <>{children}</>;
  return (
    <span className="grid max-w-56 min-w-40 gap-0.5 whitespace-normal" data-gated>
      <Button size="sm" variant="secondary" disabled aria-describedby={id}>
        {label}
      </Button>
      <span id={id} className="text-xs text-fg-muted">
        {reason(found.disabledReason)}
      </span>
    </span>
  );
}

/** Label and value pairs. */
export function Facts({ rows }: { rows: [label: string, value: ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[minmax(8rem,auto)_minmax(0,1fr)]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-fg-muted">{label}</dt>
          <dd className="min-w-0 break-words">{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Comma, Persian comma or newline separated entries. */
export const list = (values: Values, name: string): string[] =>
  text(values, name)
    .split(/[,،\n]/)
    .map((v) => v.trim())
    .filter(Boolean);

export const orNull = (values: Values, name: string): string | null => text(values, name) || null;

/** A typed decimal with Persian digits and separators removed, as the wire string. */
export const decimal = (values: Values, name: string): string =>
  normalizeDigits(text(values, name)).replace(/[,٬]/g, '').replace('٫', '.');

/** ISO time to the value of a datetime-local input, in the viewer's zone. */
export function localInput(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

// Keep older suppliers, agreements and accounts selectable across page boundaries.
export const useSuppliers = () =>
  useQuery({ queryKey: ['admin', 'supply', 'supplier-options'], queryFn: async ({ signal }) => (await apiAllPages(`${BASE}/suppliers`, supplierSchema, {}, signal)).data });
export const useAgreements = () =>
  useQuery({ queryKey: ['admin', 'supply', 'agreement-options'], queryFn: async ({ signal }) => (await apiAllPages(`${BASE}/agreements`, supplierAgreementSchema, {}, signal)).data });
export const useAccountOptions = () =>
  useQuery({ queryKey: ['admin', 'supply', 'account-options'], queryFn: async ({ signal }) => (await apiAllPages(`${BASE}/accounts`, supplyAccountSchema, {}, signal)).data });
export const useProviders = () =>
  useQuery({ queryKey: ['admin', 'providers'], queryFn: () => apiData('/api/admin/providers', z.array(providerDtoSchema)) });
export const useAdminModels = () =>
  useQuery({ queryKey: ['admin', 'models'], queryFn: () => apiData('/api/admin/models', z.array(adminModelDtoSchema)) });
export const useWorkspaces = () =>
  useQuery({ queryKey: ['admin', 'supply', 'workspace-options'], queryFn: async ({ signal }) => (await apiAllPages('/api/admin/workspaces', adminWorkspaceDtoSchema, {}, signal)).data });

/** Supply behind the synthetic (or a demo) connection is always labelled, wherever it is listed. */
export function SyntheticBadge({ providerId }: { providerId: string }) {
  const t = useTranslations('supply.common');
  const provider = useProviders().data?.find((p) => p.id === providerId);
  if (!provider || (!provider.demo && provider.kind !== 'synthetic_subscription')) return null;
  return <Badge tone="warning">{t('synthetic')}</Badge>;
}

export const options = <T,>(rows: T[] | undefined, value: (row: T) => string, label: (row: T) => string) =>
  (rows ?? []).map((row) => ({ value: value(row), label: label(row) }));
