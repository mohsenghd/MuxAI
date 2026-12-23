'use client';

import type { ModelDto } from '@muxai/contracts';
import { Badge, Card, EmptyState, formatInteger, Ltr, Money, Table, Td, Th } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Cpu } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { PageHeader, QueryState } from '@/components/page';
import { RequireWorkspace } from '@/components/require';
import { api } from '@/lib/api/endpoints';
import { useUiLocale } from '@/lib/locale';

function Price({ value }: { value: string | undefined }) {
  const locale = useUiLocale();
  return value === undefined ? <>—</> : <Money value={value} locale={locale} precision="cost" />;
}

function Models({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations('models');
  const locale = useUiLocale();
  const models = useQuery({ queryKey: ['ws', workspaceId, 'models'], queryFn: api.models });
  const capabilities = (model: ModelDto) =>
    (Object.keys(model.capabilities) as (keyof ModelDto['capabilities'])[]).filter((k) => model.capabilities[k]);

  return (
    <Card>
      <QueryState query={models}>
        {(list) =>
          list.length === 0 ? (
            <EmptyState icon={Cpu} title={t('empty')} description={t('emptyBody')} />
          ) : (
            <Table label={t('title')}>
              <thead>
                <tr>
                  <Th>{t('model')}</Th>
                  <Th>{t('capabilities')}</Th>
                  <Th>{t('context')}</Th>
                  <Th>{t('input')}</Th>
                  <Th>{t('cachedInput')}</Th>
                  <Th>{t('output')}</Th>
                </tr>
              </thead>
              <tbody>
                {list.map((model) => (
                  <tr key={model.id}>
                    <Td>
                      <span className="font-medium">{model.displayName}</span>
                      {model.demo && (
                        <Badge tone="warning" className="ms-2">
                          DEMO
                        </Badge>
                      )}
                      <Ltr className="block text-xs text-fg-muted">{model.id}</Ltr>
                    </Td>
                    <Td className="whitespace-normal">
                      <span className="flex min-w-40 flex-wrap gap-1">
                        {capabilities(model).map((capability) => (
                          <Badge key={capability}>{t(`capability.${capability}`)}</Badge>
                        ))}
                      </span>
                    </Td>
                    <Td className="tabular-nums">
                      {model.contextWindow === null ? '—' : formatInteger(model.contextWindow, locale)}
                    </Td>
                    <Td>
                      <Price value={model.prices?.input} />
                    </Td>
                    <Td>
                      <Price value={model.prices?.cachedInput} />
                    </Td>
                    <Td>
                      <Price value={model.prices?.output} />
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )
        }
      </QueryState>
    </Card>
  );
}

export function ModelsScreen() {
  const t = useTranslations('models');
  return (
    <>
      <PageHeader title={t('title')} description={t('subtitle')} />
      <RequireWorkspace>{(ws) => <Models workspaceId={ws.id} />}</RequireWorkspace>
    </>
  );
}
