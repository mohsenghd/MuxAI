'use client';

import type { ModelDto } from '@muxai/contracts';
import { Badge, Card, EmptyState, formatInteger, Ltr, Money } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Cpu } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { DataTable } from '@/components/data-table';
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
            <DataTable
              testId="models-table"
              label={t('title')}
              rows={list}
              rowKey={(model) => model.id}
              empty={t('empty')}
              columns={[
                {
                  header: t('model'),
                  cell: (model) => (
                    <>
                      <span className="font-medium">{model.displayName}</span>
                      {model.demo && (
                        <Badge tone="warning" className="ms-2">
                          DEMO
                        </Badge>
                      )}
                      <Ltr className="block text-xs break-all text-fg-muted">{model.id}</Ltr>
                    </>
                  ),
                },
                {
                  header: t('capabilities'),
                  cell: (model) => (
                    <span className="flex flex-wrap gap-1">
                      {capabilities(model).map((capability) => (
                        <Badge key={capability}>{t(`capability.${capability}`)}</Badge>
                      ))}
                    </span>
                  ),
                },
                {
                  header: t('context'),
                  cell: (model) => (model.contextWindow === null ? '—' : formatInteger(model.contextWindow, locale)),
                },
                {
                  header: t('prices'),
                  cell: (model) => {
                    // Media models are sold per unit; their token prices are shown only when they charge any.
                    const tokens = (['input', 'cachedInput', 'output'] as const).filter(
                      (key) => model.kind === 'CHAT' || model.kind === 'EMBEDDING' || /[1-9]/.test(model.prices?.[key] ?? ''),
                    );
                    const units = (['perImage', 'perAudioSecond', 'perVideoSecond', 'perRequest'] as const).filter(
                      (key) => model.prices?.[key] !== undefined,
                    );
                    return (
                      <span className="text-xs">
                        {tokens.map((key) => (
                          <span key={key} className="block">
                            {t(key)} {t('perMillion')}: <Price value={model.prices?.[key]} />
                          </span>
                        ))}
                        {units.map((key) => (
                          <span key={key} className="block">
                            {t(key)}: <Price value={model.prices?.[key]} />
                          </span>
                        ))}
                        {tokens.length + units.length === 0 && '—'}
                      </span>
                    );
                  },
                },
              ]}
            />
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
