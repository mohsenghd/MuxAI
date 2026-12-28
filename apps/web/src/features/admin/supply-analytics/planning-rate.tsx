'use client';

// The planning rate of an account: what is in force, what was before, and the form that publishes a
// new version. A version is the account's complete rate card; nothing is ever edited.
import {
  createSupplyCostRateSchema,
  priceListDtoSchema,
  QUOTA_UNITS,
  SUPPLY_NO_RATE_MODEL_ID,
  supplyCostRateSchema,
  supplyTermSchema,
  type CreateSupplyCostRate,
  type QuotaUnit,
  type SupplyCostRateDto,
  type SupplyTermDto,
} from '@muxai/contracts';
import { Badge, Button, Checkbox, Dialog, DialogContent, Field, formatCalendarDate, formatDateTime, formatUsd, Input, Select, Textarea, toast } from '@muxai/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { z } from 'zod';
import { bps, digits } from '@/components/action-dialog';
import { DataTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { ApiError, apiAllPages, apiData, apiPage } from '@/lib/api/client';
import { invalidPaths, useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { BASE, seg, useAdminModels, useValueLabel } from '../supply/shared.tsx';
import { KEY } from './data.ts';
import { Amount } from './marks.tsx';

type Prices = z.infer<typeof priceListDtoSchema>;
const PRICE_KEYS = ['input', 'cachedInput', 'cacheWrite', 'output', 'perImage', 'perAudioSecond', 'perVideoSecond', 'perRequest'] as const;
type PriceKey = (typeof PRICE_KEYS)[number];
/** The four token prices are required in a price list; the others are left out when empty. */
const REQUIRED_PRICES: readonly PriceKey[] = ['input', 'cachedInput', 'cacheWrite', 'output'];
/** Units that say nothing about usage: no rate follows from them. */
const UNITS_WITHOUT_RATE: readonly QuotaUnit[] = ['CREDITS', 'INFERENCE_UNITS', 'CUSTOM'];

/** The marker row is the only row of a version that prices no model; its zeros are not prices. */
const rated = (row: SupplyCostRateDto) => row.modelId !== SUPPLY_NO_RATE_MODEL_ID;

type PriceDraft = Partial<Record<PriceKey, string>>;
interface ModelDraft {
  id: number;
  modelId: string;
  ownRate: boolean;
  unitCosts: PriceDraft;
  ownFees: boolean;
  fees: PriceDraft;
  ownOverflow: boolean;
  overflow: PriceDraft;
}

/** Publishing replaces the whole card. Preserve model-only scope, explicit rates and fees. */
function ratesInForce(rows: SupplyCostRateDto[]) {
  const current = rows.filter((row) => row.current && rated(row));
  const base = current.find((row) => row.modelId === null);
  const allModels = !!base || !current.length;
  const fees: PriceDraft = { ...base?.incrementalUnitCosts };
  const account: PriceDraft = { ...base?.overflowUnitCosts };
  const same = (a: PriceDraft, b: PriceDraft) => PRICE_KEYS.every((key) => a[key] === b[key]);
  const models: ModelDraft[] = [];
  for (const row of current) {
    if (row.modelId === null) continue;
    const ownFees = !same(row.incrementalUnitCosts, fees);
    const ownOverflow = !!row.overflowUnitCosts && !same(row.overflowUnitCosts, account);
    if (allModels && !row.overridden && !ownFees && !ownOverflow) continue;
    models.push({
      id: models.length + 1, modelId: row.modelId,
      ownRate: row.overridden, unitCosts: { ...row.unitCosts },
      ownFees, fees: { ...row.incrementalUnitCosts },
      ownOverflow, overflow: { ...row.overflowUnitCosts },
    });
  }
  return { account, models, fees, allModels, inputs: current[0]?.inputs };
}

function useRates(accountId: string, current: boolean) {
  return useQuery({
    queryKey: [...KEY, 'rates', accountId, current ? 'current' : 'all'],
    queryFn: async ({ signal }) => {
      if (!current) return apiPage(`${BASE}/cost-rates`, supplyCostRateSchema, { accountId, limit: 100 }, signal);
      const { data } = await apiAllPages(`${BASE}/cost-rates`, supplyCostRateSchema, { accountId, current: 'true' }, signal);
      if (data.some((row) => row.versionId !== data[0]?.versionId)) throw new Error('Rate version changed while loading');
      return { data, nextCursor: null };
    },
    retry: false,
  });
}

function priceList(draft: PriceDraft) {
  const values = { values: draft as Record<string, string> }.values;
  return Object.fromEntries(
    PRICE_KEYS.flatMap((key) => {
      const value = digits(values, key);
      return value === '' && !REQUIRED_PRICES.includes(key) ? [] : [[key, value]];
    }),
  );
}

function PriceInputs({
  prefix,
  legend,
  value,
  onChange,
  invalid,
}: {
  prefix: string;
  legend: string;
  value: PriceDraft;
  onChange: (next: PriceDraft) => void;
  invalid: string[];
}) {
  const t = useTranslations('supply-analytics.rate');
  const tp = useTranslations('supply-analytics.prices');
  return (
    <fieldset className="grid grid-cols-1 gap-2 rounded-md border border-border p-3 sm:grid-cols-2">
      <legend className="px-1 text-sm font-medium">{legend}</legend>
      {PRICE_KEYS.map((key) => {
        const id = `${prefix}-${key}`;
        return (
          <Field
            key={key}
            id={id}
            label={REQUIRED_PRICES.includes(key) ? tp(key) : t('optional', { field: tp(key) })}
            error={invalid.includes(`${prefix}.${key}`) ? t('badAmount') : undefined}
          >
            <Input id={id} dir="ltr" inputMode="decimal" autoComplete="off" value={value[key] ?? ''} onChange={(e) => onChange({ ...value, [key]: e.target.value })} />
          </Field>
        );
      })}
    </fieldset>
  );
}

function RateForm({
  accountId,
  terms,
  inForce,
  close,
}: {
  accountId: string;
  terms: SupplyTermDto[];
  inForce: SupplyCostRateDto[];
  close: () => void;
}) {
  const t = useTranslations('supply-analytics.rate');
  const label = useValueLabel();
  const locale = useUiLocale();
  const message = useErrorMessage();
  const models = useAdminModels();
  const client = useQueryClient();
  const [now] = useState(() => Date.now());
  // The route returns terms newest first.
  const running = terms.find((term) => Date.parse(term.startsAt) <= now && now < Date.parse(term.endsAt));
  const [termId, setTermId] = useState(running?.id ?? terms[0]!.id);
  // Newest first, so the last one that has not begun is the next.
  const next = terms.findLast((term) => Date.parse(term.startsAt) > now);
  /** A refusal about when the rate would start, shown at the field it names. */
  const [refused, setRefused] = useState<{ at: 'validFrom' | 'termId'; text: string; covering?: string } | null>(null);
  const [prefill] = useState(() => ratesInForce(inForce));
  const [allowance, setAllowance] = useState(prefill.inputs?.allowance ?? '');
  const [unit, setUnit] = useState<QuotaUnit>(prefill.inputs?.allowanceUnit ?? 'TOKENS_TOTAL');
  const [target, setTarget] = useState(prefill.inputs ? String(prefill.inputs.targetUtilizationBps / 100) : '');
  const [hasFees, setHasFees] = useState(PRICE_KEYS.some((key) => Number(prefill.fees[key] ?? 0) > 0));
  const [fees, setFees] = useState<PriceDraft>(prefill.fees);
  const [allModels, setAllModels] = useState(prefill.allModels);
  const [hasOverflow, setHasOverflow] = useState(Object.keys(prefill.account).length > 0);
  const [overflow, setOverflow] = useState<PriceDraft>(prefill.account);
  const [rows, setRows] = useState<ModelDraft[]>(prefill.models);
  const [nextRow, setNextRow] = useState(prefill.models.length + 1);
  const [validFrom, setValidFrom] = useState('');
  const [note, setNote] = useState('');
  const [invalid, setInvalid] = useState<string[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const has = (path: string) => invalid.includes(path);
  const setRow = (id: number, patch: Partial<ModelDraft>) => setRows((all) => all.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  const body = () => {
    const typed = { values: { allowance, target } };
    return {
      accountId,
      termId,
      allowance: digits(typed.values, 'allowance'),
      allowanceUnit: unit,
      targetUtilizationBps: bps(typed.values, 'target'),
      ...(hasFees ? { incrementalUnitCosts: priceList(fees) } : {}),
      ...(hasOverflow ? { overflowUnitCosts: priceList(overflow) } : {}),
      allModels,
      models: rows.map((row) => ({
        modelId: row.modelId,
        ...(row.ownRate ? { unitCosts: priceList(row.unitCosts) } : {}),
        ...(row.ownFees ? { incrementalUnitCosts: priceList(row.fees) } : {}),
        ...(row.ownOverflow ? { overflowUnitCosts: priceList(row.overflow) } : {}),
      })),
      ...(validFrom ? { validFrom: Number.isNaN(Date.parse(validFrom)) ? validFrom : new Date(validFrom).toISOString() } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
  };

  /** Refusals of this route that the shared error list has no words for. */
  const refusal = (error: unknown) => {
    if (error instanceof ApiError) {
      if (error.code === 'TERM_HAS_NO_COST' || error.code === 'ALLOWANCE_UNIT_NEEDS_RATES' || error.code === 'SUPPLY_EXPENSES_BUSY') return t(`errors.${error.code}`);
      if (error.code === 'VALIDATION_ERROR' && error.details?.field === 'allowance') return t('errors.allowanceTooSmall');
    }
    return message(error);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setFailure(null);
    setInvalid([]);
    setRefused(null);
    const parsed = createSupplyCostRateSchema.safeParse(body());
    if (!parsed.success) {
      setInvalid(parsed.error.issues.map((issue) => issue.path.join('.')));
      setFailure(t('checkFields'));
      return;
    }
    setBusy(true);
    try {
      // A second-factor request is answered by the shared dialog; cancelling it ends here as a refusal.
      await apiData(`${BASE}/cost-rates`, z.array(supplyCostRateSchema), { method: 'POST', body: parsed.data satisfies CreateSupplyCostRate });
      await client.invalidateQueries();
      toast.success(t('saved'));
      close();
    } catch (error) {
      const { field, termId: covering, termStartsAt } = (error instanceof ApiError && error.code === 'VALIDATION_ERROR' && error.details) || {};
      const date = typeof termStartsAt === 'string' ? formatDateTime(termStartsAt, locale) : null;
      // With a term ID another term covers that moment; with only a start the rate was before its own.
      if (typeof covering === 'string' && date && (field === 'validFrom' || field === 'termId')) {
        setRefused({ at: field, text: t('errors.otherTerm', { date }), covering });
        setFailure(t('checkFields'));
      } else if (field === 'validFrom') {
        setRefused({ at: field, text: date ? t('errors.beforeTerm', { date }) : t('errors.pastStart') });
        setFailure(t('checkFields'));
      } else {
        setFailure(refusal(error));
        setInvalid(invalidPaths(error));
      }
      setBusy(false);
    }
  };

  const termText = (term: SupplyTermDto) =>
    t('termOption', {
      from: formatCalendarDate(term.startsAt, locale),
      to: formatCalendarDate(term.endsAt, locale),
      cost: formatUsd(term.currentLandedCost ?? term.landedCost, locale),
    });
  const chosen = terms.find((term) => term.id === termId);
  // The native control shows the Gregorian calendar; in Persian the same moment is repeated below it.
  const moment = locale === 'fa' && !Number.isNaN(Date.parse(validFrom)) ? formatDateTime(new Date(validFrom).toISOString(), locale) : null;

  const refusedAt = (at: 'validFrom' | 'termId') =>
    refused?.at === at ? (
      <>
        {refused.text}{' '}
        {terms.some((term) => term.id === refused.covering) && (
          <button
            type="button"
            className="underline"
            onClick={() => {
              setTermId(refused.covering!);
              setRefused(null);
              setFailure(null);
            }}
          >
            {t('selectTerm')}
          </button>
        )}
      </>
    ) : undefined;

  return (
    <form className="grid grid-cols-1 gap-4" noValidate onSubmit={submit} data-testid="rate-form">
      <Field id="rate-term" label={t('term')} hint={t('termHint')} error={refusedAt('termId') ?? (has('termId') ? t('badTerm') : undefined)}>
        <Select id="rate-term" value={termId} onChange={(e) => setTermId(e.target.value)}>
          {terms.map((term) => (
            <option key={term.id} value={term.id}>
              {termText(term)}
            </option>
          ))}
        </Select>
      </Field>
      {/* A narrow select cuts the option off. */}
      {chosen && (
        <p className="text-xs sm:hidden" data-testid="chosen-term">
          {termText(chosen)}
        </p>
      )}
      {next && (
        <p className="text-sm font-medium" data-testid="next-term">
          {t('nextTerm', { date: formatCalendarDate(next.startsAt, locale) })}
        </p>
      )}
      <Field id="rate-allowance" label={t('allowance')} hint={t('allowanceHint')} error={has('allowance') ? t('badAllowance') : undefined}>
        <Input id="rate-allowance" dir="ltr" inputMode="numeric" autoComplete="off" value={allowance} onChange={(e) => setAllowance(e.target.value)} />
      </Field>
      <Field id="rate-unit" label={t('unit')} hint={UNITS_WITHOUT_RATE.includes(unit) ? t('unitNeedsRates') : undefined}>
        <Select id="rate-unit" value={unit} onChange={(e) => setUnit(e.target.value as QuotaUnit)}>
          {QUOTA_UNITS.map((u) => (
            <option key={u} value={u}>
              {label(u)}
            </option>
          ))}
        </Select>
      </Field>
      <Field id="rate-target" label={t('target')} hint={t('targetHint')} error={has('targetUtilizationBps') ? t('badTarget') : undefined}>
        <Input id="rate-target" dir="ltr" inputMode="decimal" autoComplete="off" value={target} onChange={(e) => setTarget(e.target.value)} />
      </Field>
      <label className="flex items-center gap-2">
        <Checkbox checked={hasFees} onChange={(e) => setHasFees(e.target.checked)} />
        {t('hasFees')}
      </label>
      {hasFees && <PriceInputs prefix="incrementalUnitCosts" legend={t('fees')} value={fees} onChange={setFees} invalid={invalid} />}
      <div className="grid gap-1">
        <label className="flex items-center gap-2">
          <Checkbox checked={hasOverflow} aria-describedby="rate-overflow-hint" onChange={(e) => setHasOverflow(e.target.checked)} />
          {t('hasOverflow')}
        </label>
        <p id="rate-overflow-hint" className="text-xs text-fg-muted">
          {t('overflowHint')}
        </p>
      </div>
      {hasOverflow && <PriceInputs prefix="overflowUnitCosts" legend={t('overflowLegend')} value={overflow} onChange={setOverflow} invalid={invalid} />}
      <label className="flex items-center gap-2">
        <Checkbox checked={allModels} onChange={(e) => setAllModels(e.target.checked)} />
        {t('allModels')}
      </label>
      {rows.map((row, index) => (
        <div key={row.id} className="grid grid-cols-1 gap-2 rounded-md border border-border p-3">
          <Field id={`rate-model-${row.id}`} label={t('model')} error={has(`models.${index}.modelId`) ? t('badModel') : undefined}>
            <Select id={`rate-model-${row.id}`} value={row.modelId} onChange={(e) => setRow(row.id, { modelId: e.target.value })}>
              <option value="">{t('chooseModel')}</option>
              {models.data?.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.displayName}
                </option>
              ))}
            </Select>
          </Field>
          <label className="flex items-center gap-2">
            <Checkbox checked={row.ownRate} onChange={(e) => setRow(row.id, { ownRate: e.target.checked })} />
            {t('ownRate')}
          </label>
          {row.ownRate && (
            <PriceInputs prefix={`models.${index}.unitCosts`} legend={t('rateLegend')} value={row.unitCosts} onChange={(unitCosts) => setRow(row.id, { unitCosts })} invalid={invalid} />
          )}
          <label className="flex items-center gap-2">
            <Checkbox checked={row.ownFees} onChange={(e) => setRow(row.id, { ownFees: e.target.checked })} />
            {t('ownFees')}
          </label>
          {row.ownFees && (
            <PriceInputs prefix={`models.${index}.incrementalUnitCosts`} legend={t('fees')} value={row.fees} onChange={(next) => setRow(row.id, { fees: next })} invalid={invalid} />
          )}
          <label className="flex items-center gap-2">
            <Checkbox checked={row.ownOverflow} onChange={(e) => setRow(row.id, { ownOverflow: e.target.checked })} />
            {t('ownOverflow')}
          </label>
          {row.ownOverflow && (
            <PriceInputs prefix={`models.${index}.overflowUnitCosts`} legend={t('overflowLegend')} value={row.overflow} onChange={(next) => setRow(row.id, { overflow: next })} invalid={invalid} />
          )}
          <Button type="button" variant="secondary" size="sm" onClick={() => setRows((all) => all.filter((other) => other.id !== row.id))}>
            {t('removeModel')}
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => {
          setRows((all) => [...all, { id: nextRow, modelId: '', ownRate: false, unitCosts: {}, ownFees: false, fees: {}, ownOverflow: false, overflow: {} }]);
          setNextRow((n) => n + 1);
        }}
      >
        {t('addModel')}
      </Button>
      {has('models') && (
        <p role="alert" className="text-xs text-danger">
          {t('badModels')}
        </p>
      )}
      <Field id="rate-from" label={t('validFrom')} hint={t('validFromHint')} error={refusedAt('validFrom') ?? (has('validFrom') ? t('errors.pastStart') : undefined)}>
        <Input id="rate-from" type="datetime-local" dir="ltr" value={validFrom} onChange={(e) => setValidFrom(e.target.value)} />
      </Field>
      {moment && (
        <p className="text-xs" data-testid="valid-from-local">
          {t('validFromLocal', { moment })}
        </p>
      )}
      <Field id="rate-note" label={t('note')}>
        <Textarea id="rate-note" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {failure && (
        <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
          {failure}
        </p>
      )}
      <Button type="submit" loading={busy} data-testid="rate-submit">
        {t('publish')}
      </Button>
    </form>
  );
}

/** The action. Without a recorded term there is no cost to compute from, and it says so. */
function SetRate({ accountId }: { accountId: string }) {
  const t = useTranslations('supply-analytics.rate');
  const tc = useTranslations('common');
  const [open, setOpen] = useState(false);
  const terms = useQuery({
    queryKey: [...KEY, 'terms', accountId],
    queryFn: () => apiData(`${BASE}/accounts/${seg(accountId)}/terms`, z.array(supplyTermSchema)),
    retry: false,
  });
  // The form starts from the rates in force, so it waits for them as it does for the terms.
  const current = useRates(accountId, true);
  if (terms.data && terms.data.length === 0) return <p className="text-sm">{t('needsTerm')}</p>;
  return (
    <div>
      <Button size="sm" data-testid="set-rate" disabled={!terms.data || !current.data} onClick={() => setOpen(true)}>
        {t('set')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        {open && terms.data && current.data && (
          <DialogContent title={t('set')} description={t('setHint')} closeLabel={tc('close')} onInteractOutside={(e) => e.preventDefault()}>
            <RateForm accountId={accountId} terms={terms.data} inForce={current.data.data} close={() => setOpen(false)} />
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

/** Shown near the top of an account's economics only when nothing in force is a rate. */
export function MissingRate({ accountId }: { accountId: string }) {
  const t = useTranslations('supply-analytics.rate');
  const current = useRates(accountId, true);
  if (!current.data || current.data.data.some(rated)) return null;
  return (
    <section id="planning-rate" className="grid grid-cols-1 gap-2 rounded-md border border-warning px-3 py-2" data-testid="missing-rate">
      <p className="text-sm font-medium">{t('missing')}</p>
      <SetRate accountId={accountId} />
    </section>
  );
}

function PriceList({ prices }: { prices: Prices }) {
  const t = useTranslations('supply-analytics.prices');
  return (
    <ul className="text-xs">
      {PRICE_KEYS.map((key) => {
        const value = prices[key];
        return value === undefined ? null : (
          <li key={key}>
            {t(key)}: <Amount value={value} />
          </li>
        );
      })}
    </ul>
  );
}

/** Every published version, newest first, read only; the one in force is marked. */
export function PlanningRates({ accountId }: { accountId: string }) {
  const t = useTranslations('supply-analytics.economics');
  const tr = useTranslations('supply-analytics.rate');
  const locale = useUiLocale();
  const models = useAdminModels();
  const all = useRates(accountId, false);
  const current = useRates(accountId, true);
  /** Beside stated rates the marker speaks only for the models without one of their own. */
  const marker = (row: SupplyCostRateDto, rows: SupplyCostRateDto[]) => {
    const others = rows.some((other) => other.versionId === row.versionId && rated(other));
    if (row.current) return tr(others ? 'noRateOthers' : 'noRateRow');
    return tr(others ? 'noRatePastOthers' : 'noRatePast');
  };
  return (
    <div className="grid grid-cols-1 gap-2">
      <QueryState query={all}>
        {({ data, nextCursor }) => (
          <>
            <DataTable<SupplyCostRateDto>
              label={t('rates')}
              rows={data}
              rowKey={(r) => r.id}
              empty={t('noRates')}
              columns={[
                {
                  header: t('model'),
                  cell: (r) => (
                    <span className="grid justify-items-start gap-1">
                      {rated(r) ? (
                        <bdi>{r.modelId === null ? t('otherModels') : (models.data?.find((m) => m.id === r.modelId)?.displayName ?? r.modelId)}</bdi>
                      ) : (
                        <span>{marker(r, data)}</span>
                      )}
                      <Badge tone={r.current ? 'success' : 'neutral'}>{r.current ? tr('inForce') : tr('notInForce')}</Badge>
                    </span>
                  ),
                },
                { header: t('planningRate'), cell: (r) => (rated(r) ? <PriceList prices={r.unitCosts} /> : <span aria-hidden>—</span>) },
                {
                  header: t('overflowRate'),
                  // Absent is said in words: a price of zero would be a different statement.
                  cell: (r) => (r.overflowUnitCosts ? <PriceList prices={r.overflowUnitCosts} /> : rated(r) ? <span className="text-fg-muted">{t('notSet')}</span> : <span aria-hidden>—</span>),
                },
                { header: t('rateBasis'), cell: (r) => (!rated(r) ? <span aria-hidden>—</span> : r.overridden ? t('stated') : t('computed')) },
                { header: t('validFrom'), cell: (r) => formatDateTime(r.validFrom, locale) },
              ]}
            />
            {nextCursor && <p className="text-xs text-fg-muted">{tr('olderVersions')}</p>}
          </>
        )}
      </QueryState>
      {current.data && current.data.data.length > 0 && <SetRate accountId={accountId} />}
    </div>
  );
}
