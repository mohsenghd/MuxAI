'use client';

// Steps 5 to 12 of a connection: accounts and their credentials, models, quotas, terms, check,
// simulation, the effective policy and activation. Each step says what is on file, from the server.
import {
  setConnectionModelsSchema,
  setConnectionEnabledSchema,
  supplyAccountSchema,
  supplyConnectionSchema,
  updateSupplyConnectionSchema,
  type SupplierProfileDto,
  type SupplyAccountDto,
  type SupplyConnectionDto,
} from '@muxai/contracts';
import { Badge, Button, Card, CardBody, CardHeader, Checkbox, formatDate, formatInteger, formatList, formatUsd, Input, Ltr, Select, SkeletonRows, toast } from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';
import { ActionDialog, text, type FieldDef } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { FailureText } from '@/components/failure-text';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { apiData, apiPage } from '@/lib/api/client';
import { usePagedList } from '@/lib/api/queries';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { AccountActions } from './account-actions.tsx';
import { AccountDialog } from './account-forms.tsx';
import { CheckStatus } from './check-status.tsx';
import { Absent, Note, useConnection, useProfiles } from './connection-common.tsx';
import { PlanningRateNotice } from './planning-rate-link.tsx';
import { QuotaDefinitions } from './quota-admin.tsx';
import { BASE, Facts, Gate, seg, useAdminModels, useAgreements, useValueLabel } from './shared.tsx';

function Step({ n, title, hint, children }: { n: number; title: string; hint?: string; children: ReactNode }) {
  const t = useTranslations('supply-connections.wizard');
  const locale = useUiLocale();
  return (
    <Card>
      <CardHeader title={t('step', { n: formatInteger(n, locale), title })} description={hint} />
      <CardBody className="grid gap-3">{children}</CardBody>
    </Card>
  );
}

const useConnectionAccounts = (id: string) =>
  usePagedList(['admin', 'supply', 'connection-accounts', id], (cursor) =>
    apiPage(`${BASE}/accounts`, supplyAccountSchema, { providerId: id, limit: 100, cursor }),
  );

/** A portal login becomes a connection only once the seller has issued a key, with its address. */
function ReceiveKey({ connection: c, profile }: { connection: SupplyConnectionDto; profile: SupplierProfileDto }) {
  const t = useTranslations('supply-connections.connection');
  const tw = useTranslations('supply-connections.wizard');
  const agreements = useAgreements();
  const origins = agreements.data?.find((a) => a.id === c.agreementId)?.approvedOrigins ?? [];
  const regions = profile.regions;
  const labels = [...new Set(regions.flatMap((r) => r.addresses.flatMap((a) => a.hostLabels)))];
  // The server sets the address of the local fixture itself and refuses one from an operator.
  const synthetic = profile.channel === 'SYNTHETIC';
  const fields: FieldDef[] = synthetic
    ? []
    : profile.addressSource === 'AGREEMENT'
      ? [{ name: 'address', label: tw('approvedAddress'), type: 'select', options: [{ value: '', label: tw('choose') }, ...origins.map((o) => ({ value: o, label: o }))] }]
      : [
          { name: 'region', label: tw('region'), type: 'select', options: [{ value: '', label: tw('choose') }, ...regions.map((r) => ({ value: r.id, label: r.label }))] },
          ...labels.map((name): FieldDef => ({ name: `label:${name}`, label: tw('hostLabel', { name }), ltr: true })),
        ];
  return (
    <ActionDialog
      testId="connection-receive-key"
      trigger={t('keyIssued')}
      triggerProps={{ size: 'sm' }}
      title={t('keyIssued')}
      description={t('keyIssuedBody')}
      fields={fields}
      initial={{ address: origins.length === 1 ? origins[0]! : '', region: regions.length === 1 ? regions[0]!.id : '' }}
      toBody={(v) => {
        const hostLabels = Object.fromEntries(labels.flatMap((name) => (text(v, `label:${name}`) ? [[name, text(v, `label:${name}`)]] : [])));
        return {
          accessMethod: 'PROGRAMMATIC_CREDENTIAL',
          ...(synthetic
            ? {}
            : profile.addressSource === 'AGREEMENT'
            ? { address: text(v, 'address') || undefined }
            : { region: text(v, 'region') || null, ...(Object.keys(hostLabels).length ? { hostLabels } : {}) }),
        };
      }}
      schema={updateSupplyConnectionSchema}
      submit={(body) => apiData(`${BASE}/connections/${seg(c.id)}`, supplyConnectionSchema, { method: 'PATCH', body })}
      submitLabel={t('keyIssuedSave')}
      success={t('saved')}
    />
  );
}

