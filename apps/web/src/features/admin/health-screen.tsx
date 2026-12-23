'use client';

import { gatewayHealthDtoSchema, systemHealthSchema, type LatencyCounter } from '@muxai/contracts';
import { Badge, Button, Card, CardHeader, EmptyState, formatDateTime, formatInteger, Ltr } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { DataTable } from '@/components/data-table';
import { PageHeader, QueryState } from '@/components/page';
import { RequireOperator } from '@/components/require';
import { Stats } from '@/components/stat';
import { Status } from '@/components/status';
import { apiData } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';

export function useSystemHealth() {
  return useQuery({ queryKey: ['admin', 'system-health'], queryFn: () => apiData('/api/admin/system/health', systemHealthSchema) });
}
export function useGatewayHealth() {
  return useQuery({
    queryKey: ['admin', 'gateway-health'],
    queryFn: () => apiData('/api/admin/gateway/health', gatewayHealthDtoSchema),
  });
}

/** A due job waiting longer than this has no worker picking it up in time. */
const STALE_LAG_SECONDS = 300;

function Counters({ title, rows }: { title: string; rows: LatencyCounter[] }) {
  const t = useTranslations('admin.health');
  const locale = useUiLocale();
  const n = (value: number) => formatInteger(Math.round(value), locale);
  return (
    <Card>
      <CardHeader title={title} description={t('sinceStart')} />
      <DataTable
        label={title}
        rows={rows}
        rowKey={(r) => r.name}
        empty={t('noSamples')}
        columns={[
          { header: t('name'), cell: (r) => <Ltr className="text-xs break-all">{r.name}</Ltr> },
          { header: t('count'), cell: (r) => n(r.count) },
          { header: t('errors'), cell: (r) => `${n(r.clientErrors)} / ${n(r.serverErrors)}` },
          { header: t('avgMs'), cell: (r) => n(r.avgMs) },
          { header: t('p95Ms'), cell: (r) => n(r.p95Ms) },
        ]}
      />
    </Card>
  );
}

