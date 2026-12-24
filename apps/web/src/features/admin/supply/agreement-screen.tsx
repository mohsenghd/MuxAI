'use client';

import {
  agreementApprovalSchema,
  approveAgreementSchema,
  CAPACITY_SHARING_MODES,
  ROUTING_STRATEGIES,
  supplierAgreementSchema,
  supplyReasonSchema,
  updateAgreementSchema,
  type SupplierAgreementDto,
} from '@muxai/contracts';
import { Card, CardBody, CardHeader, formatDateTime, formatInteger, formatList, formatUsd, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, isoOrNull, text, type FieldDef, type Values } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Link } from '@/i18n/navigation';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { QuotaDefinitions } from './quota-admin.tsx';
import { QuotaGroups } from './quota-groups.tsx';
import { BASE, decimal, Facts, Gate, list, localInput, options, orNull, seg, SupplyStatus, useValueLabel, useWorkspaces } from './shared.tsx';

export function EditAgreement({ agreement: a }: { agreement: SupplierAgreementDto }) {
  const t = useTranslations('supply.agreements');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const workspaces = useWorkspaces();
  const fields: FieldDef[] = [
    { name: 'name', label: t('name') },
    { name: 'productReference', label: t('productReference'), ltr: true },
    { name: 'approvedOrigins', label: t('approvedOrigins'), hint: t('approvedOriginsHint'), ltr: true, invalidMessage: t('approvedOriginsRefused') },
    { name: 'exclusiveUse', label: t('exclusiveUse'), type: 'checkbox', hint: t('exclusiveUseHint') },
    { name: 'overflowCap', label: t('overflowCap'), type: 'money', hint: t('overflowCapHint') },
    { name: 'validFrom', label: t('validFrom'), type: 'datetime-local' },
    { name: 'validTo', label: t('validTo'), type: 'datetime-local' },
    { name: 'apiDistributionAllowed', label: t('apiDistribution'), type: 'checkbox' },
    { name: 'studioUseAllowed', label: t('studioUse'), type: 'checkbox' },
    { name: 'capacitySharing', label: t('sharing'), type: 'select', options: CAPACITY_SHARING_MODES.map((m) => ({ value: m, label: label(m) })) },
    { name: 'customerScope', label: t('customerScope'), type: 'select', options: ['RESTRICTED', 'ANY'].map((m) => ({ value: m, label: label(m) })) },
    { name: 'permittedSegments', label: t('segments'), hint: tc('commaList'), ltr: true },
    { name: 'permittedWorkspaceIds', label: t('workspaces'), type: 'multi', options: options(workspaces.data, (w) => w.id, (w) => w.name) },
    { name: 'dataRequirements', label: t('dataRequirements'), hint: tc('commaList'), ltr: true },
    { name: 'authorizedUseCases', label: t('useCases'), hint: tc('commaList') },
    { name: 'permittedRoutingStrategies', label: t('strategies'), type: 'multi', options: ROUTING_STRATEGIES.map((s) => ({ value: s, label: label(s) })) },
    { name: 'geographicAvailability', label: t('geography') },
    { name: 'documentRef', label: t('documentRef'), ltr: true },
    { name: 'notes', label: tc('notes'), type: 'textarea' },
  ];
  const toBody = (v: Values) => ({
    name: text(v, 'name'),
    productReference: orNull(v, 'productReference'),
    approvedOrigins: list(v, 'approvedOrigins'),
    exclusiveUse: v.exclusiveUse === true,
    overflowCap: decimal(v, 'overflowCap') || null,
    validFrom: isoOrNull(v, 'validFrom'),
    validTo: isoOrNull(v, 'validTo'),
    apiDistributionAllowed: v.apiDistributionAllowed === true,
    studioUseAllowed: v.studioUseAllowed === true,
    capacitySharing: text(v, 'capacitySharing'),
    customerScope: text(v, 'customerScope'),
    permittedSegments: list(v, 'permittedSegments'),
    permittedWorkspaceIds: v.permittedWorkspaceIds as string[],
    dataRequirements: list(v, 'dataRequirements'),
    authorizedUseCases: list(v, 'authorizedUseCases'),
    permittedRoutingStrategies: v.permittedRoutingStrategies as string[],
    geographicAvailability: orNull(v, 'geographicAvailability'),
    documentRef: orNull(v, 'documentRef'),
    notes: orNull(v, 'notes'),
  });
  return (
    <ActionDialog
      testId="agreement-edit"
      trigger={tc('edit')}
      triggerProps={{ variant: 'secondary', size: 'sm' }}
      title={t('editTitle')}
      description={t('editHint')}
      fields={fields}
      initial={{
        name: a.name,
        productReference: a.productReference ?? '',
        approvedOrigins: a.approvedOrigins.join(', '),
        exclusiveUse: a.exclusiveUse,
        overflowCap: a.overflowCap ?? '',
        validFrom: localInput(a.validFrom),
        validTo: localInput(a.validTo),
        apiDistributionAllowed: a.apiDistributionAllowed,
        studioUseAllowed: a.studioUseAllowed,
        capacitySharing: a.capacitySharing,
        customerScope: a.customerScope,
        permittedSegments: a.permittedSegments.join(', '),
        permittedWorkspaceIds: a.permittedWorkspaceIds,
        dataRequirements: a.dataRequirements.join(', '),
        authorizedUseCases: a.authorizedUseCases.join(', '),
        permittedRoutingStrategies: a.permittedRoutingStrategies,
        geographicAvailability: a.geographicAvailability ?? '',
        documentRef: a.documentRef ?? '',
        notes: a.notes ?? '',
      }}
      toBody={toBody}
      changesOnly
      schema={updateAgreementSchema}
      submit={(body) => apiData(`${BASE}/agreements/${seg(a.id)}`, supplierAgreementSchema, { method: 'PATCH', body })}
      submitLabel={tc('save')}
      success={tc('saved')}
    />
  );
}

