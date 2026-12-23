'use client';

import {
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
import { apiData } from '@/lib/api/client';
import { AccountDialog, CredentialDialog, TermDialog } from './account-forms.tsx';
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

/** Every operation the server offers on one account; disabled ones carry the server's reason. */
export function AccountActions({ account }: { account: SupplyAccountDto }) {
  const t = useTranslations('supply.accounts');
  const tc = useTranslations('supply.common');
  const tt = useTranslations('supply.terms');
  const tcred = useTranslations('supply.credential');
  const url = `${BASE}/accounts/${seg(account.id)}`;
  const actions = account.allowedActions;
  const verify = async () => {
    const result: SupplyVerificationDto = await apiData(`${url}/verify`, verification, { method: 'POST' });
    if (result.ok) toast.success(t('verifyOk'));
    else toast.error(t('verifyFailed', { detail: result.detail ?? result.failureClass ?? '' }));
  };
  const refreshQuota = async () => {
    const result: SupplyQuotaRefreshDto = await apiData(`${url}/refresh-quota`, refresh, { method: 'POST' });
    if (result.supported) toast.success(t('refreshed'));
    else toast.info(t('refreshUnsupported', { reason: result.reason ?? '' }));
  };
  return (
    <div className="flex flex-wrap items-start gap-2">
      <Gate actions={actions} action="edit" label={tc('edit')}>
        <AccountDialog account={account} />
      </Gate>
      <Gate actions={actions} action="set_credential" label={tcred('set')}>
        <CredentialDialog account={account} />
      </Gate>
      <Gate actions={actions} action="add_term" label={tt('record')}>
        <TermDialog accountId={account.id} />
      </Gate>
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