function Health() {
  const t = useTranslations('admin.health');
  const locale = useUiLocale();
  const system = useSystemHealth();
  const gateway = useGatewayHealth();
  const n = (value: number) => formatInteger(Math.round(value), locale);
  const megabytes = (bytes: number) => `${n(bytes / 1_048_576)} MB`;

  return (
    <div className="grid grid-cols-1 gap-4">
      <PageHeader
        title={t('title')}
        description={t('subtitle')}
        actions={
          <Button
            variant="secondary"
            loading={system.isFetching || gateway.isFetching}
            onClick={() => {
              void system.refetch();
              void gateway.refetch();
            }}
          >
            <RefreshCw aria-hidden="true" />
            {t('refresh')}
          </Button>
        }
      />
      <QueryState query={system} rows={6}>
        {(s) => (
          <>
            <Stats
              items={[
                [t('overall'), <Status key="o" value={s.status} />],
                [t('database'), s.database.ok ? t('latency', { ms: n(s.database.latencyMs ?? 0) }) : <Status key="d" value="down" />],
                [t('redis'), s.redis.ok ? t('latency', { ms: n(s.redis.latencyMs ?? 0) }) : <Status key="r" value="down" />],
                [t('uptime'), t('minutes', { count: n(s.uptimeSeconds / 60) })],
                [t('memory'), <bdi key="m">{megabytes(s.memory.rssBytes)}</bdi>],
                [t('eventLoop'), t('latency', { ms: n(s.eventLoopLag.p99Ms) })],
              ]}
            />
            <Card>
              <CardHeader title={t('queues')} />
              {s.jobs.queues === null ? (
                <EmptyState title={t('queuesUnavailable')} />
              ) : (
                <DataTable
                  label={t('queues')}
                  rows={s.jobs.queues}
                  rowKey={(q) => q.queue}
                  empty={t('noQueues')}
                  columns={[
                    { header: t('name'), cell: (q) => <Ltr className="text-xs break-all">{q.queue}</Ltr> },
                    { header: t('waiting'), cell: (q) => n(q.waiting) },
                    { header: t('active'), cell: (q) => n(q.active) },
                    { header: t('failed'), cell: (q) => n(q.failed) },
                    {
                      header: t('lag'),
                      // Older API builds send none of these: unknown is shown as a dash.
                      cell: (q) =>
                        q.lagSeconds === undefined ? (
                          '—'
                        ) : q.lagSeconds > STALE_LAG_SECONDS ? (
                          <Badge tone="warning">{t('lagStale', { count: n(q.lagSeconds) })}</Badge>
                        ) : (
                          t('seconds', { count: n(q.lagSeconds) })
                        ),
                    },
                    {
                      header: t('lastRun'),
                      cell: (q) => (q.lastRunAt === undefined ? '—' : q.lastRunAt === null ? <span className="text-fg-muted">{t('neverRun')}</span> : formatDateTime(q.lastRunAt, locale)),
                    },
                    {
                      header: t('lastFailed'),
                      cell: (q) => (q.lastFailedAt === undefined ? '—' : q.lastFailedAt === null ? t('noFailure') : formatDateTime(q.lastFailedAt, locale)),
                    },
                  ]}
                />
              )}
            </Card>
            <Counters title={t('routes')} rows={s.routes} />
            <Counters title={t('operations')} rows={s.operations} />
          </>
        )}
      </QueryState>
      <QueryState query={gateway} rows={6}>
        {(g) => (
          <>
            {g.sharedState === 'local' && (
              <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
                {t('localState')}
              </p>
            )}
            {g.unconfirmedSettlements > 0 && (
              <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
                {t('unconfirmed', { count: n(g.unconfirmedSettlements) })}
              </p>
            )}
            <Card>
              <CardHeader title={t('providerRoutes')} />
              <DataTable
                label={t('providerRoutes')}
                rows={g.providers.flatMap((p) => p.routes.map((r) => ({ ...r, provider: p.name, providerStatus: p.status })))}
                rowKey={(r) => r.routeId}
                empty={t('noRoutes')}
                columns={[
                  {
                    header: t('name'),
                    cell: (r) => (
                      <>
                        <Ltr className="break-all">{r.modelId}</Ltr>
                        <span className="block text-xs text-fg-muted">{r.provider}</span>
                        {r.accounts && (
                          <span className="block text-xs text-fg-muted">{t('capacityAccounts', { total: n(r.accounts.total), paused: n(r.accounts.paused) })}</span>
                        )}
                      </>
                    ),
                  },
                  { header: t('provider'), cell: (r) => <Status value={r.providerStatus} /> },
                  { header: t('breaker'), cell: (r) => <Status value={r.breaker} /> },
                  { header: t('failuresHour'), cell: (r) => `${n(r.failures)} / ${n(r.attempts)}` },
                  { header: t('p95Ms'), cell: (r) => (r.firstContentP95Ms === null ? '—' : n(r.firstContentP95Ms)) },
                ]}
              />
            </Card>
            <Card>
              <CardHeader title={t('recentFailures')} />
              <DataTable
                label={t('recentFailures')}
                rows={g.recentFailures}
                rowKey={(f) => f.requestId}
                empty={t('noFailures')}
                columns={[
                  { header: t('time'), cell: (f) => formatDateTime(f.createdAt, locale) },
                  { header: t('name'), cell: (f) => <Ltr className="break-all">{f.modelId}</Ltr> },
                  { header: t('status'), cell: (f) => <Status value={f.status} /> },
                  { header: t('errorCode'), cell: (f) => <Ltr className="text-xs break-all">{f.errorCode ?? '—'}</Ltr> },
                ]}
              />
            </Card>
          </>
        )}
      </QueryState>
    </div>
  );
}

export function AdminHealthScreen() {
  return (
    <RequireOperator>
      <Health />
    </RequireOperator>
  );
}
