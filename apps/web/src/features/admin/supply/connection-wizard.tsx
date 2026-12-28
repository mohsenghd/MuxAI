'use client';

// Steps 1 to 4 of "Add connection": what is bought, under which agreement, how it is paid and where it
// is called. They end in one record, always switched off; the remaining steps are on its own page.
import {
  ACCESS_METHODS,
  createSupplyConnectionSchema,
  supplyConnectionSchema,
  type AccessMethod,
  type CommercialMode,
  type SupplierProfileDto,
} from '@muxai/contracts';
import { Badge, Button, Card, CardBody, CardHeader, Field, Input, Select } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { FailureText } from '@/components/failure-text';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Link, useRouter } from '@/i18n/navigation';
import { apiData } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { useReason } from '@/lib/reasons';
import { Absent, Note, SellerText, useProfiles } from './connection-common.tsx';
import { BASE, seg, useAgreements, useValueLabel } from './shared.tsx';

/** The four families and the contracted-supplier path; a preset only narrows the catalogue. */
const PRESETS = ['glm', 'deepseek', 'qwen', 'kimi', 'other'] as const;

function Step({ n, title, children, hint }: { n: number; title: string; hint?: string; children: React.ReactNode }) {
  const t = useTranslations('supply-connections.wizard');
  return (
    <Card>
      <CardHeader title={t('step', { n, title })} description={hint} />
      <CardBody className="grid gap-3">{children}</CardBody>
    </Card>
  );
}

