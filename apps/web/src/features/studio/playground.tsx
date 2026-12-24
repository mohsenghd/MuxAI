'use client';

import {
  playgroundRequestSchema,
  playgroundToolSchema,
  type PlaygroundRequest,
  type StudioContextDto,
  type StudioStreamEvent,
  type StudioUsageDto,
} from '@muxai/contracts';
import {
  Button,
  Card,
  CardBody,
  CardHeader,
  Field,
  Input,
  Ltr,
  Money,
  normalizeDigits,
  Select,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from '@muxai/ui';
import { useQuery } from '@tanstack/react-query';
import { Play, Square } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { API_URL } from '@/lib/api/client';
import { useUiLocale } from '@/lib/locale';
import { studioApi } from './api.ts';
import { toFailure, useStudioError, type Failure } from './errors.ts';
import { buildExample, EXAMPLE_LANGUAGES } from './examples.ts';
import { CopyButton, Markdown } from './markdown.tsx';
import { DemoLabel, UsageLine } from './meta.tsx';
import { firstUsable, ModelSelect, ModelUnavailable } from './model-select.tsx';

interface Output {
  text: string;
  demo: boolean;
  tools: { name: string; arguments: string }[];
  usage: StudioUsageDto | null;
  charged: string | null;
  finish: string | null;
}

const EMPTY: Output = { text: '', demo: false, tools: [], usage: null, charged: null, finish: null };
const SCHEMA_SAMPLE = '{\n  "type": "object",\n  "properties": { "answer": { "type": "string" } },\n  "required": ["answer"]\n}';
const TOOLS_SAMPLE =
  '[\n  {\n    "name": "get_weather",\n    "description": "Current weather of a city",\n    "parameters": { "type": "object", "properties": { "city": { "type": "string" } } }\n  }\n]';

function parseJson<T>(source: string, schema: z.ZodType<T>): T | null {
  try {
    const result = schema.safeParse(JSON.parse(source));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function apply(output: Output, event: StudioStreamEvent): Output {
  switch (event.type) {
    case 'started':
      return { ...output, demo: event.demo };
    case 'delta':
      return { ...output, text: output.text + event.text };
    case 'tool_call': {
      const tools = [...output.tools];
      const call = tools[event.index] ?? { name: '', arguments: '' };
      tools[event.index] = {
        name: call.name + (event.name ?? ''),
        arguments: call.arguments + (event.argumentsDelta ?? ''),
      };
      return { ...output, tools };
    }
    case 'usage':
      return { ...output, usage: event.usage, charged: event.charged };
    case 'finish':
      return { ...output, finish: event.reason };
    default:
      return output;
  }
}

export function Playground({ workspaceId, context }: { workspaceId: string; context: StudioContextDto }) {
  const t = useTranslations('studio.playground');
  const studio = useTranslations('studio');
  const locale = useUiLocale();
  const describe = useStudioError();
  const [modelId, setModelId] = useState(() => firstUsable(context.models));
  const [system, setSystem] = useState('');
  const [prompt, setPrompt] = useState('');
  const [temperature, setTemperature] = useState('');
  const [maxTokens, setMaxTokens] = useState('512');
  const [format, setFormat] = useState<'text' | 'json_object' | 'json_schema'>('text');
  const [schema, setSchema] = useState(SCHEMA_SAMPLE);
  const [tools, setTools] = useState('');
  const [output, setOutput] = useState<Output | null>(null);
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const stopper = useRef<AbortController | null>(null);
  useEffect(() => () => stopper.current?.abort(), []);

  const model = context.models.find((m) => m.id === modelId);
  const parsedSchema = format === 'json_schema' ? parseJson(schema, z.record(z.string(), z.unknown())) : null;
  const parsedTools = tools.trim() && model?.capabilities.tools ? parseJson(tools, z.array(playgroundToolSchema).max(16)) : [];
  const temperatureText = normalizeDigits(temperature);
  const maxTokensText = normalizeDigits(maxTokens);

  const candidate = {
    model: modelId,
    system: system || undefined,
    prompt: prompt || ' ',
    temperature: temperatureText ? Number(temperatureText) : undefined,
    maxOutputTokens: maxTokensText ? Number(maxTokensText) : undefined,
    responseFormat: format === 'json_schema' ? { type: format, schema: parsedSchema } : { type: format },
    tools: parsedTools?.length ? parsedTools : undefined,
  };
  const parsed = playgroundRequestSchema.safeParse(candidate);
  const invalidField = parsed.success ? null : String(parsed.error.issues[0]?.path[0] ?? '');
  const request: PlaygroundRequest | null = parsed.success && parsedTools !== null ? parsed.data : null;

  const [debounced, setDebounced] = useState<string>('');
  const serialized = request && prompt ? JSON.stringify(request) : '';
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(serialized), 600);
    return () => clearTimeout(timer);
  }, [serialized]);
  const estimate = useQuery({
    queryKey: ['ws', workspaceId, 'studio', 'estimate', debounced],
    queryFn: ({ signal }) => studioApi.estimate(JSON.parse(debounced) as PlaygroundRequest, signal),
    enabled: debounced !== '',
    retry: false,
  });

  const run = async () => {
    if (!request || !prompt || model?.unavailable) return;
    const stop = new AbortController();
    stopper.current = stop;
    setRunning(true);
    setFailure(null);
    let current = EMPTY;
    setOutput(current);
    try {
      await studioApi.stream('/playground/run', request, stop.signal, (event) => {
        if (event.type === 'error') setFailure(event);
        current = apply(current, event);
        setOutput(current);
      });
    } catch (error) {
      if (!stop.signal.aborted) {
        setFailure(toFailure(error));
        setOutput(null);
      }
    }
    if (stop.signal.aborted) setOutput({ ...current, finish: 'stopped' });
    setRunning(false);
  };

  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader title={t('settings')} description={t('notStored')} />
        <CardBody className="grid gap-3">
          <Field id="pg-model" label={studio('model')}>
            <ModelSelect id="pg-model" models={context.models} value={modelId} onChange={(e) => setModelId(e.target.value)} />
          </Field>
          <ModelUnavailable model={model} />
          <Field id="pg-system" label={t('system')}>
            <Textarea id="pg-system" dir="auto" value={system} onChange={(e) => setSystem(e.target.value)} />
          </Field>
          <Field id="pg-prompt" label={t('prompt')}>
            <Textarea id="pg-prompt" dir="auto" className="min-h-28" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              id="pg-temperature"
              label={t('temperature')}
              hint={t('temperatureHint')}
              error={invalidField === 'temperature' ? t('temperatureError') : undefined}
            >
              <Input id="pg-temperature" dir="ltr" inputMode="decimal" value={temperature} aria-invalid={invalidField === 'temperature'} onChange={(e) => setTemperature(e.target.value)} />
            </Field>
            <Field id="pg-max" label={t('maxTokens')} error={invalidField === 'maxOutputTokens' ? t('maxTokensError') : undefined}>
              <Input id="pg-max" dir="ltr" inputMode="numeric" value={maxTokens} aria-invalid={invalidField === 'maxOutputTokens'} onChange={(e) => setMaxTokens(e.target.value)} />
            </Field>
          </div>
          <Field id="pg-format" label={t('format')} hint={model?.capabilities.structuredOutput ? undefined : t('noStructured')}>
            <Select
              id="pg-format"
              value={format}
              disabled={!model?.capabilities.structuredOutput}
              onChange={(e) => setFormat(e.target.value as typeof format)}
            >
              <option value="text">{t('formatText')}</option>
              <option value="json_object">{t('formatJson')}</option>
              <option value="json_schema">{t('formatSchema')}</option>
            </Select>
          </Field>
          {format === 'json_schema' && (
            <Field id="pg-schema" label={t('schema')} error={parsedSchema === null ? t('schemaError') : undefined}>
              <Textarea id="pg-schema" dir="ltr" spellCheck={false} className="min-h-32 font-mono text-xs" value={schema} aria-invalid={parsedSchema === null} onChange={(e) => setSchema(e.target.value)} />
            </Field>
          )}
          {model?.capabilities.tools ? (
            <Field id="pg-tools" label={t('tools')} hint={t('toolsHint')} error={parsedTools === null ? t('toolsError') : undefined}>
              <Textarea id="pg-tools" dir="ltr" spellCheck={false} className="min-h-24 font-mono text-xs" value={tools} aria-invalid={parsedTools === null} onChange={(e) => setTools(e.target.value)} />
              {!tools && (
                <Button variant="link" size="sm" className="justify-self-start px-0" onClick={() => setTools(TOOLS_SAMPLE)}>
                  {t('insertTool')}
                </Button>
              )}
            </Field>
          ) : (
            <p className="text-xs text-fg-muted">{t('noTools')}</p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            {running ? (
              <Button variant="secondary" onClick={() => stopper.current?.abort()}>
                <Square aria-hidden="true" />
                {studio('stop')}
              </Button>
            ) : (
              <Button disabled={!request || !prompt || !!model?.unavailable} onClick={() => void run()}>
                <Play aria-hidden="true" />
                {t('run')}
              </Button>
            )}
            <p className="text-xs text-fg-muted" aria-live="polite">
              {estimate.data && debounced ? (
                <>
                  {t('maxCost')} <Money value={estimate.data.maxCost} locale={locale} precision="cost" />
                </>
              ) : estimate.isError ? (
                describe(toFailure(estimate.error))
              ) : (
                t('estimateHint')
              )}
            </p>
          </div>
        </CardBody>
      </Card>

      <div className="grid min-w-0 content-start gap-4">
        <Card>
          <CardHeader title={t('response')} actions={output?.demo ? <DemoLabel /> : undefined} />
          <CardBody className="grid gap-3" aria-busy={running}>
            {failure && (
              <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
                {describe(failure)}
              </p>
            )}
            {!output && !failure && <p className="text-fg-muted">{t('responseEmpty')}</p>}
            {output?.text &&
              (format === 'text' ? (
                <Markdown text={output.text} />
              ) : (
                <pre dir="ltr" className="overflow-x-auto rounded-md bg-surface-muted p-3 font-mono text-xs whitespace-pre-wrap">
                  {output.text}
                </pre>
              ))}
            {output?.tools.map((call, i) => (
              <div key={i} className="rounded-md border border-border p-3">
                <p className="text-xs text-fg-muted">
                  {t('toolCall')} <Ltr>{call.name}</Ltr>
                </p>
                <pre dir="ltr" className="overflow-x-auto font-mono text-xs whitespace-pre-wrap">{call.arguments}</pre>
                <p className="mt-1 text-xs text-fg-muted">{t('toolNotExecuted')}</p>
              </div>
            ))}
            {output && !running && (
              <>
                {output.finish && (
                  <p className="text-xs text-fg-muted">
                    {t('finish')} <Ltr>{output.finish}</Ltr>
                  </p>
                )}
                <UsageLine usage={output.usage} charged={output.charged} />
                {output.text && <CopyButton text={() => output.text} />}
              </>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title={t('examples')} description={t('examplesHint')} />
          <CardBody>
            {request ? (
              <Tabs defaultValue="curl">
                <TabsList>
                  {EXAMPLE_LANGUAGES.map((language) => (
                    <TabsTrigger key={language} value={language}>
                      <bdi dir="ltr">{{ curl: 'cURL', powershell: 'PowerShell', python: 'Python', javascript: 'JavaScript' }[language]}</bdi>
                    </TabsTrigger>
                  ))}
                </TabsList>
                {EXAMPLE_LANGUAGES.map((language) => {
                  const code = buildExample(language, { ...request, prompt: prompt || t('promptPlaceholder') }, API_URL);
                  return (
                    <TabsContent key={language} value={language}>
                      <div dir="ltr" className="mt-2 rounded-md border border-border bg-surface-muted">
                        <div className="flex justify-end border-b border-border px-1">
                          <CopyButton text={() => code} />
                        </div>
                        <pre tabIndex={0} className="max-h-72 overflow-auto p-3 text-start font-mono text-xs">{code}</pre>
                      </div>
                    </TabsContent>
                  );
                })}
              </Tabs>
            ) : (
              <p className="text-fg-muted">{t('examplesInvalid')}</p>
            )}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