/** `accounts` is undefined until the server has answered: that is loading, not "none yet". */
function Accounts({ connection: c, accounts }: { connection: SupplyConnectionDto; accounts: SupplyAccountDto[] | undefined }) {
  const tl = useTranslations('common');
  const t = useTranslations('supply-connections.connection');
  const ts = useTranslations('supply.accounts');
  const portal = c.accessMethod === 'PORTAL_LOGIN_ONLY';
  const sharedKeys = c.policy?.keysShareAccountQuota === true;
  return (
    <>
      <Step n={5} title={t('credential')} hint={portal ? undefined : t('credentialHint')}>
        {portal && (
          <div className="grid gap-2 rounded-md border border-warning px-3 py-2" data-testid="pending-access">
            <p className="font-medium text-warning">{t('pendingAccess')}</p>
            <p className="text-sm">{t('askSeller')}</p>
            <ul dir="ltr" lang="en" className="list-disc ps-5 text-start text-sm">
              {c.askSellerFor.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        <div>
          <AccountDialog connection={{ providerId: c.id, agreementId: c.agreementId, supplyType: c.supplyType, bundle: c.commercialMode === 'BUNDLE', referenceRequired: sharedKeys }} />
        </div>
        {accounts === undefined && <SkeletonRows rows={2} label={tl('loading')} />}
        {accounts?.length === 0 && <Note>{t('noAccounts')}</Note>}
        {accounts?.map((a) => (
          <section key={a.id} className="grid min-w-0 gap-2 rounded-md border border-border p-3" aria-label={a.displayName}>
            <h3 className="flex flex-wrap items-center gap-2 font-medium">
              <bdi className="min-w-0 break-words">{a.displayName}</bdi>
              <Link className="text-xs underline" href={`/admin/supply/subscriptions?account=${seg(a.id)}`}>
                {t('openAccount')}
              </Link>
            </h3>
            <PlanningRateNotice account={a} />
            {/* The server's refusal, where there is one, is worded with its remedy by the actions below. */}
            {sharedKeys && !a.supplierAccountReference && !a.allowedActions.some((x) => x.disabledReason?.code === 'REFERENCE_MISSING') && (
              <Note tone="warning">
                {ts('referenceMissing')} {ts('supplierReferenceShared')}
              </Note>
            )}
            <AccountActions account={a} />
          </section>
        ))}
        <Note>{t('keysShare')}</Note>
      </Step>
    </>
  );
}

function ModelMapping({ connection: c, profile }: { connection: SupplyConnectionDto; profile: SupplierProfileDto | undefined }) {
  const t = useTranslations('supply-connections.connection');
  const message = useErrorMessage();
  const client = useQueryClient();
  const catalogue = useAdminModels();
  const loaded = c.models.map((m) => ({ modelId: m.modelId, upstreamModel: m.upstreamModel, enabled: m.enabled }));
  const [rows, setRows] = useState(loaded);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const listed = profile?.models ?? [];
  const body = { models: rows.filter((r) => r.modelId && r.upstreamModel.trim()).map((r) => ({ ...r, upstreamModel: r.upstreamModel.trim() })) };
  const changed = JSON.stringify(body.models) !== JSON.stringify(loaded);
  const set = (index: number, patch: Partial<(typeof rows)[number]>) => setRows((all) => all.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const save = async () => {
    setFailure(null);
    const parsed = setConnectionModelsSchema.safeParse(body);
    if (!parsed.success) return setFailure(t('modelsInvalid'));
    setBusy(true);
    try {
      await apiData(`${BASE}/connections/${seg(c.id)}/models`, supplyConnectionSchema, { method: 'PUT', body: parsed.data });
      await client.invalidateQueries();
      toast.success(t('saved'));
    } catch (error) {
      setFailure(message(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Step n={6} title={t('models')} hint={t('modelsHint')}>
      {rows.length === 0 && <Note>{t('noModels')}</Note>}
      {rows.map((row, index) => (
        <div key={index} className="grid items-end gap-2 rounded-md border border-border p-2 sm:grid-cols-[1fr_1fr_auto]">
          <label className="grid gap-1 text-sm">
            {t('catalogueModel')}
            <Select value={row.modelId} onChange={(e) => set(index, { modelId: e.target.value })}>
              <option value="">{t('chooseModel')}</option>
              {catalogue.data?.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </Select>
          </label>
          <label className="grid gap-1 text-sm">
            {t('sellerModel')}
            {listed.length > 0 ? (
              <Select dir="ltr" value={row.upstreamModel} onChange={(e) => set(index, { upstreamModel: e.target.value })}>
                <option value="">{t('chooseModel')}</option>
                {listed.map((m) => (
                  <option key={m.upstreamModel} value={m.upstreamModel}>
                    {m.upstreamModel}
                  </option>
                ))}
              </Select>
            ) : (
              <Input dir="ltr" value={row.upstreamModel} onChange={(e) => set(index, { upstreamModel: e.target.value })} />
            )}
          </label>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <Checkbox checked={row.enabled} onChange={(e) => set(index, { enabled: e.target.checked })} />
            {t('modelOn')}
          </label>
        </div>
      ))}
      {failure && (
        <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
          <FailureText text={failure} />
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="secondary" onClick={() => setRows((all) => [...all, { modelId: '', upstreamModel: '', enabled: false }])}>
          {t('addModel')}
        </Button>
        <Button type="button" size="sm" data-testid="models-save" loading={busy} disabled={!changed} title={changed ? undefined : t('nothingChanged')} onClick={() => void save()}>
          {t('saveModels')}
        </Button>
      </div>
    </Step>
  );
}

/** A route is called safe for bundle-only use only when every account was answered with no gap. */
export const bundleOnlySafe = (c: SupplyConnectionDto): boolean =>
  (c.commercialMode === 'BUNDLE' || c.commercialMode === 'FIXED') &&
  c.policy !== null &&
  c.policy.overageControl.length > 0 &&
  c.policy.overageControl.every((a) => a.gaps !== null && a.gaps.length === 0);

export function PolicyReview({ connection: c }: { connection: SupplyConnectionDto }) {
  const t = useTranslations('supply-connections.policy');
  const tg = useTranslations('supply-connections.gap');
  const label = useValueLabel();
  const locale = useUiLocale();
  const p = c.policy;
  if (!p) return <Note tone="warning">{t('noProfile')}</Note>;
  const yes = (value: boolean) => (value ? t('yes') : t('no'));
  return (
    <div className="grid gap-3" data-testid="policy-review">
      <Facts
        rows={[
          [t('agreementStatus'), <Badge key="s" tone={p.agreementInForce ? 'success' : 'warning'}>{`${label(p.agreementStatus)} · ${p.agreementInForce ? t('inForce') : t('notInForce')}`}</Badge>],
          [t('validity'), `${p.validFrom ? formatDate(p.validFrom, locale) : '—'} – ${p.validTo ? formatDate(p.validTo, locale) : '—'}`],
          [t('apiAllowed'), yes(p.apiDistributionAllowed)],
          [t('studioAllowed'), yes(p.studioUseAllowed)],
          [t('sharing'), label(p.capacitySharing)],
          [t('customers'), p.customerScope === 'ANY' ? t('anyCustomer') : <bdi key="c">{formatList([...p.permittedSegments, ...p.permittedWorkspaceIds], locale) || t('noCustomer')}</bdi>],
          [t('dataRequirements'), p.dataRequirements.length ? <bdi key="d">{formatList(p.dataRequirements, locale)}</bdi> : t('none')],
          [t('strategies'), p.permittedRoutingStrategies.length ? formatList(p.permittedRoutingStrategies.map(label), locale) : t('anyStrategy')],
          [t('exclusive'), yes(p.exclusiveUse)],
          [t('overage'), t(`overageBehaviour.${p.overage}`)],
          [t('hardStop'), yes(p.supplierHardStopAvailable)],
          [t('beyond'), p.overflow.behaviour === 'BLOCKED' ? t('blocked') : t('meteredUpTo', { cap: p.overflow.cap ? formatUsd(p.overflow.cap, locale) : '—' })],
          [t('evidence'), t(`usageEvidence.${p.usageEvidence}`)],
          [t('units'), formatList(p.chargeUnits.map(label), locale)],
          [t('keys'), p.keysShareAccountQuota ? t('keysShare') : t('keysSeparate')],
        ]}
      />
      {c.commercialMode === 'BUNDLE' || c.commercialMode === 'FIXED' ? (
        <p className={bundleOnlySafe(c) ? 'font-medium text-success' : 'font-medium text-warning'} data-testid="bundle-only">
          {bundleOnlySafe(c) ? t('bundleSafe') : t('bundleNotSafe')}
        </p>
      ) : null}
      {p.overageControl.map((a) => (
        <div key={a.accountId} className="text-sm">
          <p className="font-medium">
            <bdi>{a.accountName}</bdi>
          </p>
          {a.gaps === null ? (
            <p className="text-warning">{t('noAnswer')}</p>
          ) : a.gaps.length === 0 ? (
            <p className="text-fg-muted">{t('noGaps')}</p>
          ) : (
            <ul className="list-disc ps-5">
              {a.gaps.includes('NO_SUPPLIER_HARD_STOP') && (
                <li className="list-none">
                  <Link className="underline" href={`/admin/supply/subscriptions?account=${seg(a.accountId)}`}>
                    {t('recordConfirmation')}
                  </Link>
                </li>
              )}
              {a.gaps.map((gap) => (
                <li key={gap}>
                  <Badge tone={a.blocking.includes(gap) ? 'danger' : 'warning'}>{a.blocking.includes(gap) ? t('blocking') : t('warning')}</Badge> {/* The seller offering a stop setting and it being confirmed as on are different facts. */}
                  {gap === 'NO_SUPPLIER_HARD_STOP' ? (
                    tg(p.supplierHardStopAvailable ? 'hardStopNotConfirmed' : 'hardStopNotOffered')
                  ) : (
                    <>
                      {tg(gap)} <span className="text-fg-muted">{tg(`${gap}_fix`)}</span>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

export function ConnectionView({ connection: c }: { connection: SupplyConnectionDto }) {
  const t = useTranslations('supply-connections.connection');
  const ta = useTranslations('supply-connections.access');
  const tm = useTranslations('supply-connections.mode');
  const tch = useTranslations('supply-connections.channel');
  const locale = useUiLocale();
  const accounts = useConnectionAccounts(c.id);
  const profiles = useProfiles();
  const profile = profiles.data?.find((p) => p.id === c.profile.id);
  const rows = accounts.rows ?? [];
  const tl = useTranslations('common');
  // Steps 7 to 9 say an account is needed only once the list has been read and is empty.
  const noRows = accounts.data ? rows.length === 0 && <Note>{t('needsAccount')}</Note> : !accounts.error && <SkeletonRows rows={1} label={tl('loading')} />;
  const url = `${BASE}/connections/${seg(c.id)}`;
  const setEnabled = (enabled: boolean) => apiData(`${url}/enabled`, supplyConnectionSchema, { method: 'POST', body: setConnectionEnabledSchema.parse({ enabled }) });
  return (
    <div className="grid grid-cols-1 gap-4">
      <Card>
        <CardBody className="grid gap-3">
          <p className="flex flex-wrap items-center gap-2">
            <Badge tone={c.enabled ? 'success' : 'neutral'}>{c.enabled ? t('on') : t('off')}</Badge>
            {c.profile.channel && <Badge tone={c.profile.channel === 'SYNTHETIC' ? 'warning' : 'neutral'}>{tch(c.profile.channel)}</Badge>}
          </p>
          <Facts
            rows={[
              [t('product'), <bdi key="p">{c.profile.label?.[locale === 'fa' ? 'fa' : 'en'] ?? c.profile.id}</bdi>],
              [t('supplier'), <bdi key="s">{c.supplierName}</bdi>],
              [t('agreement'), <Link key="a" className="underline" href={`/admin/supply/agreements/${seg(c.agreementId)}`}><bdi>{c.agreementName}</bdi></Link>],
              [t('mode'), tm(c.commercialMode)],
              [t('access'), ta(c.accessMethod)],
              [t('address'), c.address ? <span key="o" className="flex flex-wrap items-center gap-2"><Ltr className="break-all">{c.address}</Ltr>{!c.addressApproved && <Badge tone="danger">{t('addressNotApproved')}</Badge>}</span> : t('noAddress')],
            ]}
          />
          {c.profile.latestVersion === null && <Note tone="warning">{t('profileGone')}</Note>}
          {c.accessMethod === 'PORTAL_LOGIN_ONLY' && profile && (
            <div>
              <ReceiveKey connection={c} profile={profile} />
            </div>
          )}
        </CardBody>
      </Card>

      {(!accounts.error || accounts.data) && <Accounts connection={c} accounts={accounts.rows} />}
      {accounts.error ? (
        <Absent error={accounts.error} retry={() => void (accounts.isFetchNextPageError ? accounts.fetchNextPage() : accounts.refetch())} />
      ) : accounts.hasNextPage && (
        <Button type="button" variant="secondary" data-testid="connection-accounts-more" loading={accounts.isFetchingNextPage} disabled={accounts.isFetching} onClick={() => void accounts.fetchNextPage()}>
          {tl('loadMore')}
        </Button>
      )}

      <ModelMapping key={c.updatedAt} connection={c} profile={profile} />

      <Step n={7} title={t('quotas')} hint={t('quotasHint')}>
        {noRows}
        {rows.map((a) => (
          <QuotaOfAccount key={a.id} account={a} bundleOffered={c.commercialMode === 'BUNDLE' || c.commercialMode === 'HYBRID'} />
        ))}
        <p className="text-sm">
          <Link className="underline" href={`/admin/supply/agreements/${seg(c.agreementId)}`}>
            {t('groups')}
          </Link>
        </p>
      </Step>

      <Step n={8} title={t('terms')} hint={t('termsHint')}>
        {noRows}
        {rows.map((a) => (
          <p key={a.id} className="flex flex-wrap gap-2 text-sm">
            <bdi className="font-medium">{a.displayName}</bdi>
            <span>{a.currentTerm ? t('termUntil', { date: formatDate(a.currentTerm.endsAt, locale) }) : t('noTerm')}</span>
            <Link className="underline" href={`/admin/supply/economics?account=${seg(a.id)}`}>
              {t('costs')}
            </Link>
          </p>
        ))}
      </Step>

      <Step n={9} title={t('validate')} hint={t('validateHint')}>
        {noRows}
        {rows.map((a) => (
          <p key={a.id} className="flex flex-wrap items-center gap-2 text-sm">
            <bdi className="font-medium">{a.displayName}</bdi>
            <CheckStatus check={a.lastCheck} attestation={a.attestation} />
          </p>
        ))}
      </Step>

      <Step n={10} title={t('simulate')} hint={t('simulateHint')}>
        <p className="text-sm">
          <Link className="underline" href="/admin/supply/routing">
            {t('toSimulator')}
          </Link>
        </p>
      </Step>

      <Step n={11} title={t('review')} hint={t('reviewHint')}>
        <PolicyReview connection={c} />
      </Step>

      <Step n={12} title={t('activate')} hint={t('activateHint')}>
        <div className="flex flex-wrap items-start gap-2">
          <Gate actions={c.allowedActions} action={c.enabled ? 'disable' : 'enable'} label={c.enabled ? t('switchOff') : t('switchOn')}>
            <ConfirmButton
              testId="connection-enabled"
              danger={c.enabled}
              label={c.enabled ? t('switchOff') : t('switchOn')}
              title={c.enabled ? t('switchOff') : t('switchOn')}
              description={c.enabled ? t('switchOffBody') : t('switchOnBody')}
              action={() => setEnabled(!c.enabled)}
            />
          </Gate>
        </div>
        <Note>{t('routingNote')}</Note>
      </Step>
    </div>
  );
}

export function QuotaOfAccount({ account: a, bundleOffered = false }: { account: SupplyAccountDto; bundleOffered?: boolean }) {
  const t = useTranslations('supply-connections.connection');
  const [open, setOpen] = useState(false);
  return (
    <div className="grid min-w-0 justify-items-start gap-2">
      {/* An account name can be long: the label wraps instead of widening the page on a phone. */}
      <Button
        type="button"
        size="sm"
        variant="secondary"
        className="h-auto min-h-8 max-w-full shrink py-1 text-start break-words whitespace-normal"
        title={t('quotasOf', { name: a.displayName })}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <bdi className="min-w-0 break-words">{t('quotasOf', { name: a.displayName })}</bdi>
      </Button>
      {open && <QuotaDefinitions scope="ACCOUNT" scopeId={a.id} bundleOffered={bundleOffered} />}
    </div>
  );
}

function Connection({ id }: { id: string }) {
  const t = useTranslations('supply-connections.connection');
  const query = useConnection(id);
  return (
    <>
      <Link className="text-sm underline" href="/admin/supply/connections">
        {t('back')}
      </Link>
      <PageHeader title={query.data?.name ?? t('title')} />
      {query.error ? (
        <Absent error={query.error} retry={() => void query.refetch()} />
      ) : (
        <QueryState query={query} rows={8}>
          {(c) => <ConnectionView connection={c} />}
        </QueryState>
      )}
    </>
  );
}

export function ConnectionScreen({ id }: { id: string }) {
  return (
    <RequireOperator>
      <Connection id={id} />
    </RequireOperator>
  );
}
