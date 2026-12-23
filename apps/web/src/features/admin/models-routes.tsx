'use client';

import {
  adminModelDtoSchema,
  adminRouteDtoSchema,
  createModelSchema,
  createRouteCostSchema,
  createRouteSchema,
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
import { bpsToPercent, Card, CardBody, CardHeader, EmptyState, formatDateTime, formatInteger, formatUsd, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, bps, digits, integer, isoOrNull, text, type FieldDef, type Values } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { DataTable } from '@/components/data-table';
import { QueryState } from '@/components/page';
import { Status } from '@/components/status';
import { ViewDialog } from '@/components/view-dialog';
import { apiData } from '@/lib/api/client';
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
export function PriceLines({ prices }: { prices: Partial<UnitPricesDto> }) {
  const t = useTranslations('admin.prices');
  const locale = useUiLocale();
  return (
    <span className="block text-xs">
      {PRICE_KEYS.map((key) =>
        prices[key] === undefined ? null : (
          <span key={key} className="block">
            {t(key)}: <bdi>{formatUsd(prices[key]!, locale, { precision: 'cost' })}</bdi>
          </span>
        ),
      )}
    </span>
  );
}

function ModelDialog({ model }: { model?: AdminModelDto }) {
  const t = useTranslations('admin.models');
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
            }
          : { kind: 'CHAT', capabilities: ['streaming'] }
      }
      fields={[
        ...(model
          ? []
          : [
              { name: 'id', label: t('modelId'), hint: t('modelIdHint'), ltr: true },
              {
                name: 'kind',
                label: t('kind'),
                type: 'select' as const,
                // Image, audio and video models also need a media operation list, which this form does not edit.
                options: ['CHAT', 'EMBEDDING'].map((value) => ({ value, label: value })),
              },
            ]),
        { name: 'displayName', label: t('displayName') },
        { name: 'capabilities', label: t('capabilities'), type: 'multi', options: capabilities.map((c) => ({ value: c, label: c })) },
        { name: 'contextWindow', label: t('contextWindow'), type: 'number' },
        { name: 'maxOutputTokens', label: t('maxOutput'), type: 'number' },
      ]}
      toBody={(v) => ({
        ...(model ? {} : { id: text(v, 'id'), kind: v.kind }),
        displayName: text(v, 'displayName'),
        capabilities: Object.fromEntries(capabilities.map((c) => [c, (v.capabilities as string[]).includes(c)])),
        contextWindow: integer(v, 'contextWindow'),
        maxOutputTokens: integer(v, 'maxOutputTokens'),
      })}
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
                  {t('fee', { percent: bpsToPercent(cost.procurementFeeBps) })}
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

function RouteActions({ route }: { route: AdminRouteDto }) {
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
  const providerOptions = (providers.data ?? []).map((p) => ({ value: p.id, label: p.name }));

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
                  description={`${model.displayName} · ${model.kind}`}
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
                      cell: (r) => (r.currentCost ? <PriceLines prices={r.currentCost.landedCosts} /> : t('noCost')),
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
