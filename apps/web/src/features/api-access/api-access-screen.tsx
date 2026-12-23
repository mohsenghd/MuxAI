'use client';

import type { ApiKeyDto } from '@muxai/contracts';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  EmptyState,
  formatDate,
  formatDateTime,
  Ltr,
  Money,
  Table,
  Td,
  Th,
  toast,
} from '@muxai/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { api } from '@/lib/api/endpoints';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';
import { CreateKeyDialog } from './create-key-dialog.tsx';
import { HowToCall } from './how-to-call.tsx';

const tone = { ACTIVE: 'success', REVOKED: 'danger', EXPIRED: 'neutral' } as const;

function Keys({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('api');
  const common = useTranslations('common');
  const locale = useUiLocale();
  const message = useErrorMessage();
  const client = useQueryClient();
  const [revoking, setRevoking] = useState<ApiKeyDto | null>(null);
  const keys = useQuery({ queryKey: ['ws', workspaceId, 'api-keys'], queryFn: api.apiKeys });
  const revoke = useMutation({
    mutationFn: api.revokeApiKey,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['ws', workspaceId, 'api-keys'] });
      setRevoking(null);
      toast.success(t('revoked'));
    },
    onError: (error) => toast.error(message(error)),
  });

  return (
    <>
      <Card>
        <QueryState query={keys}>
          {(list) =>
            list.length === 0 ? (
              <EmptyState icon={KeyRound} title={t('emptyTitle')} description={t('emptyBody')} />
            ) : (
              <Table label={t('keys')}>
                <thead>
                  <tr>
                    <Th>{t('name')}</Th>
                    <Th>{t('prefix')}</Th>
                    <Th>{t('status')}</Th>
                    <Th>{t('createdAt')}</Th>
                    <Th>{t('expiresAt')}</Th>
                    <Th>{t('lastUsed')}</Th>
                    <Th>{t('limit')}</Th>
                    <Th>{t('models')}</Th>
                    <Th>
                      <span className="sr-only">{common('actions')}</span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((key) => (
                    <tr key={key.id}>
                      <Td className="font-medium">{key.name}</Td>
                      <Td>
                        <Ltr>{key.prefix}</Ltr>
                      </Td>
                      <Td>
                        <Badge tone={tone[key.status]}>{t(`statuses.${key.status}`)}</Badge>
                      </Td>
                      <Td>{formatDate(key.createdAt, locale)}</Td>
                      <Td>{key.expiresAt ? formatDate(key.expiresAt, locale) : t('never')}</Td>
                      <Td>{key.lastUsedAt ? formatDateTime(key.lastUsedAt, locale) : t('notUsed')}</Td>
                      <Td>
                        {key.spendingLimit ? (
                          <Money value={key.spendingLimit} locale={locale} precision="cost" />
                        ) : (
                          t('noLimit')
                        )}
                      </Td>
                      <Td>
                        {key.allowedModels ? (
                          <Ltr className="text-xs">{key.allowedModels.join(', ')}</Ltr>
                        ) : (
                          t('allModels')
                        )}
                      </Td>
                      <Td className="bg-surface sm:sticky sm:end-0 text-end">
                        {key.status === 'ACTIVE' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-danger"
                            aria-label={t('revokeNamed', { name: key.name })}
                            onClick={() => setRevoking(key)}
                          >
                            {t('revoke')}
                          </Button>
                        )}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )
          }
        </QueryState>
      </Card>
      <AlertDialog open={revoking !== null} onOpenChange={(open) => !open && setRevoking(null)}>
        <AlertDialogContent title={t('revokeTitle')} description={t('revokeBody', { name: revoking?.name ?? '' })}>
          <AlertDialogCancel asChild>
            <Button variant="secondary">{common('cancel')}</Button>
          </AlertDialogCancel>
          <Button variant="danger" loading={revoke.isPending} onClick={() => revoking && revoke.mutate(revoking.id)}>
            {t('revokeConfirm')}
          </Button>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function ApiAccessScreen() {
  const t = useTranslations('api');
  return (
    <RequireWorkspace>
      {(ws) => (
        <>
          <PageHeader title={t('title')} description={t('subtitle')} actions={<CreateKeyDialog workspaceId={ws.id} />} />
          <div className="grid grid-cols-1 gap-4">
            <Keys workspaceId={ws.id} />
            <HowToCall workspaceId={ws.id} />
          </div>
        </>
      )}
    </RequireWorkspace>
  );
}
