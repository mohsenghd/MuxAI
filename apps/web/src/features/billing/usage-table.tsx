'use client';

import type { UsageRecordDto } from '@muxai/contracts';
import { Badge, formatDateTime, formatInteger, Ltr, Money, Table, Td, Th } from '@muxai/ui';
import { useTranslations } from 'next-intl';
import { useUiLocale } from '@/lib/locale';

const tone = { completed: 'success', partial: 'warning', failed: 'danger' } as const;

export function UsageTable({ rows }: { rows: UsageRecordDto[] }) {
  const t = useTranslations('billing.usage');
  const locale = useUiLocale();
  return (
    <Table label={t('title')}>
      <thead>
        <tr>
          <Th>{t('time')}</Th>
          <Th>{t('model')}</Th>
          <Th>{t('inputTokens')}</Th>
          <Th>{t('outputTokens')}</Th>
          <Th>{t('charged')}</Th>
          <Th>{t('outcome')}</Th>
          <Th>{t('requestId')}</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            <Td>{formatDateTime(row.createdAt, locale)}</Td>
            <Td>
              <Ltr>{row.modelId}</Ltr>
            </Td>
            <Td className="tabular-nums">
              {formatInteger(row.inputTokens + row.cachedInputTokens, locale)}
              {row.cachedInputTokens > 0 && (
                <span className="ms-1 text-xs text-fg-muted">
                  ({t('cached', { count: formatInteger(row.cachedInputTokens, locale) })})
                </span>
              )}
            </Td>
            <Td className="tabular-nums">{formatInteger(row.outputTokens, locale)}</Td>
            <Td>
              <Money value={row.charged} locale={locale} precision="cost" />
            </Td>
            <Td>
              <Badge tone={tone[row.outcome]}>{t(`outcomes.${row.outcome}`)}</Badge>
              {row.usageSource !== 'provider' && (
                <Badge className="ms-1">{t(`sources.${row.usageSource}`)}</Badge>
              )}
            </Td>
            <Td>
              <Ltr className="text-xs text-fg-muted">{row.requestId}</Ltr>
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
