'use client';

import type { RowResult } from '@muxai/contracts';
import { formatInteger } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { AccountLink } from '@/components/refusal-account';
import { useUiLocale } from '@/lib/locale';
import { useReason } from '@/lib/reasons';

export const rowResultsSchema = z.array(
  z.object({ row: z.number(), ok: z.boolean(), id: z.string().optional(), code: z.string().optional(), field: z.string().optional(), accountId: z.string().optional() }),
);

/** A row code is an error code or a refusal reason; an unknown one is shown as it is. */
export function useRowCode() {
  const t = useTranslations('supply.rowCodes');
  const errors = useTranslations('errors');
  const reason = useReason();
  return (code: string) => (t.has(code) ? t(code) : (reason({ code }) ?? (errors.has(code) ? errors(code) : code)));
}

export function RowResults({ rows, name }: { rows: RowResult[]; name?: (row: RowResult) => string | undefined }) {
  const t = useTranslations('supply.rowCodes');
  const code = useRowCode();
  const locale = useUiLocale();
  // A live region announces only what changes after it exists, so it is filled after mounting.
  const [summary, setSummary] = useState('');
  const failed = rows.filter((r) => !r.ok).length;
  const text = t('summary', { ok: formatInteger(rows.length - failed, locale), failed: formatInteger(failed, locale) });
  useEffect(() => setSummary(text), [text]);
  return (
    <div className="grid gap-2">
    <p role="status" className="text-sm font-medium">
      {summary}
    </p>
    <ul className="max-h-60 divide-y divide-border overflow-y-auto rounded-md border border-border text-sm" data-testid="row-results">
      {rows.map((r) => (
        <li key={r.row} className="flex flex-wrap justify-between gap-2 px-3 py-1.5">
          <bdi>{name?.(r) ?? t('row', { row: formatInteger(r.row, locale) })}</bdi>
          <span className={r.ok ? 'text-success' : 'text-danger'}>
            {r.code ? code(r.code) : t('ok')}
            {r.field && <bdi dir="ltr"> ({r.field})</bdi>}
          </span>
          {r.accountId && (
            <span className="basis-full">
              <AccountLink id={r.accountId} />
            </span>
          )}
        </li>
      ))}
    </ul>
    </div>
  );
}