function Product({ profile: p }: { profile: SupplierProfileDto }) {
  const t = useTranslations('supply-connections');
  const locale = useUiLocale();
  return (
    <div className="grid gap-3">
      <p className="flex flex-wrap items-center gap-2">
        <Badge tone={p.channel === 'SYNTHETIC' ? 'warning' : 'neutral'}>{t(`channel.${p.channel}`)}</Badge>
        <bdi>
          {p.seller} — {p.product}
        </bdi>
      </p>
      {p.missing.length > 0 && (
        <div className="text-sm">
          <p className="font-medium">{t('wizard.notDocumented')}</p>
          <ul className="list-disc ps-5 text-fg-muted">
            {p.missing.map((m) => (
              <li key={m}>{t(`missing.${m}`)}</li>
            ))}
          </ul>
        </div>
      )}
      <SellerText title={t('wizard.requires')} items={p.requires} />
      <SellerText title={t('wizard.notes')} items={p.notes} />
      {p.sources.length > 0 && (
        <details className="text-xs text-fg-muted">
          <summary className="cursor-pointer">{t('wizard.sources')}</summary>
          <ul dir="ltr" lang={locale === 'fa' ? 'en' : undefined}>
            {p.sources.map((s) => (
              <li key={s.url} className="break-all">
                <a className="underline" href={s.url} target="_blank" rel="noreferrer noopener">
                  {s.url}
                </a>{' '}
                ({s.checkedOn}) {s.covers}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export function ConnectionWizard({ profiles }: { profiles: SupplierProfileDto[] }) {
  const t = useTranslations('supply-connections.wizard');
  const tf = useTranslations('supply-connections.family');
  const tm = useTranslations('supply-connections.mode');
  const ta = useTranslations('supply-connections.access');
  const label = useValueLabel();
  const locale = useUiLocale();
  const reason = useReason();
  const message = useErrorMessage();
  const router = useRouter();
  const agreements = useAgreements();
  const [family, setFamily] = useState<string>('');
  const [profileId, setProfileId] = useState('');
  const [agreementId, setAgreementId] = useState('');
  const [mode, setMode] = useState<CommercialMode | ''>('');
  const [access, setAccess] = useState<AccessMethod | ''>('');
  const [region, setRegion] = useState('');
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [address, setAddress] = useState('');
  const [name, setName] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const profile = profiles.find((p) => p.id === profileId && !p.notConnectable);
  const approved = (agreements.data ?? []).filter((a) => a.status === 'APPROVED');
  const agreement = approved.find((a) => a.id === agreementId);
  const chosenRegion = profile?.regions.find((r) => r.id === region) ?? (profile?.regions.length === 1 ? profile.regions[0] : undefined);
  const hostLabels = [...new Set(chosenRegion?.addresses.flatMap((a) => a.hostLabels) ?? [])];
  // The server sets the address of the local fixture itself.
  const asksRegion = profile?.addressSource === 'PROFILE' && profile.channel !== 'SYNTHETIC' && profile.regions.length > 0;
  const origins = agreement?.approvedOrigins ?? [];
  const origin = address || (origins.length === 1 ? origins[0]! : '');
  const portal = access === 'PORTAL_LOGIN_ONLY';
  // The server sets the address of the local fixture itself and refuses one from an operator.
  const synthetic = profile?.channel === 'SYNTHETIC';

  // What still has to be chosen before the record can be created.
  const missing = [
    !profile && t('needProduct'),
    !agreement && t('needAgreement'),
    !mode && t('needMode'),
    !access && t('needAccess'),
    !portal && asksRegion && !chosenRegion && t('needRegion'),
    !portal && profile?.addressSource === 'PROFILE' && hostLabels.some((h) => !labels[h]?.trim()) && t('needLabels'),
    !portal && !synthetic && profile?.addressSource === 'AGREEMENT' && !origin && t('needAddress'),
    !name.trim() && t('needName'),
  ].filter(Boolean) as string[];

  const choose = (id: string) => {
    setProfileId(id);
    setMode('');
    setRegion('');
    setLabels({});
    setAddress('');
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (missing.length || !profile || !mode || !access) return;
    setFailure(null);
    const body = {
      name: name.trim(),
      agreementId,
      profileId: profile.id,
      profileVersion: profile.version,
      commercialMode: mode,
      accessMethod: access,
      ...(portal || synthetic
        ? {}
        : profile.addressSource === 'AGREEMENT'
          ? { address: origin }
          : {
              region: chosenRegion?.id ?? null,
              ...(hostLabels.length ? { hostLabels: Object.fromEntries(hostLabels.map((h) => [h, labels[h]!.trim()])) } : {}),
            }),
    };
    const parsed = createSupplyConnectionSchema.safeParse(body);
    if (!parsed.success) return setFailure(t('invalid', { fields: parsed.error.issues.map((i) => i.path.join('.')).join(', ') }));
    setBusy(true);
    try {
      const made = await apiData(`${BASE}/connections`, supplyConnectionSchema, { method: 'POST', body: parsed.data });
      router.push(`/admin/supply/connections/${seg(made.id)}`);
    } catch (error) {
      setFailure(message(error));
      setBusy(false);
    }
  };

  const shown = profiles.filter((p) => !family || p.family === family);
  return (
    <form className="grid grid-cols-1 gap-4" noValidate onSubmit={create} data-testid="connection-wizard">
      <Step n={1} title={t('product')} hint={t('productHint')}>
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('presets')}>
          {PRESETS.map((f) => (
            <Button
              key={f}
              type="button"
              size="sm"
              variant={family === f ? 'primary' : 'secondary'}
              aria-pressed={family === f}
              onClick={() => setFamily(family === f ? '' : f)}
            >
              {tf(f)}
            </Button>
          ))}
        </div>
        {shown.length === 0 && <Note>{t('noProducts')}</Note>}
        <fieldset className="grid gap-2">
          <legend className="sr-only">{t('product')}</legend>
          {shown.map((p) => (
            <label key={p.id} className="flex items-start gap-2 rounded-md border border-border p-2">
              <input
                type="radio"
                name="profile"
                className="mt-1 accent-accent"
                value={p.id}
                checked={profileId === p.id}
                disabled={p.notConnectable !== null}
                aria-describedby={p.notConnectable ? `why-${p.id}` : undefined}
                onChange={() => choose(p.id)}
              />
              <span className="grid">
                <bdi className="font-medium">{p.label[locale === 'fa' ? 'fa' : 'en']}</bdi>
                {p.notConnectable && (
                  <span id={`why-${p.id}`} className="text-xs text-warning">
                    {reason(p.notConnectable) ?? t('notConnectable', { code: p.notConnectable.code })}
                  </span>
                )}
              </span>
            </label>
          ))}
        </fieldset>
        {profile?.id === 'contracted-chat-v1' && (
          <Note>{t('contractedChatHint')}</Note>
        )}
        {profile && <Product profile={profile} />}
      </Step>

      <Step n={2} title={t('agreement')} hint={t('agreementHint')}>
        <Field id="cx-agreement" label={t('agreement')}>
          <Select id="cx-agreement" value={agreementId} onChange={(e) => (setAgreementId(e.target.value), setAddress(''))}>
            <option value="">{t('choose')}</option>
            {approved.map((a) => (
              <option key={a.id} value={a.id}>
                {a.supplierName} — {a.name}
              </option>
            ))}
          </Select>
        </Field>
        {agreements.data && approved.length === 0 && <Note tone="warning">{t('noApproved')}</Note>}
        <p className="text-sm">
          <Link className="underline" href="/admin/supply/suppliers">
            {t('toAgreements')}
          </Link>
        </p>
      </Step>

      <Step n={3} title={t('payment')} hint={t('paymentHint')}>
        {!profile ? (
          <Note>{t('needProduct')}</Note>
        ) : (
          <fieldset className="grid gap-2">
            <legend className="sr-only">{t('payment')}</legend>
            {profile.modes.map((m) => (
              <div key={m.mode}>
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="mode"
                    className="mt-1 accent-accent"
                    value={m.mode}
                    checked={mode === m.mode}
                    disabled={m.section !== 'SUPPLY'}
                    onChange={() => setMode(m.mode)}
                  />
                  <span className="grid">
                    <span className="font-medium">{tm(m.mode)}</span>
                    <span className="text-xs text-fg-muted">{tm(`${m.mode}_hint`)}</span>
                  </span>
                </label>
                {m.section === 'PROVIDERS' && (
                  <p className="ps-6 text-xs">
                    {t('providersOwns')}{' '}
                    <Link className="underline" href="/admin/providers">
                      {t('toProviders')}
                    </Link>
                  </p>
                )}
              </div>
            ))}
          </fieldset>
        )}
      </Step>

      <Step n={4} title={t('address')} hint={t('addressHint')}>
        <Field id="cx-access" label={ta('label')}>
          <Select id="cx-access" value={access} onChange={(e) => setAccess(e.target.value as AccessMethod | '')}>
            <option value="">{t('choose')}</option>
            {ACCESS_METHODS.map((a) => (
              <option key={a} value={a}>
                {ta(a)}
              </option>
            ))}
          </Select>
        </Field>
        {portal && <Note tone="warning">{ta('pendingNote')}</Note>}
        {!portal && asksRegion && (
          <>
            <Field id="cx-region" label={t('region')}>
              <Select id="cx-region" value={chosenRegion?.id ?? ''} onChange={(e) => (setRegion(e.target.value), setLabels({}))}>
                <option value="">{t('choose')}</option>
                {profile.regions.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </Select>
            </Field>
            {chosenRegion?.addresses.map((a) => (
              <p key={a.address} dir="ltr" className="text-xs break-all text-fg-muted">
                {a.address}
              </p>
            ))}
            {hostLabels.map((h) => (
              <Field key={h} id={`cx-label-${h}`} label={t('hostLabel', { name: h })} hint={t('hostLabelHint')}>
                <Input id={`cx-label-${h}`} dir="ltr" autoComplete="off" value={labels[h] ?? ''} onChange={(e) => setLabels({ ...labels, [h]: e.target.value })} />
              </Field>
            ))}
          </>
        )}
        {!portal && !synthetic && profile?.addressSource === 'AGREEMENT' && agreement && (
          origins.length === 0 ? (
            <Note tone="warning">
              {t('noOrigins')}{' '}
              <Link className="underline" href={`/admin/supply/agreements/${seg(agreement.id)}`}>
                {t('toAgreement')}
              </Link>
            </Note>
          ) : (
            <Field id="cx-address" label={t('approvedAddress')} hint={t('approvedAddressHint')}>
              <Select id="cx-address" value={origin} onChange={(e) => setAddress(e.target.value)}>
                <option value="">{t('choose')}</option>
                {origins.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </Select>
            </Field>
          )
        )}
        <Field id="cx-name" label={t('name')} hint={t('nameHint')}>
          <Input id="cx-name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        {profile && <Note>{t('keysNote', { supplyType: label('SUBSCRIPTION_CAPACITY') })}</Note>}
      </Step>

      {failure && (
        <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
          <FailureText text={failure} />
        </p>
      )}
      {missing.length > 0 && (
        <p id="cx-missing" className="text-sm text-fg-muted">
          {t('stillNeeded', { list: missing.join(locale === 'fa' ? '، ' : ', ') })}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" data-testid="connection-create" loading={busy} disabled={missing.length > 0} aria-describedby={missing.length ? 'cx-missing' : undefined}>
          {t('create')}
        </Button>
        <span className="text-xs text-fg-muted">{t('createdOff')}</span>
      </div>
    </form>
  );
}

function Wizard() {
  const t = useTranslations('supply-connections.wizard');
  const profiles = useProfiles();
  return (
    <>
      <PageHeader title={t('title')} description={t('subtitle')} />
      {profiles.error ? (
        <Absent error={profiles.error} retry={() => void profiles.refetch()} />
      ) : (
        <QueryState query={profiles}>{(data) => <ConnectionWizard profiles={data} />}</QueryState>
      )}
    </>
  );
}

export function ConnectionWizardScreen() {
  return (
    <RequireOperator>
      <Wizard />
    </RequireOperator>
  );
}
