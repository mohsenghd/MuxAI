'use client';

// The secret and the recovery codes exist only in the open dialog's state: they are never cached,
// logged, written to browser storage or put in a URL.
import {
  beginSecondFactorSchema,
  disableSecondFactorSchema,
  recoveryCodesDtoSchema,
  secondFactorCodeRequestSchema,
  secondFactorDtoSchema,
  secondFactorEnrolmentDtoSchema,
  type SecondFactorEnrolmentDto,
} from '@muxai/contracts';
import { Badge, Button, Card, CardBody, CardHeader, CopyButton, Dialog, DialogContent, formatDateTime, formatInteger, normalizeDigits, toast } from '@muxai/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ActionDialog, digits, text } from '@/components/action-dialog';
import { QueryState } from '@/components/page';
import { SecretBox } from '@/components/secret-box';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

const BASE = '/api/me/second-factor';
const KEY = ['second-factor'];

function RecoveryCodes({ codes }: { codes: string[] }) {
  const t = useTranslations('settings.secondFactor');
  return <SecretBox testId="recovery-codes" value={codes.join('\n')} warning={t('storeNow')} />;
}

const codeField = (label: string, hint: string) => ({ name: 'code', label, hint, ltr: true });
const codeBody = (v: Parameters<typeof digits>[0]) => ({ code: normalizeDigits(text(v, 'code')) });

/** Step 1 shows the secret; step 2 proves the app has it and hands out the recovery codes. */
function Enrolment() {
  const t = useTranslations('settings.secondFactor');
  const tc = useTranslations('common');
  const client = useQueryClient();
  const [enrolment, setEnrolment] = useState<SecondFactorEnrolmentDto | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const close = () => {
    setEnrolment(null);
    setCodes(null);
    void client.invalidateQueries({ queryKey: KEY });
  };
  return (
    <>
      <ActionDialog
        testId="second-factor-begin"
        trigger={t('enable')}
        triggerProps={{ size: 'sm' }}
        title={t('enable')}
        description={t('passwordFirst')}
        fields={[{ name: 'password', label: t('password'), type: 'password' }]}
        toBody={(v) => ({ password: v.password })}
        schema={beginSecondFactorSchema}
        submit={(body) => apiData(`${BASE}/enrolment`, secondFactorEnrolmentDtoSchema, { method: 'POST', body })}
        submitLabel={t('continue')}
        refresh={false}
        onDone={setEnrolment}
      />
      <Dialog open={enrolment !== null} onOpenChange={(open) => !open && close()}>
        {enrolment && (
          <DialogContent title={t('enable')} description={codes ? undefined : t('addToApp')} closeLabel={tc('close')} onInteractOutside={(e) => e.preventDefault()}>
            {codes ? (
              <div className="grid gap-4">
                <p role="status">{t('enabledNow')}</p>
                <RecoveryCodes codes={codes} />
                <Button onClick={close}>{t('storedThem')}</Button>
              </div>
            ) : (
              <div className="grid gap-4">
                <dl className="grid gap-3">
                  <div>
                    <dt className="text-fg-muted">{t('secret')}</dt>
                    <dd className="flex flex-wrap items-center gap-2">
                      <code dir="ltr" data-testid="totp-secret" className="rounded-md border border-border bg-surface-muted p-2 font-mono break-all">
                        {enrolment.secret}
                      </code>
                      <CopyButton value={enrolment.secret} label={tc('copy')} copiedLabel={tc('copied')} onFailure={() => toast.error(tc('copyFailed'))} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-fg-muted">{t('setupAddress')}</dt>
                    <dd>
                      <code dir="ltr" className="block font-mono text-xs break-all">
                        {enrolment.otpauthUrl}
                      </code>
                    </dd>
                  </div>
                </dl>
                <p className="text-xs text-fg-muted">{t('noQr')}</p>
                <ActionDialog
                  testId="second-factor-confirm"
                  trigger={t('enterCode')}
                  title={t('enterCode')}
                  fields={[codeField(t('code'), t('codeHint'))]}
                  toBody={codeBody}
                  schema={secondFactorCodeRequestSchema}
                  submit={(body) => apiData(`${BASE}/confirm`, recoveryCodesDtoSchema, { method: 'POST', body })}
                  submitLabel={t('confirm')}
                  refresh={false}
                  onDone={(r) => setCodes(r.recoveryCodes)}
                />
              </div>
            )}
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

export function SecondFactorCard() {
  const t = useTranslations('settings.secondFactor');
  const locale = useUiLocale();
  const query = useQuery({ queryKey: KEY, queryFn: () => apiData(BASE, secondFactorDtoSchema) });
  return (
    <Card>
      <CardHeader title={t('title')} description={t('subtitle')} />
      <QueryState query={query} rows={2}>
        {(factor) => (
          <CardBody className="grid gap-3">
            <p className="flex flex-wrap items-center gap-2">
              <Badge tone={factor.enabled ? 'success' : 'neutral'}>{factor.enabled ? t('on') : t('off')}</Badge>
              {factor.enabled && (
                <span className="text-fg-muted">
                  {factor.enabledAt && t('since', { date: formatDateTime(factor.enabledAt, locale) })}{' '}
                  {t('codesLeft', { count: formatInteger(factor.recoveryCodesLeft, locale) })}
                </span>
              )}
            </p>
            <div className="flex flex-wrap gap-2">
              {factor.enabled ? (
                <>
                  <ActionDialog
                    trigger={t('replaceCodes')}
                    triggerProps={{ size: 'sm', variant: 'secondary' }}
                    title={t('replaceCodes')}
                    description={t('replaceCodesBody')}
                    fields={[codeField(t('code'), t('codeHint'))]}
                    toBody={codeBody}
                    schema={secondFactorCodeRequestSchema}
                    submit={(body) => apiData(`${BASE}/recovery-codes`, recoveryCodesDtoSchema, { method: 'POST', body })}
                    submitLabel={t('replaceCodes')}
                    result={(r) => <RecoveryCodes codes={r.recoveryCodes} />}
                  />
                  <ActionDialog
                    trigger={t('disable')}
                    triggerProps={{ size: 'sm', variant: 'secondary' }}
                    title={t('disable')}
                    description={t('disableBody')}
                    fields={[{ name: 'password', label: t('password'), type: 'password' }, codeField(t('code'), t('codeHint'))]}
                    toBody={(v) => ({ password: v.password, ...codeBody(v) })}
                    schema={disableSecondFactorSchema}
                    submit={(body) => apiData(`${BASE}/disable`, secondFactorDtoSchema, { method: 'POST', body })}
                    submitLabel={t('disable')}
                    danger
                    success={t('disabled')}
                  />
                </>
              ) : (
                <Enrolment />
              )}
            </div>
          </CardBody>
        )}
      </QueryState>
    </Card>
  );
}
