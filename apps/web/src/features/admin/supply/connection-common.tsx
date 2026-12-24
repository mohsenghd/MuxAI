'use client';

// Phase 3 connections: reads and the pieces the wizard, the connection page and the account panel share.
import { supplierProfileSchema, supplyConnectionSchema, type SupplierProfileDto } from '@muxai/contracts';
import { Badge, EmptyState } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Construction } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { z } from 'zod';
import { ErrorState } from '@muxai/ui';
import { ApiError, apiData, apiPage } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';
import { BASE, seg } from './shared.tsx';

export const useProfiles = () =>
  useQuery({ queryKey: ['admin', 'supply', 'connection-profiles'], queryFn: () => apiData(`${BASE}/profiles`, z.array(supplierProfileSchema)), retry: false });
export const useConnection = (id: string) =>
  useQuery({ queryKey: ['admin', 'supply', 'connection', id], queryFn: () => apiData(`${BASE}/connections/${seg(id)}`, supplyConnectionSchema), retry: false });
export const fetchConnections = (cursor?: string) => apiPage(`${BASE}/connections`, supplyConnectionSchema, { cursor });

/** 404 = this build of the API has no such route yet; 503 = a part of it is not available. */
export const isAbsent = (error: unknown): boolean => error instanceof ApiError && (error.status === 404 || error.status === 503);

/** Nothing is shown in place of an answer the server did not give. */
export function Absent({ error, retry }: { error: unknown; retry?: () => void }) {
  const t = useTranslations('supply-connections.absent');
  const common = useTranslations('common');
  const message = useErrorMessage();
  if (!isAbsent(error))
    return <ErrorState title={t('failed')} description={message(error)} retryLabel={common('retry')} onRetry={() => retry?.()} />;
  return (
    <div className="rounded-lg border border-dashed border-border-strong bg-surface" data-testid="unavailable">
      <EmptyState icon={Construction} title={t('title')} description={t('body')} />
    </div>
  );
}

/** Text of the profile registry: the seller's documentation, in English as written. */
export function SellerText({ title, items }: { title: string; items: string[] }) {
  const t = useTranslations('supply-connections.wizard');
  if (items.length === 0) return null;
  return (
    <div className="text-sm">
      <p className="flex flex-wrap items-center gap-2 font-medium">
        {title} <Badge>{t('sellerDocumentation')}</Badge>
      </p>
      <ul dir="ltr" lang="en" className="list-disc ps-5 text-start text-fg-muted">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

export const useProfileName = () => (p: Pick<SupplierProfileDto, 'label'>, locale: string) => p.label[locale === 'fa' ? 'fa' : 'en'];

export function Note({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'warning' }) {
  return <p className={tone === 'warning' ? 'rounded-md bg-warning-soft px-3 py-2 text-sm text-warning' : 'text-sm text-fg-muted'}>{children}</p>;
}
