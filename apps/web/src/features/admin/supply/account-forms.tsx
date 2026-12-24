'use client';

import {
  CAPACITY_SUPPLY_TYPES,
  createSupplyAccountSchema,
  createSupplyRenewalSchema,
  createSupplyTermSchema,
  setSupplyCredentialSchema,
  SUPPLY_CREDENTIAL_KINDS,
  supplyAccountSchema,
  supplyCredentialSchema,
  supplyPlanSchema,
  supplyQuotaGroupSchema,
  supplyTermSchema,
  updateSupplyAccountSchema,
  type SupplyAccountDto,
} from '@muxai/contracts';
import { normalizeDigits } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, integer, isoOrNull, text, type FieldDef, type Values } from '@/components/action-dialog';
import { apiData, apiPage } from '@/lib/api/client';
import { BASE, decimal, list, options, orNull, seg, useAdminModels, useAgreements, useProviders, useValueLabel, useWorkspaces } from './shared.tsx';
import { offersTakeOver, TakeOverStep } from './take-over.tsx';

export function AccountDialog({
  account,
  connection,
}: {
  account?: SupplyAccountDto;
  /** Adding to one connection: its agreement, provider and supply type are not asked again. */
  connection?: { providerId: string; agreementId: string; supplyType: string; bundle?: boolean; referenceRequired?: boolean };
}) {
  // Asked for where all keys of a seller account share its allowance, or the server says it is missing.
  const needsReference = connection?.referenceRequired || account?.allowedActions?.some((a) => a.disabledReason?.code === 'REFERENCE_MISSING');
  // The server refuses automatic renewal for a usage bundle, so it is not offered.
  const bundle = connection?.bundle ?? (account ? isBundle(account) : false);
  const t = useTranslations('supply.accounts');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const agreements = useAgreements();
  const providers = useProviders();
  const models = useAdminModels();
  const workspaces = useWorkspaces();
  const plans = useQuery({ queryKey: ['admin', 'supply', 'plan-options'], queryFn: async () => (await apiPage(`${BASE}/plans`, supplyPlanSchema, { limit: 100 })).data });
  // A group belongs to one agreement; the server refuses one of another.
  const fixedAgreement = connection?.agreementId ?? account?.agreementId;
  const groups = useQuery({
    queryKey: ['admin', 'supply', 'quota-groups', ...(fixedAgreement ? [fixedAgreement] : [])],
    queryFn: () => apiData(`${BASE}/quota-groups${fixedAgreement ? `?agreementId=${seg(fixedAgreement)}` : ''}`, z.array(supplyQuotaGroupSchema)),
  });
  const none = { value: '', label: tc('none') };
  const supplierOf = (agreementId: string) => agreements.data?.find((a) => a.id === (agreementId || connection?.agreementId))?.supplierId ?? account?.supplierId;
  const fields: FieldDef[] = [
    { name: 'displayName', label: t('displayName') },
    ...(account || connection
      ? []
      : ([
          { name: 'agreementId', label: t('agreement'), type: 'select', hint: t('agreementHint'), options: [none, ...options(agreements.data, (a) => a.id, (a) => `${a.supplierName} — ${a.name} (${label(a.status)})`)] },
          { name: 'providerId', label: t('connection'), type: 'select', hint: t('connectionHint'), options: [none, ...options(providers.data, (p) => p.id, (p) => p.name)] },
          { name: 'supplyType', label: t('supplyType'), type: 'select', options: CAPACITY_SUPPLY_TYPES.map((s) => ({ value: s, label: label(s) })) },
        ] as FieldDef[])),
    // Plans are shown with their supplier; the server refuses a plan of another supplier.
    {
      name: 'planId',
      label: t('plan'),
      type: 'select',
      hintFor: (v) => (supplierOf(text(v, 'agreementId')) ? undefined : t('planHint')),
      options: [none, ...options(plans.data?.filter((p) => !account || p.supplierId === account.supplierId), (p) => p.id, (p) => `${p.supplierName} — ${p.name}`)],
    },
    { name: 'supplierAccountReference', label: t('supplierReference'), ltr: true, ...(needsReference ? { hint: t('supplierReferenceShared') } : {}) },
    { name: 'accountEmail', label: t('email'), type: 'email', hint: account?.maskedEmail ? t('emailKeep', { masked: account.maskedEmail }) : t('emailHint') },
    { name: 'dedicatedWorkspaceId', label: t('dedicatedWorkspace'), type: 'select', options: [none, ...options(workspaces.data, (w) => w.id, (w) => w.name)] },
    {
      name: 'quotaGroupId',
      label: t('quotaGroup'),
      type: 'select',
      optionsFor: (v) => {
        const agreementId = fixedAgreement ?? text(v, 'agreementId');
        return [none, ...options(groups.data?.filter((g) => g.agreementId === agreementId), (g) => g.id, (g) => g.name)];
      },
    },
    { name: 'maxConcurrency', label: t('maxConcurrency'), type: 'number', hint: tc('emptyUnlimited') },
    { name: 'allModels', label: t('allModels'), type: 'checkbox' },
    { name: 'supportedModelIds', label: t('models'), type: 'multi', visible: (v) => v.allModels !== true, options: options(models.data, (m) => m.id, (m) => m.displayName) },
    ...(bundle ? [] : ([{ name: 'autoRenewal', label: t('autoRenewal'), type: 'checkbox', hint: t('autoRenewalHint') }] as FieldDef[])),
    { name: 'renewalDate', label: t('renewalDate'), type: 'date' },
    { name: 'warningDays', label: t('warningDays'), hint: t('warningDaysHint'), ltr: true },
    { name: 'notes', label: tc('notes'), type: 'textarea' },
  ];
  const toBody = (v: Values) => ({
    displayName: text(v, 'displayName'),
    ...(account
      ? {}
      : connection
        ? { agreementId: connection.agreementId, providerId: connection.providerId, supplyType: connection.supplyType }
        : { agreementId: text(v, 'agreementId'), providerId: text(v, 'providerId'), supplyType: text(v, 'supplyType') }),
    planId: orNull(v, 'planId'),
    supplierAccountReference: orNull(v, 'supplierAccountReference'),
    // The stored address is masked, so an empty field leaves it unchanged.
    ...(text(v, 'accountEmail') ? { accountEmail: text(v, 'accountEmail') } : {}),
    dedicatedWorkspaceId: orNull(v, 'dedicatedWorkspaceId'),
    quotaGroupId: orNull(v, 'quotaGroupId'),
    maxConcurrency: integer(v, 'maxConcurrency'),
    supportedModelIds: v.allModels === true ? null : (v.supportedModelIds as string[]),
    ...(bundle ? {} : { autoRenewal: v.autoRenewal === true }),
    renewalDate: orNull(v, 'renewalDate'),
    warningDays: text(v, 'warningDays') ? list(v, 'warningDays').map((d) => Number(normalizeDigits(d))) : null,
    notes: orNull(v, 'notes'),
  });
  return (
    <ActionDialog
      testId={account ? 'account-edit' : 'account-create'}
      trigger={account ? tc('edit') : t('create')}
      triggerProps={account ? { size: 'sm', variant: 'secondary' } : undefined}
      title={account ? t('editTitle') : t('create')}
      fields={fields}
      // A group chosen under one agreement does not carry over to another.
      derive={(name): Record<string, string> => (name === 'agreementId' ? { quotaGroupId: '' } : {})}
      initial={
        account
          ? {
              displayName: account.displayName,
              planId: account.planId ?? '',
              supplierAccountReference: account.supplierAccountReference ?? '',
              dedicatedWorkspaceId: account.dedicatedWorkspaceId ?? '',
              quotaGroupId: account.quotaGroupId ?? '',
              maxConcurrency: account.maxConcurrency?.toString() ?? '',
              allModels: account.supportedModelIds === null,
              supportedModelIds: account.supportedModelIds ?? [],
              autoRenewal: account.autoRenewal,
              renewalDate: account.renewalDate ?? '',
              warningDays: account.warningDays?.join(', ') ?? '',
              notes: account.notes ?? '',
            }
          : { supplyType: CAPACITY_SUPPLY_TYPES[0], allModels: true }
      }
      toBody={toBody}
      changesOnly={account !== undefined}
      schema={account ? updateSupplyAccountSchema : createSupplyAccountSchema}
      submit={(body) =>
        apiData(account ? `${BASE}/accounts/${seg(account.id)}` : `${BASE}/accounts`, supplyAccountSchema, {
          method: account ? 'PATCH' : 'POST',
          body,
        })
      }
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

const SECRET_FIELDS = {
  API_KEY: ['apiKey'],
  OAUTH_CLIENT: ['clientId', 'clientSecret'],
  SERVICE_ACCOUNT: ['serviceAccountKey'],
  DOCUMENTED_TOKEN: ['accessToken'],
} as const;

/** Write-only: the typed values live in the open dialog and are discarded when it closes. */
export function CredentialDialog({ account }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.credential');
  const label = useValueLabel();
  const url = `${BASE}/accounts/${seg(account.id)}/credential`;
  const fields: FieldDef[] = [
    { name: 'kind', label: t('kind'), type: 'select', options: SUPPLY_CREDENTIAL_KINDS.map((k) => ({ value: k, label: label(k) })) },
    ...SUPPLY_CREDENTIAL_KINDS.flatMap((kind) =>
      SECRET_FIELDS[kind].map(
        (name): FieldDef => ({
          name,
          label: t(name),
          type: name === 'serviceAccountKey' ? 'textarea' : name === 'clientId' ? 'text' : 'password',
          ltr: true,
          visible: (v) => v.kind === kind,
        }),
      ),
    ),
  ];
  return (
    <ActionDialog
      testId="credential-form"
      trigger={account.credentialId ? t('replace') : t('set')}
      triggerProps={{ size: 'sm', variant: 'secondary' }}
      title={account.credentialId ? t('replace') : t('set')}
      description={
        <>
          {t('writeOnly')}
          {account.providerOrigin && (
            <span className="block">
              {t('sentTo')} <bdi dir="ltr">{account.providerOrigin}</bdi>
            </span>
          )}
        </>
      }
      fields={fields}
      initial={{ kind: 'API_KEY' }}
      toBody={(v) => {
        const kind = text(v, 'kind') as keyof typeof SECRET_FIELDS;
        return {
          credential: { kind, fields: Object.fromEntries(SECRET_FIELDS[kind].map((n) => [n, text(v, n)])) },
          // The address shown here; the server stores nothing if the connection moved meanwhile.
          expectedOrigin: account.providerOrigin,
        };
      }}
      schema={setSupplyCredentialSchema}
      submit={(body) => apiData(url, supplyCredentialSchema, { method: 'PUT', body })}
      recover={(error, body, close) =>
        offersTakeOver(error) ? <TakeOverStep refusal={error} body={body as object} url={url} method="PUT" close={close} /> : null
      }
      submitLabel={t('save')}
      success={t('saved')}
    />
  );
}

const AMOUNTS = ['price', 'procurementTax', 'initialVerification', 'repeatedVerification', 'otherCosts'] as const;

/** The server says so on the renewal action: the account's connection sells a usage bundle. */
export const isBundle = (account: Pick<SupplyAccountDto, 'allowedActions'>): boolean =>
  (account.allowedActions ?? []).some((a) => a.action === 'renew' && a.disabledReason?.code === 'BUNDLE_DOES_NOT_RENEW');

/** A purchase or a renewal. It is a financial record that cannot be edited, so it is confirmed. */
export function TermDialog({ accountId, renewal = false, bundle = false }: { accountId: string; renewal?: boolean; bundle?: boolean }) {
  const t = useTranslations('supply.terms');
  const tc = useTranslations('supply.common');
  const fields: FieldDef[] = [
    { name: 'startsAt', label: t('startsAt'), type: 'datetime-local', hint: renewal ? t('startsAtOptional') : undefined },
    { name: 'endsAt', label: t('endsAt'), type: 'datetime-local' },
    { name: 'purchasedAt', label: t('purchasedAt'), type: 'datetime-local' },
    { name: 'currency', label: t('currency'), ltr: true },
    { name: 'rateToUsd', label: t('rate'), type: 'money', visible: (v) => String(v.currency).toUpperCase() !== 'USD' },
    ...AMOUNTS.map((name): FieldDef => ({ name, label: t(name), type: 'money' })),
    { name: 'reference', label: t('reference'), ltr: true },
    { name: 'note', label: tc('notes'), type: 'textarea' },
    { name: 'confirm', label: t('confirm'), type: 'checkbox' },
  ];
  const toBody = (v: Values) => {
    const currency = text(v, 'currency').toUpperCase();
    return {
      confirm: v.confirm === true,
      term: {
        ...(renewal && !text(v, 'startsAt') ? {} : { startsAt: isoOrNull(v, 'startsAt') ?? '' }),
        endsAt: isoOrNull(v, 'endsAt') ?? '',
        purchasedAt: isoOrNull(v, 'purchasedAt') ?? '',
        currency,
        ...(currency === 'USD' ? {} : { rateToUsd: decimal(v, 'rateToUsd') }),
        price: decimal(v, 'price'),
        ...Object.fromEntries(AMOUNTS.slice(1).map((n) => [n, decimal(v, n) || '0'])),
        reference: orNull(v, 'reference'),
        note: orNull(v, 'note'),
      },
    };
  };
  return (
    <ActionDialog
      testId="term-form"
      trigger={renewal ? t('renew') : bundle ? t('recordBundle') : t('record')}
      triggerProps={{ size: 'sm', variant: 'secondary' }}
      title={renewal ? t('renew') : bundle ? t('recordBundle') : t('record')}
      description={t('immutable')}
      fields={fields}
      initial={{ currency: 'USD' }}
      toBody={toBody}
      schema={z.object({ confirm: z.literal(true), term: renewal ? createSupplyRenewalSchema : createSupplyTermSchema })}
      submit={(body: { term: unknown }) =>
        apiData(`${BASE}/accounts/${seg(accountId)}/${renewal ? 'renewals' : 'terms'}`, supplyTermSchema, { method: 'POST', body: body.term })
      }
      submitLabel={t('record')}
      success={t('recorded')}
    />
  );
}
