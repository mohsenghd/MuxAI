'use client';

import {
  ATTESTATION_EVIDENCE,
  SUPPLY_ACCOUNT_STATES,
  supplyAccountSchema,
  supplyReasonSchema,
  transitionAccountSchema,
  type SupplyAccountDto,
  type SupplyQuotaRefreshDto,
  type SupplyVerificationDto,
} from '@muxai/contracts';
import { toast } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { ActionDialog, text } from '@/components/action-dialog';
import { ConfirmButton } from '@/components/confirm';
import { Link } from '@/i18n/navigation';
import { apiData } from '@/lib/api/client';
import { FailureText } from '@/components/failure-text';
import { AccountDialog, CredentialDialog, isBundle, TermDialog } from './account-forms.tsx';
import { Note } from './connection-common.tsx';
import { BASE, Gate, seg, useReasonText, useValueLabel } from './shared.tsx';

const verification = z.object({ ok: z.boolean(), failureClass: z.string().nullable(), detail: z.string().nullable(), account: supplyAccountSchema });
const refresh = z.object({ supported: z.boolean(), reason: z.string().nullable(), windows: z.number(), account: supplyAccountSchema });

function Transition({ account }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.accounts');
  const label = useValueLabel();
  const reason = useReasonText();
  const moves = SUPPLY_ACCOUNT_STATES.flatMap((to) => account.allowedActions.filter((a) => a.action === `transition:${to}`).map((a) => ({ to, ...a })));
  const allowed = moves.filter((m) => m.allowed);
  const refused = moves.filter((m) => !m.allowed);
  if (moves.length === 0) return null;
  return (
    <div className="grid gap-1">
      {allowed.length > 0 && (
        <ActionDialog
          testId="account-transition"
          trigger={t('transition')}
          triggerProps={{ size: 'sm', variant: 'secondary' }}
          title={t('transition')}
          description={t('transitionBody', { state: label(account.state) })}
          fields={[
            { name: 'to', label: t('newState'), type: 'select', options: allowed.map((m) => ({ value: m.to, label: label(m.to) })) },
            { name: 'reason', label: t('reason'), type: 'textarea' },
          ]}
          initial={{ to: allowed[0]!.to }}
          toBody={(v) => ({ to: text(v, 'to'), reason: text(v, 'reason') })}
          schema={transitionAccountSchema}
          submit={(body) => apiData(`${BASE}/accounts/${seg(account.id)}/transition`, supplyAccountSchema, { method: 'POST', body })}
          submitLabel={t('transition')}
        />
      )}
      {refused.length > 0 && (
        <details className="text-xs text-fg-muted">
          <summary className="cursor-pointer">{t('unavailableStates')}</summary>
          <ul>
            {refused.map((m) => (
              <li key={m.to}>
                {label(m.to)}: {reason(m.disabledReason)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/**
 * For a seller with no free check: the operator vouches for the stored key and names the evidence.
 * The check stays pending; the server asks for the second factor.
 */
function Attest({ account }: { account: SupplyAccountDto }) {
  const tattest = useTranslations('supply-connections.attest');
  return (
    <ActionDialog
      testId="account-attest"
      trigger={tattest('action')}
      triggerProps={{ size: 'sm', variant: 'secondary' }}
      title={tattest('action')}
      description={tattest('body')}
      fields={[
        { name: 'evidence', label: tattest('evidence'), type: 'select', options: [{ value: '', label: tattest('choose') }, ...ATTESTATION_EVIDENCE.map((value) => ({ value, label: tattest(value) }))] },
        { name: 'reference', label: tattest('reference'), hint: tattest('referenceHint') },
        { name: 'reason', label: tattest('reason'), type: 'textarea' },
      ]}
      toBody={(v) => ({ to: 'READY', reason: text(v, 'reason'), attestation: { evidence: text(v, 'evidence'), reference: text(v, 'reference') } })}
      schema={transitionAccountSchema}
      submit={(body) => apiData(`${BASE}/accounts/${seg(account.id)}/transition`, supplyAccountSchema, { method: 'POST', body })}
      submitLabel={tattest('submit')}
    />
  );
}

const ATTEST_REASONS = ['ATTESTATION_NOT_NEEDED', 'CREDENTIAL_MISSING', 'CONNECTION_NOT_VERIFIED'];

/** Every operation the server offers on one account; disabled ones carry the server's reason. */
export function AccountActions({ account }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.accounts');
  const tc = useTranslations('supply.common');
  const tt = useTranslations('supply.terms');
  const tcred = useTranslations('supply.credential');
  const tcheck = useTranslations('supply-connections.check');
  const treason = useTranslations('supply-connections.reason');
  const tattest = useTranslations('supply-connections.attest');
  const errors = useTranslations('errors');
  const url = `${BASE}/accounts/${seg(account.id)}`;
  const actions = account.allowedActions;
  // A usage bundle never renews: another bundle is another purchase, recorded as a term.
  const bundle = isBundle(account);
  const verify = async () => {
    const result: SupplyVerificationDto = await apiData(`${url}/verify`, verification, { method: 'POST' });
    if (result.account.lastCheck?.status === 'VERIFICATION_PENDING') toast.info(tcheck('VERIFICATION_PENDING'));
    else if (result.ok) toast.success(t('verifyOk'));
    else toast.error(t('verifyFailed', { detail: result.detail ?? result.failureClass ?? '' }));
  };
  const refreshQuota = async () => {
    const result: SupplyQuotaRefreshDto = await apiData(`${url}/refresh-quota`, refresh, { method: 'POST' });
    if (result.supported) toast.success(t('refreshed'));
    else toast.info(t('refreshUnsupported', { reason: result.reason && treason.has(result.reason) ? treason(result.reason) : (result.reason ?? '') }));
  };
  return (
    <div className="flex flex-wrap items-start gap-2">
      {actions.some((a) => a.disabledReason?.code === 'REFERENCE_MISSING') && (
        <div className="w-full" data-testid="reference-missing">
          <Note tone="warning">
            {t('referenceMissing')} {t('supplierReferenceShared')}{' '}
            <Link className="underline" href={`/admin/supply/subscriptions?account=${seg(account.id)}`}>
              {t('referenceRemedy')}
            </Link>
          </Note>
        </div>
      )}
      {actions.some((a) => a.disabledReason?.code === 'CONNECTION_NOT_RECORDED') && (
        <div className="w-full" data-testid="connection-not-recorded">
          <Note tone="warning">
            <FailureText text={errors('CONNECTION_NOT_RECORDED')} />
          </Note>
        </div>
      )}
      <Gate actions={actions} action="edit" label={tc('edit')}>
        <AccountDialog account={account} />
      </Gate>
      {/* A portal login is inventory only: there is no key to store, so no field is offered. */}
      {account.accessMethod !== 'PORTAL_LOGIN_ONLY' && (
        <Gate actions={actions} action="set_credential" label={tcred('set')}>
          <CredentialDialog account={account} />
        </Gate>
      )}
      <Gate actions={actions} action="add_term" label={tt(bundle ? 'recordBundle' : 'record')}>
        <TermDialog accountId={account.id} bundle={bundle} />
      </Gate>
      {!bundle && (
        <Gate actions={actions} action="renew" label={tt('renew')}>
          <TermDialog accountId={account.id} renewal />
        </Gate>
      )}
      <Gate actions={actions} action="verify" label={t('verify')}>
        <ConfirmButton testId="account-verify" danger={false} label={t('verify')} title={t('verify')} description={t('verifyBody')} action={verify} />
      </Gate>
      <Gate actions={actions} action="refresh_quota" label={t('refresh')}>
        <ConfirmButton danger={false} label={t('refresh')} title={t('refresh')} description={t('refreshBody')} action={refreshQuota} />
      </Gate>
      {/* The server lists both directions; only the one that would change something is shown. */}
      {([account.routingEnabled ? 'disable_routing' : 'enable_routing'] as const).map((action) => (
        <Gate key={action} actions={actions} action={action} label={t(action)}>
          <ConfirmButton
            testId={`account-${action}`}
            danger={action === 'disable_routing'}
            label={t(action)}
            title={t(action)}
            description={t(`${action}_body`)}
            action={() => apiData(`${url}/routing`, supplyAccountSchema, { method: 'POST', body: { enabled: action === 'enable_routing' } })}
          />
        </Gate>
      ))}
      {/* Offered when allowed, or refused for a reason worth telling; a lifecycle refusal is not. */}
      {actions.some((a) => a.action === 'attest' && (a.allowed || ATTEST_REASONS.includes(a.disabledReason?.code ?? ''))) && (
        <Gate actions={actions} action="attest" label={tattest('action')}>
          <Attest account={account} />
        </Gate>
      )}
      <Transition account={account} />
      <Gate actions={actions} action="archive" label={t('archive')}>
        <ActionDialog
          testId="account-archive"
          trigger={t('archive')}
          triggerProps={{ size: 'sm', variant: 'secondary' }}
          title={t('archive')}
          description={t('archiveBody')}
          danger
          fields={[{ name: 'reason', label: t('reason'), type: 'textarea' }]}
          toBody={(v) => ({ reason: text(v, 'reason') })}
          schema={supplyReasonSchema}
          submit={(body) => apiData(`${url}/archive`, supplyAccountSchema, { method: 'POST', body })}
          submitLabel={t('archive')}
        />
      </Gate>
    </div>
  );
}
