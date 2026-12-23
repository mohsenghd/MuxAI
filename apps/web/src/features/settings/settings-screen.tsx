'use client';

import { Badge, Card, CardBody, CardHeader } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { LanguageSwitcher } from '@/components/language-switcher';
import { PageHeader } from '@/components/page';
import { useMe } from '@/lib/api/queries';

export function SettingsScreen() {
  const t = useTranslations('settings');
  const { data: me } = useMe();
  if (!me) return null;
  return (
    <>
      <PageHeader title={t('title')} />
      <div className="grid max-w-2xl gap-4">
        <Card>
          <CardHeader title={t('account')} description={t('accountReadOnly')} />
          <CardBody>
            <dl className="grid gap-2 sm:grid-cols-[10rem_1fr]">
              <dt className="text-fg-muted">{t('name')}</dt>
              <dd>{me.user.name}</dd>
              <dt className="text-fg-muted">{t('email')}</dt>
              <dd>
                <bdi dir="ltr">{me.user.email}</bdi>
              </dd>
              <dt className="text-fg-muted">{t('workspaces')}</dt>
              <dd className="grid gap-1">
                {me.memberships.map((m) => (
                  <span key={m.workspaceId}>
                    {m.workspaceName} <Badge>{t(`roles.${m.role}`)}</Badge>
                  </span>
                ))}
              </dd>
            </dl>
          </CardBody>
        </Card>
        <Card>
          <CardHeader title={t('language')} description={t('languageHint')} actions={<LanguageSwitcher />} />
        </Card>
      </div>
    </>
  );
}