function Actions({ agreement: a }: { agreement: SupplierAgreementDto }) {
  const t = useTranslations('supply.agreements');
  const url = `${BASE}/agreements/${seg(a.id)}`;
  const post = (path: string, body?: unknown) => apiData(`${url}/${path}`, supplierAgreementSchema, { method: 'POST', body });
  return (
    <div className="flex flex-wrap items-start gap-2">
      <Gate actions={a.allowedActions} action="edit" label={t('edit')}>
        <EditAgreement agreement={a} />
      </Gate>
      <Gate actions={a.allowedActions} action="submit" label={t('submit')}>
        <ConfirmButton testId="agreement-submit" danger={false} label={t('submit')} title={t('submit')} description={t('submitBody')} action={() => post('submit')} />
      </Gate>
      <Gate actions={a.allowedActions} action="approve" label={t('approve')}>
        <ActionDialog
          testId="agreement-approve"
          trigger={t('approve')}
          triggerProps={{ size: 'sm' }}
          title={t('approve')}
          description={t('approveBody')}
          fields={[
            { name: 'documentRef', label: t('documentRef'), ltr: true },
            { name: 'attestation', label: t('attestation'), type: 'textarea', hint: t('attestationHint') },
          ]}
          initial={{ documentRef: a.documentRef ?? '' }}
          toBody={(v) => ({ version: a.version, documentRef: text(v, 'documentRef'), attestation: text(v, 'attestation') })}
          schema={approveAgreementSchema}
          submit={(body) => post('approve', body)}
          submitLabel={t('approve')}
          success={t('approved')}
        />
      </Gate>
      {(['suspend', 'terminate'] as const).map((kind) => (
        <Gate key={kind} actions={a.allowedActions} action={kind} label={t(kind)}>
          <ActionDialog
            testId={`agreement-${kind}`}
            trigger={t(kind)}
            triggerProps={{ size: 'sm', variant: 'secondary' }}
            title={t(kind)}
            description={t(`${kind}Body`)}
            danger
            fields={[{ name: 'reason', label: t('reason'), type: 'textarea' }]}
            toBody={(v) => ({ reason: text(v, 'reason') })}
            schema={supplyReasonSchema}
            submit={(body) => post(kind, body)}
            submitLabel={t(kind)}
          />
        </Gate>
      ))}
    </div>
  );
}

