'use client';

// Up to three models side by side. Every column is its own request: its own reservation, stop,
// failure, usage and charge. Nothing is stored.
import { MAX_COMPARE_MODELS, type StudioContextDto, type StudioUsageDto } from '@muxai/contracts';
import { Button, Card, CardBody, CardHeader, Field, Input, Ltr, Money, normalizeDigits, Textarea } from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Play, Square } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useUiLocale } from '@/lib/locale';
import { studioApi } from './api.ts';
import { toFailure, useStudioError, type Failure } from './errors.ts';
import { Markdown } from './markdown.tsx';
import { DemoLabel, UsageLine } from './meta.tsx';

interface Column {
  model: string;
  text: string;
  demo: boolean;
  usage: StudioUsageDto | null;
  charged: string | null;
  failure: Failure | null;
  stopped: boolean;
  /** Null while running. */
  milliseconds: number | null;
}

export function Compare({ workspaceId, context }: { workspaceId: string; context: StudioContextDto }) {
  const t = useTranslations('studio.compare');
  const studio = useTranslations('studio');
  const locale = useUiLocale();
  const number = new Intl.NumberFormat(useLocale(), { maximumFractionDigits: 1 });
  const describe = useStudioError();
  const [selected, setSelected] = useState(() => context.models.filter((m) => !m.unavailable).slice(0, 2).map((m) => m.id));
  const [system, setSystem] = useState('');
  const [prompt, setPrompt] = useState('');
  const [maxTokens, setMaxTokens] = useState('512');
  const [columns, setColumns] = useState<Column[]>([]);
  const stoppers = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const running = stoppers.current;
    return () => running.forEach((stop) => stop.abort());
  }, []);

  const maxText = normalizeDigits(maxTokens);
  const maxOutputTokens = maxText ? Number(maxText) : undefined;
  const maxInvalid = maxOutputTokens !== undefined && !(Number.isInteger(maxOutputTokens) && maxOutputTokens > 0);
  const ready = selected.length > 0 && prompt.trim() !== '' && !maxInvalid;
  const running = columns.some((c) => c.milliseconds === null);
  const shared = {
    ...(system ? { system } : {}),
    prompt,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };

  const [debounced, setDebounced] = useState('');
  const serialized = ready ? JSON.stringify({ models: selected, ...shared }) : '';
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(serialized), 600);
    return () => clearTimeout(timer);
  }, [serialized]);
  const estimate = useQuery({
    queryKey: ['ws', workspaceId, 'studio', 'compare-estimate', debounced],
    queryFn: ({ signal }) => studioApi.compareEstimate(JSON.parse(debounced), signal),
    enabled: debounced !== '',
    retry: false,
  });
  const current = serialized !== '' && serialized === debounced ? estimate.data : undefined;

  const patch = (model: string, change: (column: Column) => Partial<Column>) =>
    setColumns((all) => all.map((c) => (c.model === model ? { ...c, ...change(c) } : c)));

  const runOne = async (model: string) => {
    const stop = new AbortController();
    stoppers.current.set(model, stop);
    const started = performance.now();
    try {
      await studioApi.stream('/compare/run', { model, ...shared }, stop.signal, (event) => {
        if (event.type === 'started') patch(model, () => ({ demo: event.demo }));
        else if (event.type === 'delta') patch(model, (c) => ({ text: c.text + event.text }));
        else if (event.type === 'usage') patch(model, () => ({ usage: event.usage, charged: event.charged }));
        else if (event.type === 'error') patch(model, () => ({ failure: event }));
      });
    } catch (error) {
      if (!stop.signal.aborted) patch(model, () => ({ failure: toFailure(error) }));
    }
    patch(model, () => ({ stopped: stop.signal.aborted, milliseconds: performance.now() - started }));
    stoppers.current.delete(model);
  };

  const run = () => {
    if (!ready || running) return;
    setColumns(
      selected.map((model) => ({
        model,
        text: '',
        demo: false,
        usage: null,
        charged: null,
        failure: null,
        stopped: false,
        milliseconds: null,
      })),
    );
    for (const model of selected) void runOne(model);
  };

  const toggle = (model: string, on: boolean) =>
    setSelected((all) => (on ? [...all, model] : all.filter((id) => id !== model)));
  const name = (id: string) => context.models.find((m) => m.id === id)?.displayName ?? id;

  return (
    <div className="grid min-w-0 gap-4">
      <Card>
        <CardHeader title={t('settings')} description={t('notStored')} />
        <CardBody className="grid gap-3">
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">{t('models')}</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {context.models.map((model) => (
                <label key={model.id} className="flex min-h-8 items-center gap-2">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={selected.includes(model.id)}
                    disabled={running || !!model.unavailable || (!selected.includes(model.id) && selected.length >= MAX_COMPARE_MODELS)}
                    onChange={(e) => toggle(model.id, e.target.checked)}
                  />
                  <Ltr>{model.displayName}</Ltr>
                  {model.unavailable && (
                    <span className="text-xs text-fg-muted">({studio(`modelUnavailable.${model.unavailable}.short`)})</span>
                  )}
                </label>
              ))}
            </div>
          </fieldset>
          <Field id="cmp-system" label={t('system')}>
            <Textarea id="cmp-system" dir="auto" value={system} onChange={(e) => setSystem(e.target.value)} />
          </Field>
          <Field id="cmp-prompt" label={t('prompt')}>
            <Textarea id="cmp-prompt" dir="auto" className="min-h-24" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </Field>
          <Field id="cmp-max" label={t('maxTokens')} error={maxInvalid ? t('maxTokensError') : undefined}>
            <Input id="cmp-max" dir="ltr" inputMode="numeric" className="max-w-40" value={maxTokens} aria-invalid={maxInvalid} onChange={(e) => setMaxTokens(e.target.value)} />
          </Field>
          <div className="flex flex-wrap items-center gap-3">
            {running ? (
              <Button variant="secondary" onClick={() => stoppers.current.forEach((stop) => stop.abort())}>
                <Square aria-hidden="true" />
                {t('stopAll')}
              </Button>
            ) : (
              <Button disabled={!ready} onClick={run}>
                <Play aria-hidden="true" />
                {t('run')}
              </Button>
            )}
            <div className="min-w-0 text-xs text-fg-muted" aria-live="polite">
              {current ? (
                <>
                  <p>
                    {t('estimate')} <Money value={current.total} locale={locale} precision="cost" />
                  </p>
                  <ul>
                    {current.models.map((row) => (
                      <li key={row.model}>
                        <Ltr>{name(row.model)}</Ltr>{' '}
                        {row.maxCost === null ? (
                          <span className="text-danger">{describe({ code: row.errorCode ?? 'UNKNOWN' })}</span>
                        ) : (
                          <>
                            {t('modelMax')} <Money value={row.maxCost} locale={locale} precision="cost" />
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              ) : estimate.isError ? (
                describe(toFailure(estimate.error))
              ) : (
                t('estimateHint')
              )}
            </div>
          </div>
        </CardBody>
      </Card>

      {columns.length === 0 ? (
        <p className="text-fg-muted">{t('empty')}</p>
      ) : (
        <div className={`grid min-w-0 items-start gap-4 ${columns.length === 3 ? 'lg:grid-cols-3' : columns.length === 2 ? 'lg:grid-cols-2' : ''}`}>
          {columns.map((column) => (
            <Card key={column.model} className="min-w-0">
              <CardHeader
                title={<Ltr>{name(column.model)}</Ltr>}
                actions={column.demo ? <DemoLabel /> : undefined}
              />
              <CardBody className="grid min-w-0 gap-3" aria-busy={column.milliseconds === null}>
                {column.failure && (
                  <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
                    {describe(column.failure)}
                  </p>
                )}
                {column.text ? (
                  <Markdown text={column.text} />
                ) : (
                  !column.failure && <p className="text-fg-muted">{column.milliseconds === null ? studio('thinking') : studio('noOutput')}</p>
                )}
                {column.milliseconds === null ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="justify-self-start"
                    aria-label={t('stopOne', { model: name(column.model) })}
                    onClick={() => stoppers.current.get(column.model)?.abort()}
                  >
                    <Square aria-hidden="true" />
                    {studio('stop')}
                  </Button>
                ) : (
                  <>
                    {column.stopped && <p className="text-xs text-warning">{t('stopped')}</p>}
                    <p className="text-xs text-fg-muted">{t('time', { seconds: number.format(column.milliseconds / 1000) })}</p>
                    <UsageLine usage={column.usage} charged={column.charged} always={column.stopped || column.text !== ''} />
                  </>
                )}
              </CardBody>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
