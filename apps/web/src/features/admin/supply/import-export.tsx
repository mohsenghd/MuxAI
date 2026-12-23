'use client';

import {
  SUPPLY_IMPORT_COLUMNS,
  SUPPLY_IMPORT_REQUIRED,
  type SupplyImportResultDto,
} from '@muxai/contracts';
import { Badge, Button, Dialog, DialogContent, formatInteger, Ltr, toast } from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { z } from 'zod';
import { API_URL, ApiError, apiData } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { RowResults, rowResultsSchema } from './row-results.tsx';
import { BASE } from './shared.tsx';

const resultSchema = z.object({ dryRun: z.boolean(), created: z.number(), unchanged: z.number(), failed: z.number(), rows: rowResultsSchema });

function ImportForm({ close }: { close: () => void }) {
  const t = useTranslations('supply.import');
  const message = useErrorMessage();
  const locale = useUiLocale();
  const client = useQueryClient();
  const [csv, setCsv] = useState<string | null>(null);
  const [checked, setChecked] = useState<SupplyImportResultDto | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const n = (value: number) => formatInteger(value, locale);

  const fileError = (error: unknown) => {
    if (error instanceof ApiError && error.code.startsWith('CSV_') && t.has(`fileErrors.${error.code}`)) {
      const d = error.details ?? {};
      return t(`fileErrors.${error.code}`, { line: String(d.line ?? ''), column: String(d.column ?? ''), max: String(d.max ?? '') });
    }
    return message(error);
  };

  const send = async (dryRun: boolean) => {
    if (csv === null) return;
    setBusy(true);
    setFailure(null);
    try {
      const result: SupplyImportResultDto = await apiData(`${BASE}/accounts/import`, resultSchema, { method: 'POST', body: { csv, dryRun } });
      setChecked(result);
      if (!dryRun) await client.invalidateQueries();
    } catch (error) {
      // Only a failed dry run makes the shown result wrong; a refused import changed nothing.
      if (dryRun) setChecked(null);
      setFailure(fileError(error));
    } finally {
      setBusy(false);
    }
  };

  const imported = checked !== null && !checked.dryRun;
  return (
    <div className="grid gap-3 text-sm">
      <ul id={`${id}-hint`} className="grid gap-1 rounded-md border border-border p-3 text-xs">
        <li>{t('secretColumns')}</li>
        <li className="font-medium">{t('noPasswords')}</li>
        <li>
          {t('required')} <Ltr className="break-all">{SUPPLY_IMPORT_REQUIRED.join(', ')}</Ltr>
        </li>
        <li>
          <details>
            <summary className="cursor-pointer">{t('allColumns')}</summary>
            <Ltr className="break-all">{SUPPLY_IMPORT_COLUMNS.join(', ')}</Ltr>
          </details>
        </li>
      </ul>
      <label className="grid gap-1.5 font-medium">
        {t('file')}
        <input
          type="file"
          accept=".csv,text/csv"
          data-testid="import-file"
          aria-describedby={failure ? `${id}-error ${id}-hint` : `${id}-hint`}
          aria-invalid={failure ? true : undefined}
          onChange={(e) => {
            setChecked(null);
            setFailure(null);
            const file = e.target.files?.[0];
            if (!file) return setCsv(null);
            void file.text().then(setCsv);
          }}
        />
      </label>
      {failure && (
        <p id={`${id}-error`} role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
          {failure}
        </p>
      )}
      {checked && (
        <div className="grid gap-2" role="status">
          <p className="font-medium">{checked.dryRun ? t('dryRunResult') : t('importResult')}</p>
          <p className="flex flex-wrap gap-2">
            <Badge tone="success">{t(checked.dryRun ? 'wouldCreate' : 'created', { count: n(checked.created) })}</Badge>
            <Badge>{t('unchanged', { count: n(checked.unchanged) })}</Badge>
            <Badge tone={checked.failed ? 'danger' : 'neutral'}>{t('failed', { count: n(checked.failed) })}</Badge>
          </p>
          <RowResults rows={checked.rows} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" disabled={csv === null || imported} loading={busy} onClick={() => void send(true)}>
          {t('dryRun')}
        </Button>
        <Button disabled={!checked || !checked.dryRun || checked.created === 0} loading={busy} onClick={() => void send(false)}>
          {t('import')}
        </Button>
        {imported && (
          <Button variant="secondary" onClick={close}>
            {t('close')}
          </Button>
        )}
        {!checked && <span className="text-xs text-fg-muted">{t('dryRunFirst')}</span>}
      </div>
    </div>
  );
}

export function ImportButton() {
  const t = useTranslations('supply.import');
  const tc = useTranslations('common');
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="secondary" data-testid="import-open" onClick={() => setOpen(true)}>
        {t('title')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        {open && (
          <DialogContent title={t('title')} description={t('hint')} closeLabel={tc('close')} onInteractOutside={(e) => e.preventDefault()}>
            <ImportForm close={() => setOpen(false)} />
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

/** The export carries no credential. It follows the filters on screen. */
export function ExportButton({ query }: { query: Record<string, string | undefined> }) {
  const t = useTranslations('supply.import');
  const message = useErrorMessage();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
      const response = await fetch(`${API_URL}${BASE}/accounts/export${params.size ? `?${params}` : ''}`, { credentials: 'include', cache: 'no-store' });
      if (!response.ok) throw new ApiError(response.status, `HTTP_${response.status}`, response.statusText);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'supplier-subscriptions.csv';
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      toast.error(message(error instanceof ApiError ? error : new ApiError(0, 'NETWORK_ERROR', '')));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button size="sm" variant="secondary" loading={busy} onClick={() => void run()}>
      {t('export')}
    </Button>
  );
}