function Agreement({ id }: { id: string }) {
  const t = useTranslations('supply.agreements');
  const tc = useTranslations('supply.common');
  const label = useValueLabel();
  const locale = useUiLocale();
  const url = `${BASE}/agreements/${seg(id)}`;
  const query = useQuery({ queryKey: ['admin', 'supply', 'agreement', id], queryFn: () => apiData(url, supplierAgreementSchema) });
  const approvals = useQuery({
    queryKey: ['admin', 'supply', 'approvals', id],
    queryFn: () => apiData(`${url}/approvals`, z.array(agreementApprovalSchema)),
  });
  const workspaces = useWorkspaces();
  const names = (ids: string[]) => formatList(ids.map((w) => workspaces.data?.find((x) => x.id === w)?.name ?? w), locale);
  const yesNo = (value: boolean) => (value ? tc('yes') : tc('no'));
  const joined = (values: string[]) => (values.length ? formatList(values, locale) : null);
  return (
    <QueryState query={query}>
      {(a) => (
        <div className="grid grid-cols-1 gap-4">
          <PageHeader title={a.name} description={t('supplierLine', { supplier: a.supplierName })} actions={<SupplyStatus value={a.status} />} />
          <p className="rounded-md border border-border bg-surface-muted px-3 py-2 text-sm">{t('notConnectivity')}</p>
          <Actions agreement={a} />
          <Card>
            <CardHeader title={t('scope')} />
            <CardBody>
              <Facts
                rows={[
                  [t('supplier'), <Link key="s" className="underline" href={`/admin/supply/suppliers/${a.supplierId}`}><bdi>{a.supplierName}</bdi></Link>],
                  [t('validFrom'), a.validFrom && formatDateTime(a.validFrom, locale)],
                  [t('validTo'), a.validTo && formatDateTime(a.validTo, locale)],
                  [t('apiDistribution'), yesNo(a.apiDistributionAllowed)],
                  [t('studioUse'), yesNo(a.studioUseAllowed)],
                  [t('sharing'), label(a.capacitySharing)],
                  [t('customerScope'), label(a.customerScope)],
                  [t('segments'), joined(a.permittedSegments)],
                  [t('workspaces'), a.permittedWorkspaceIds.length ? <bdi>{names(a.permittedWorkspaceIds)}</bdi> : null],
                  [t('dataRequirements'), joined(a.dataRequirements)],
                  [t('useCases'), joined(a.authorizedUseCases)],
                  [t('strategies'), joined(a.permittedRoutingStrategies.map(label))],
                  [t('geography'), a.geographicAvailability],
                  [t('productReference'), a.productReference && <bdi>{a.productReference}</bdi>],
                  [t('approvedOrigins'), a.approvedOrigins.length ? <Ltr className="break-all">{a.approvedOrigins.join(', ')}</Ltr> : null],
                  [t('exclusiveUse'), yesNo(a.exclusiveUse)],
                  [t('overflowCap'), a.overflowCap === null ? t('overflowNone') : <Ltr>{formatUsd(a.overflowCap, locale)}</Ltr>],
                  [t('documentRef'), a.documentRef && <Ltr>{a.documentRef}</Ltr>],
                  [tc('notes'), a.notes],
                  [t('version'), formatInteger(a.version, locale)],
                ]}
              />
            </CardBody>
          </Card>
          <QuotaGroups agreementId={a.id} />
          <QuotaDefinitions scope="AGREEMENT" scopeId={a.id} />
          <Card>
            <CardHeader title={t('approvalRecord')} description={a.approval ? undefined : t('noApprovalInForce')} />
            <CardBody>
              <QueryState query={approvals}>
                {(rows) =>
                  rows.length === 0 ? (
                    <p className="text-fg-muted">{t('neverApproved')}</p>
                  ) : (
                    <ul className="grid gap-3">
                      {rows.map((r) => (
                        <li key={r.id}>
                          <Facts
                            rows={[
                              [t('approvedBy'), <bdi key="n">{r.approvedByName}</bdi>],
                              [t('approvedAt'), formatDateTime(r.approvedAt, locale)],
                              [t('documentRef'), <Ltr key="d">{r.documentRef}</Ltr>],
                              [t('attestation'), <bdi key="a">{r.attestation}</bdi>],
                              [t('version'), formatInteger(r.agreementVersion, locale)],
                            ]}
                          />
                        </li>
                      ))}
                    </ul>
                  )
                }
              </QueryState>
            </CardBody>
          </Card>
        </div>
      )}
    </QueryState>
  );
}

export function AgreementScreen({ id }: { id: string }) {
  return (
    <RequireOperator>
      <Agreement id={id} />
    </RequireOperator>
  );
}
