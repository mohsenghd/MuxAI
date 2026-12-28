'use client';

import {
  adminModelDtoSchema,
  adminRouteDtoSchema,
  createModelSchema,
  MEDIA_OPERATIONS,
  modelKindSchema,
  createRouteCostSchema,
  createRouteSchema,
  CAPACITY_SUPPLY_TYPES,
  formatNanoUsd,
  SUPPLY_ADMIN_BASE,
  supplyAccountSchema,
  supplyCostRateSchema,
  modelCapabilitiesDtoSchema,
  providerDtoSchema,
  routeCostDtoSchema,
  routingSettingsSchema,
  updateModelSchema,
  updateRouteSchema,
  type AdminModelDto,
  type AdminRouteDto,
  type UnitPricesDto,
} from '@muxai/contracts';
import { Card, CardBody, CardHeader, EmptyState, formatDateTime, formatInteger, formatUsd, moneyToNano, Ltr, formatPercent } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, bps, digits, integer, isoOrNull, text, type FieldDef, type Values } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { DataTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { Status } from '@/components/status';
import { ViewDialog } from '@/components/view-dialog';
import { apiAllPages, apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

export function useAdminModels() {
  return useQuery({
    queryKey: ['admin', 'models'],
    queryFn: () => apiData('/api/admin/models', z.array(adminModelDtoSchema)),
  });
}

export const PRICE_KEYS = ['input', 'cachedInput', 'cacheWrite', 'output', 'perImage', 'perAudioSecond', 'perVideoSecond', 'perRequest'] as const;
/** The four token prices are required; the unit prices are sent only when typed. */
export function priceValues(v: Values, amount: (v: Values, name: string) => string) {
  return Object.fromEntries(
    PRICE_KEYS.flatMap((key, index) => (index < 4 || digits(v, key) !== '' ? [[key, amount(v, key)]] : [])),
  );
}
export function usePriceFields(): FieldDef[] {
  const t = useTranslations('admin.prices');
  return PRICE_KEYS.map((name) => ({ name, label: t(name), type: 'money' as const }));
}

/** Present price fields of a list, formatted. */
const isZero = (value: string | undefined): boolean => value === undefined || moneyToNano(value) === 0n;

export function PriceLines({ prices }: { prices: Partial<UnitPricesDto> }) {
  const t = useTranslations('admin.prices');
  const locale = useUiLocale();
  // A model priced per image or per second has zero token prices; listing them is only noise.
  const unitPriced = PRICE_KEYS.slice(4).some((key) => !isZero(prices[key]));
  return (
    <span className="block text-xs">
      {PRICE_KEYS.map((key, index) =>
        prices[key] === undefined || (unitPriced && index < 4 && isZero(prices[key])) ? null : (
          <span key={key} className="block">
            {t(key)}: <bdi>{formatUsd(prices[key]!, locale, { precision: 'cost' })}</bdi>
          </span>
        ),
      )}
    </span>
  );
}

const isMedia = (kind: unknown): boolean => kind === 'IMAGE' || kind === 'AUDIO' || kind === 'VIDEO';
const has = (v: Values, operation: string): boolean => ((v.operations as string[] | undefined) ?? []).includes(operation);
const list = (v: Values, name: string): string[] =>
  text(v, name)
    .split(/[,،]/)
    .map((item) => item.trim())
    .filter(Boolean);

/** Only what was filled in for the chosen operations; the schema rejects an empty operation list. */
function mediaBody(v: Values) {
  const sizes = has(v, 'image') || has(v, 'video') ? list(v, 'sizes') : [];
  const voices = has(v, 'speech') ? list(v, 'voices') : [];
  const maxCount = has(v, 'image') ? integer(v, 'maxCount') : null;
  const duration = has(v, 'video') || has(v, 'transcription') ? integer(v, 'maxDurationSeconds') : null;
  return {
    operations: (v.operations as string[] | undefined) ?? [],
    ...(has(v, 'image') && v.imageEdit === true ? { imageEdit: true } : {}),
    ...(sizes.length ? { sizes } : {}),
    ...(voices.length ? { voices } : {}),
    ...(maxCount === null ? {} : { maxCount }),
    ...(duration === null ? {} : { maxDurationSeconds: duration }),
  };
}

export function ModelDialog({ model }: { model?: AdminModelDto }) {
  const t = useTranslations('admin.models');
  const catalog = useTranslations('models');
  const capabilities = modelCapabilitiesDtoSchema.keyof().options;
  const title = model ? t('editNamed', { name: model.id }) : t('addModel');
  return (
    <ActionDialog
      testId="model-form"
            trigger={model ? t('edit') : t('addModel')}
      triggerProps={model ? { size: 'sm', variant: 'secondary' } : undefined}
      title={title}
      submitLabel={t('save')}
      success={t('saved')}
      initial={
        model
          ? {
              displayName: model.displayName,
              capabilities: capabilities.filter((c) => model.capabilities[c]),
              contextWindow: String(model.contextWindow ?? ''),
              maxOutputTokens: String(model.maxOutputTokens ?? ''),
              operations: model.media?.operations ?? [],
              imageEdit: model.media?.imageEdit ?? false,
              sizes: model.media?.sizes?.join(', ') ?? '',
              maxCount: String(model.media?.maxCount ?? ''),
              voices: model.media?.voices?.join(', ') ?? '',
              maxDurationSeconds: String(model.media?.maxDurationSeconds ?? ''),
            }
          : { kind: 'CHAT', capabilities: ['streaming'] }
      }
      // A new media model starts with the capability that matches its kind.
      derive={(name, value): Record<string, string[]> => {
        if (name !== 'kind') return {};
        const own = { CHAT: 'streaming', EMBEDDING: 'embeddings', IMAGE: 'image', AUDIO: 'audio', VIDEO: 'video' }[String(value)];
        return { capabilities: own ? [own] : [], operations: [] };
      }}
      fields={[
        ...(model
          ? []
          : [
              { name: 'id', label: t('modelId'), hint: t('modelIdHint'), ltr: true },
              {
                name: 'kind',
                label: t('kind'),
                type: 'select' as const,
                options: modelKindSchema.options.map((value) => ({ value, label: t(`kinds.${value}`) })),
              },
            ]),
        { name: 'displayName', label: t('displayName') },
        { name: 'capabilities', label: t('capabilities'), type: 'multi', options: capabilities.map((c) => ({ value: c, label: catalog(`capability.${c}`) })) },
        { name: 'contextWindow', label: t('contextWindow'), type: 'number', visible: (v) => !isMedia(model?.kind ?? v.kind) },
        { name: 'maxOutputTokens', label: t('maxOutput'), type: 'number', visible: (v) => !isMedia(model?.kind ?? v.kind) },
        {
          name: 'operations',
          label: t('operations'),
          type: 'multi',
          options: MEDIA_OPERATIONS.map((value) => ({ value, label: t(`operation.${value}`) })),
          visible: (v) => isMedia(model?.kind ?? v.kind),
        },
        { name: 'imageEdit', label: t('imageEdit'), type: 'checkbox', visible: (v) => isMedia(model?.kind ?? v.kind) && has(v, 'image') },
        { name: 'sizes', label: t('sizes'), hint: t('sizesHint'), ltr: true, visible: (v) => isMedia(model?.kind ?? v.kind) && (has(v, 'image') || has(v, 'video')) },
        { name: 'maxCount', label: t('maxCount'), type: 'number', visible: (v) => isMedia(model?.kind ?? v.kind) && has(v, 'image') },
        { name: 'voices', label: t('voices'), hint: t('voicesHint'), ltr: true, visible: (v) => isMedia(model?.kind ?? v.kind) && has(v, 'speech') },
        {
          name: 'maxDurationSeconds',
          label: t('maxDuration'),
          type: 'number',
          visible: (v) => isMedia(model?.kind ?? v.kind) && (has(v, 'video') || has(v, 'transcription')),
        },
      ]}
      toBody={(v) => ({
        ...(model ? {} : { id: text(v, 'id'), kind: v.kind }),
        ...(isMedia(model?.kind ?? v.kind) ? { media: mediaBody(v) } : {}),
        displayName: text(v, 'displayName'),
        capabilities: Object.fromEntries(capabilities.map((c) => [c, (v.capabilities as string[]).includes(c)])),
        contextWindow: integer(v, 'contextWindow'),
        maxOutputTokens: integer(v, 'maxOutputTokens'),
      })}
      changesOnly={model !== undefined}
      schema={model ? updateModelSchema : createModelSchema}
      submit={(body) =>
        model
          ? apiData(`/api/admin/models/${encodeURIComponent(model.id)}`, adminModelDtoSchema, { method: 'PATCH', body })
          : apiData('/api/admin/models', adminModelDtoSchema, { method: 'POST', body })
      }
    />
  );
}

function CostHistory({ routeId }: { routeId: string }) {
  const t = useTranslations('admin.models');
  const locale = useUiLocale();
  const costs = useQuery({
    queryKey: ['admin', 'routes', routeId, 'costs'],
    queryFn: () => apiData(`/api/admin/routes/${routeId}/costs`, z.array(routeCostDtoSchema)),
  });
  return (
    <QueryState query={costs}>
      {(rows) =>
        rows.length === 0 ? (
          <EmptyState title={t('noCosts')} />
        ) : (
          <ul className="grid max-h-96 gap-3 overflow-y-auto">
            {rows.map((cost) => (
              <li key={cost.id} className="rounded-md border border-border p-3">
                <p className="font-medium">
                  {formatDateTime(cost.effectiveFrom, locale)} {cost.current && `(${t('current')})`}
                </p>
                <p className="text-xs text-fg-muted">
                  {t('fee', { percent: formatPercent(cost.procurementFeeBps, locale) })}
                  {cost.source ? ` · ${cost.source}` : ''}
                </p>
                <PriceLines prices={cost.supplierPrices} />
              </li>
            ))}
          </ul>
        )
      }
    </QueryState>
  );
}

/**
 * A capacity route has no per-request cost: the capacity was bought for a fixed price. What the
 * accounts behind it plan with is shown as a range, and called what it is.
 */
function CapacityCost({ route }: { route: AdminRouteDto }) {
  const t = useTranslations('admin.models');
  const locale = useUiLocale();
  const rates = useQuery({
    queryKey: ['admin', 'supply', 'planning-rates', route.modelId, route.providerId],
    queryFn: async ({ signal }) => {
      const [accounts, page] = await Promise.all([
        apiAllPages(`${SUPPLY_ADMIN_BASE}/accounts`, supplyAccountSchema, { providerId: route.providerId }, signal),
        apiAllPages(`${SUPPLY_ADMIN_BASE}/cost-rates`, supplyCostRateSchema, { current: 'true', modelId: route.modelId }, signal),
      ]);
      // Per account of this provider: the model's own row, otherwise the account's default row.
      return accounts.data
        .filter((a) => a.providerId === route.providerId)
        .flatMap((a) => {
          const own = page.data.filter((r) => r.accountId === a.id);
          const rate = own.find((r) => r.modelId === route.modelId) ?? own.find((r) => r.modelId === null);
          return rate ? [rate] : [];
        });
    },
  });
  const range = (key: 'input' | 'output') => {
    const values = (rates.data ?? []).map((r) => moneyToNano(r.unitCosts[key]) + moneyToNano(r.incrementalUnitCosts[key]));
    const low = values.reduce((a, b) => (b < a ? b : a));
    const high = values.reduce((a, b) => (b > a ? b : a));
    const usd = (value: bigint) => formatUsd(formatNanoUsd(value), locale, { precision: 'cost' });
    return low === high ? usd(low) : `${usd(low)} – ${usd(high)}`;
  };
  return (
    <span className="grid gap-0.5" data-testid="capacity-cost">
      <span>{t('fixedCapacity')}</span>
      {rates.data && rates.data.length > 0 ? (
        <span className="text-xs text-fg-muted">
          {t('planningRange', { input: range('input'), output: range('output') })}
          <span className="block">{t('planningFigure')}</span>
        </span>
      ) : (
        <span className="text-xs text-fg-muted">{rates.isPending ? '…' : t('noPlanningRate')}</span>
      )}
    </span>
  );
}

export function RouteActions({ route }: { route: AdminRouteDto }) {
  const t = useTranslations('admin.models');
  const priceFields = usePriceFields();
  const path = `/api/admin/routes/${route.id}`;
  return (
    <>
      <ConfirmButton
        label={route.enabled ? t('disable') : t('enable')}
        title={route.enabled ? t('disable') : t('enable')}
        description={route.enabled ? t('disableRouteBody') : t('enableRouteBody')}
        danger={route.enabled}
        success={t('saved')}
        action={() => apiData(path, adminRouteDtoSchema, { method: 'PATCH', body: { enabled: !route.enabled } })}
      />
      <ActionDialog
        trigger={t('edit')}
        triggerProps={{ size: 'sm', variant: 'secondary' }}
        title={t('editRoute')}
        submitLabel={t('save')}
        success={t('saved')}
        initial={{
          priority: String(route.priority),
          maxConcurrency: String(route.maxConcurrency ?? ''),
          firstContentTimeoutMs: String(route.firstContentTimeoutMs),
          idleTimeoutMs: String(route.idleTimeoutMs),
          totalTimeoutMs: String(route.totalTimeoutMs),
        }}
        fields={['priority', 'maxConcurrency', 'firstContentTimeoutMs', 'idleTimeoutMs', 'totalTimeoutMs'].map((name) => ({
          name,
          label: t(name),
          type: 'number' as const,
        }))}
        toBody={(v) => ({
          priority: integer(v, 'priority') ?? undefined,
          maxConcurrency: integer(v, 'maxConcurrency'),
          firstContentTimeoutMs: integer(v, 'firstContentTimeoutMs') ?? undefined,
          idleTimeoutMs: integer(v, 'idleTimeoutMs') ?? undefined,
          totalTimeoutMs: integer(v, 'totalTimeoutMs') ?? undefined,
        })}
        changesOnly
        schema={updateRouteSchema}
        submit={(body) => apiData(path, adminRouteDtoSchema, { method: 'PATCH', body })}
      />
      <ActionDialog
        trigger={t('addCost')}
        triggerProps={{ size: 'sm', variant: 'secondary' }}
        title={t('addCost')}
        description={t('addCostHint')}
        submitLabel={t('save')}
        success={t('saved')}
        fields={[
          ...priceFields,
          { name: 'feePercent', label: t('feePercent'), type: 'money' },
          { name: 'effectiveFrom', label: t('effectiveFrom'), type: 'datetime-local' },
          { name: 'source', label: t('source'), ltr: true },
        ]}
        toBody={(v) => ({
          supplierPrices: priceValues(v, digits),
          procurementFeeBps: bps(v, 'feePercent') ?? 0,
          effectiveFrom: isoOrNull(v, 'effectiveFrom') ?? undefined,
          source: text(v, 'source') || null,
        })}
        schema={createRouteCostSchema}
        submit={(body) => apiData(`${path}/costs`, routeCostDtoSchema, { method: 'POST', body })}
      />
      <ViewDialog trigger={t('costHistory')} title={t('costHistory')}>
        <CostHistory routeId={route.id} />
      </ViewDialog>
    </>
  );
}

export function ModelsAndRoutes() {
  const t = useTranslations('admin.models');
  const locale = useUiLocale();
  const models = useAdminModels();
  const providers = useQuery({
    queryKey: ['admin', 'providers'],
    queryFn: () => apiData('/api/admin/providers', z.array(providerDtoSchema)),
  });
  // Models of a contracted connection are mapped on the connection page, never routed from here.
  const providerOptions = (providers.data ?? []).filter((p) => p.kind !== 'contracted_supplier').map((p) => ({ value: p.id, label: p.name }));

  return (
    <>
      <div className="flex justify-end">
        <ModelDialog />
      </div>
      <QueryState query={models} rows={6}>
        {(rows) =>
          rows.length === 0 ? (
            <Card>
              <EmptyState title={t('empty')} description={t('emptyBody')} />
            </Card>
          ) : (
            rows.map((model) => (
              <Card key={model.id}>
                <CardHeader
                  title={
                    <span className="flex flex-wrap items-center gap-2">
                      <Ltr>{model.id}</Ltr>
                      <Status value={model.enabled ? 'ACTIVE' : 'DISABLED'} />
                      {model.demo && <Status value="DEMO" />}
                    </span>
                  }
                  description={`${model.displayName} · ${t(`kinds.${model.kind}`)}`}
                  actions={
                    <div className="flex flex-wrap gap-2">
                      <ModelDialog model={model} />
                      <ConfirmButton
                        label={model.enabled ? t('disable') : t('enable')}
                        title={model.enabled ? t('disable') : t('enable')}
                        description={model.enabled ? t('disableModelBody') : t('enableModelBody')}
                        danger={model.enabled}
                        success={t('saved')}
                        action={() =>
                          apiData(`/api/admin/models/${encodeURIComponent(model.id)}`, adminModelDtoSchema, {
                            method: 'PATCH',
                            body: { enabled: !model.enabled },
                          })
                        }
                      />
                      <ActionDialog
                        testId="add-route"
            trigger={t('addRoute')}
                        triggerProps={{ size: 'sm', variant: 'secondary', disabled: providerOptions.length === 0 }}
                        title={t('addRoute')}
                        description={t('addRouteHint')}
                        submitLabel={t('save')}
                        success={t('saved')}
                        initial={{ providerId: providerOptions[0]?.value ?? '' }}
                        fields={[
                          { name: 'providerId', label: t('provider'), type: 'select', options: providerOptions },
                          { name: 'upstreamModel', label: t('upstreamModel'), ltr: true },
                          { name: 'priority', label: t('priority'), type: 'number' },
                        ]}
                        toBody={(v) => ({
                          modelId: model.id,
                          providerId: v.providerId,
                          upstreamModel: text(v, 'upstreamModel'),
                          priority: integer(v, 'priority') ?? undefined,
                        })}
                        schema={createRouteSchema}
                        submit={(body) => apiData('/api/admin/routes', adminRouteDtoSchema, { method: 'POST', body })}
                      />
                    </div>
                  }
                />
                <DataTable
                  label={`${t('routes')} ${model.id}`}
                  rows={model.routes}
                  rowKey={(r) => r.id}
                  empty={t('noRoutes')}
                  columns={[
                    {
                      header: t('provider'),
                      cell: (r) => (
                        <>
                          <span className="font-medium">{r.providerName}</span>
                          <Ltr className="block text-xs break-all text-fg-muted">{r.upstreamModel}</Ltr>
                        </>
                      ),
                    },
                    { header: t('status'), cell: (r) => <Status value={r.enabled ? 'ACTIVE' : 'DISABLED'} /> },
                    { header: t('priority'), cell: (r) => formatInteger(r.priority, locale) },
                    {
                      header: t('landedCost'),
                      cell: (r) => {
                        if (r.currentCost) return <PriceLines prices={r.currentCost.landedCosts} />;
                        const supplyType = providers.data?.find((p) => p.id === r.providerId)?.supplyType;
                        return (CAPACITY_SUPPLY_TYPES as readonly string[]).includes(supplyType ?? '') ? <CapacityCost route={r} /> : t('noCost');
                      },
                    },
                  ]}
                  actions={(r) => <RouteActions route={r} />}
                />
              </Card>
            ))
          )
        }
      </QueryState>
    </>
  );
}

const WEIGHTS = ['costWeight', 'reliabilityWeight', 'latencyWeight', 'capacityWeight', 'balanceTolerance'] as const;

export function RoutingSettings() {
  const t = useTranslations('admin.routing');
  const locale = useUiLocale();
  const settings = useQuery({
    queryKey: ['admin', 'routing'],
    queryFn: () => apiData('/api/admin/routing', routingSettingsSchema),
  });
  return (
    <QueryState query={settings}>
      {(data) => (
        <Card>
          <CardHeader
            title={t('title')}
            description={t('hint')}
            actions={
              <ActionDialog
                trigger={t('edit')}
                triggerProps={{ size: 'sm', variant: 'secondary' }}
                title={t('title')}
                submitLabel={t('save')}
                success={t('saved')}
                initial={Object.fromEntries(WEIGHTS.map((w) => [w, String(data[w])]))}
                fields={WEIGHTS.map((name) => ({ name, label: t(name), type: 'number' as const }))}
                toBody={(v) => Object.fromEntries(WEIGHTS.map((w) => [w, integer(v, w)]))}
                schema={routingSettingsSchema}
                submit={(body) => apiData('/api/admin/routing', routingSettingsSchema, { method: 'PUT', body })}
              />
            }
          />
          <CardBody>
            <dl className="grid gap-2 sm:grid-cols-2">
              {WEIGHTS.map((w) => (
                <div key={w}>
                  <dt className="text-xs text-fg-muted">{t(w)}</dt>
                  <dd>{formatInteger(data[w], locale)}</dd>
                </div>
              ))}
            </dl>
          </CardBody>
        </Card>
      )}
    </QueryState>
  );
}
