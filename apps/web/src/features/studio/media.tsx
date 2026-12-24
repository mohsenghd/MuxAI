'use client';

// Image, audio and video. What a model can do comes from the server; without a capable model the
// tab says it is unavailable. Demo results are always labelled.
import {
  MAX_AUDIO_BYTES,
  MAX_EDIT_IMAGE_BYTES,
  MAX_MEDIA_PROMPT_CHARS,
  mediaRequestSchema,
  type MediaJobDto,
  type MediaModelDto,
  type MediaOperationName,
  type MediaRequestInput,
  type StudioContextDto,
} from '@muxai/contracts';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Ltr,
  Money,
  normalizeDigits,
  Select,
  Textarea,
  toast,
} from '@muxai/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Construction, Download, Square, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { QueryState } from '@/components/page';
import { useUiLocale } from '@/lib/locale';
import { studioApi } from './api.ts';
import { toFailure, useStudioError } from './errors.ts';
import { firstUsable, ModelSelect, ModelUnavailable } from './model-select.tsx';
import { DemoLabel } from './meta.tsx';

const active = (job: MediaJobDto) => job.status === 'QUEUED' || job.status === 'RUNNING';

export function MediaStudio({
  workspaceId,
  context,
  operation,
  locked = false,
}: {
  workspaceId: string;
  context: StudioContextDto;
  operation: MediaOperationName;
  locked?: boolean;
}) {
  const t = useTranslations('studio.media');
  const models = useQuery({ queryKey: ['ws', workspaceId, 'studio', 'media-models'], queryFn: studioApi.mediaModels });
  if (locked) return <Jobs workspaceId={workspaceId} operation={operation} />;
  return (
    <QueryState query={models}>
      {(all) => {
        const usable = all.filter((m) => m.operations.includes(operation));
        return (
          <div className="grid min-w-0 gap-4 lg:grid-cols-2">
            {usable.length === 0 || context.allowanceUnavailable ? (
              <div className="rounded-lg border border-dashed border-border-strong bg-surface">
                <EmptyState
                  icon={Construction}
                  title={t(`unavailable.${operation}`)}
                  description={t(context.allowanceUnavailable ? 'needsSubscription' : 'noModel')}
                />
              </div>
            ) : (
              <MediaForm workspaceId={workspaceId} models={usable} operation={operation} />
            )}
            <Jobs workspaceId={workspaceId} operation={operation} />
          </div>
        );
      }}
    </QueryState>
  );
}

function MediaForm({
  workspaceId,
  models,
  operation,
}: {
  workspaceId: string;
  models: MediaModelDto[];
  operation: MediaOperationName;
}) {
  const t = useTranslations('studio.media');
  const studio = useTranslations('studio');
  const locale = useUiLocale();
  const describe = useStudioError();
  const client = useQueryClient();
  const [modelId, setModelId] = useState(() => firstUsable(models));
  const [prompt, setPrompt] = useState('');
  const [count, setCount] = useState('1');
  const [size, setSize] = useState('');
  const [voice, setVoice] = useState('');
  const [duration, setDuration] = useState('3');
  const [language, setLanguage] = useState<'' | 'fa' | 'en'>('');
  const file = useRef<HTMLInputElement>(null);
  const [audio, setAudio] = useState<File | null>(null);
  const [rejected, setRejected] = useState<string | null>(null);
  const model = models.find((m) => m.id === modelId) ?? models[0]!;
  const sourceInput = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState<File | null>(null);
  const editing = operation === 'image' && model.imageEdit && source !== null;

  const candidate = {
    type: operation,
    model: model.id,
    ...(operation === 'speech'
      ? { text: prompt, voice: voice || model.voices[0] }
      : { prompt, size: size || model.sizes[0] }),
    ...(operation === 'image' ? { count: Number(normalizeDigits(count)) } : {}),
    ...(operation === 'video' ? { durationSeconds: Number(normalizeDigits(duration)) } : {}),
  };
  const parsed = operation === 'transcription' ? null : mediaRequestSchema.safeParse(candidate);
  const request: MediaRequestInput | null = parsed?.success ? parsed.data : null;

  const [debounced, setDebounced] = useState('');
  const serialized = request ? JSON.stringify(request) : '';
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(serialized), 600);
    return () => clearTimeout(timer);
  }, [serialized]);
  const estimate = useQuery({
    queryKey: ['ws', workspaceId, 'studio', 'media-estimate', debounced],
    queryFn: ({ signal }) => studioApi.mediaEstimate(JSON.parse(debounced) as MediaRequestInput, signal),
    enabled: debounced !== '',
    retry: false,
  });

  const create = useMutation({
    mutationFn: () => {
      if (operation === 'transcription') return studioApi.transcribe(audio!, model.id, language);
      if (editing && request?.type === 'image') return studioApi.editImage(source, request);
      return studioApi.createMediaJob(request!);
    },
    onSuccess: () => {
      setAudio(null);
      if (file.current) file.current.value = '';
      setSource(null);
      if (sourceInput.current) sourceInput.current.value = '';
      void client.invalidateQueries({ queryKey: ['ws', workspaceId, 'studio', 'media-jobs', operation] });
    },
  });
  const ready = !model.unavailable && (operation === 'transcription' ? audio !== null : request !== null);

  return (
    <Card>
      <CardHeader title={t(`title.${operation}`)} actions={model.demo ? <DemoLabel /> : undefined} />
      <CardBody className="grid gap-3">
        <Field id={`${operation}-model`} label={studio('model')}>
          <ModelSelect id={`${operation}-model`} models={models} value={model.id} onChange={(e) => setModelId(e.target.value)} />
        </Field>
        <ModelUnavailable model={model} />
        {operation === 'transcription' ? (
          <>
            <Field id="media-audio" label={t('audioFile')} hint={t('audioHint')}>
              <Input
                id="media-audio"
                ref={file}
                type="file"
                accept=".wav,audio/wav"
                onChange={(e) => {
                  const chosen = e.target.files?.[0] ?? null;
                  // `accept` is only a hint to the file dialog; the server checks the content again.
                  const problem = !chosen
                    ? null
                    : !/\.wav$/i.test(chosen.name)
                      ? 'UNSUPPORTED_AUDIO'
                      : chosen.size > MAX_AUDIO_BYTES
                        ? 'FILE_TOO_LARGE'
                        : null;
                  setRejected(problem);
                  if (problem) e.target.value = '';
                  setAudio(problem ? null : chosen);
                }}
              />
            </Field>
            {rejected && (
              <p role="alert" className="text-sm text-danger">
                {describe({ code: rejected })}
              </p>
            )}
            <Field id="media-language" label={t('language')}>
              <Select id="media-language" value={language} onChange={(e) => setLanguage(e.target.value as typeof language)}>
                <option value="">{t('languageAuto')}</option>
                <option value="fa">فارسی</option>
                <option value="en">English</option>
              </Select>
            </Field>
          </>
        ) : (
          <Field id={`${operation}-prompt`} label={t(operation === 'speech' ? 'speechText' : 'prompt')}>
            <Textarea
              id={`${operation}-prompt`}
              dir="auto"
              className="min-h-24"
              maxLength={MAX_MEDIA_PROMPT_CHARS}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </Field>
        )}
        {operation === 'image' &&
          (model.imageEdit ? (
            <Field id="image-source" label={t('sourceImage')} hint={t('sourceImageHint')}>
              <Input
                id="image-source"
                ref={sourceInput}
                type="file"
                accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                onChange={(e) => {
                  const chosen = e.target.files?.[0] ?? null;
                  const problem = !chosen
                    ? null
                    : !/\.(png|jpe?g|webp)$/i.test(chosen.name)
                      ? 'UNSUPPORTED_FILE_TYPE'
                      : chosen.size > MAX_EDIT_IMAGE_BYTES
                        ? 'FILE_TOO_LARGE'
                        : null;
                  setRejected(problem);
                  if (problem) e.target.value = '';
                  setSource(problem ? null : chosen);
                }}
              />
            </Field>
          ) : (
            <p className="text-xs text-fg-muted">
              {t(models.some((m) => m.imageEdit) ? 'editOtherModel' : 'editUnavailable')}
            </p>
          ))}
        {operation === 'image' && rejected && (
          <p role="alert" className="text-sm text-danger">
            {describe({ code: rejected })}
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {(operation === 'image' || operation === 'video') && model.sizes.length > 0 && (
            <Field id={`${operation}-size`} label={t('size')}>
              <Select id={`${operation}-size`} dir="ltr" value={size || model.sizes[0]} onChange={(e) => setSize(e.target.value)}>
                {model.sizes.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {operation === 'image' && (
            <Field id="image-count" label={t('count', { max: model.maxCount })}>
              <Input id="image-count" dir="ltr" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} />
            </Field>
          )}
          {operation === 'video' && (
            <Field id="video-duration" label={t('duration', { max: model.maxDurationSeconds ?? 0 })}>
              <Input id="video-duration" dir="ltr" inputMode="numeric" value={duration} onChange={(e) => setDuration(e.target.value)} />
            </Field>
          )}
          {operation === 'speech' && model.voices.length > 0 && (
            <Field id="speech-voice" label={t('voice')}>
              <Select id="speech-voice" dir="ltr" value={voice || model.voices[0]} onChange={(e) => setVoice(e.target.value)}>
                {model.voices.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>
        {create.isError && (
          <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
            {describe(toFailure(create.error))}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={!ready} loading={create.isPending} onClick={() => create.mutate()}>
            {t(editing ? 'edit' : `generate.${operation}`)}
          </Button>
          <p className="text-xs text-fg-muted" aria-live="polite">
            {estimate.data && debounced === serialized && debounced ? (
              <>
                {t('maxCost')} <Money value={estimate.data.maxCost} locale={locale} precision="cost" />
              </>
            ) : estimate.isError ? (
              describe(toFailure(estimate.error))
            ) : null}
          </p>
        </div>
      </CardBody>
    </Card>
  );
}

function Jobs({ workspaceId, operation }: { workspaceId: string; operation: MediaOperationName }) {
  const t = useTranslations('studio.media');
  const describe = useStudioError();
  const client = useQueryClient();
  const key = ['ws', workspaceId, 'studio', 'media-jobs', operation];
  const jobs = useQuery({
    queryKey: key,
    queryFn: () => studioApi.mediaJobs(operation),
    refetchInterval: (query) => (query.state.data?.some(active) ? 1_000 : false),
  });
  const finished = jobs.data?.filter((j) => !active(j)).length;
  useEffect(() => {
    // A finished job has been charged.
    void client.invalidateQueries({ queryKey: ['ws', workspaceId, 'studio', 'context'] });
  }, [finished, client, workspaceId]);
  const act = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onError: (error) => toast.error(describe(toFailure(error))),
    onSettled: () => void client.invalidateQueries({ queryKey: key }),
  });

  return (
    <Card className="min-w-0">
      <CardHeader title={t('results')} />
      <CardBody className="grid min-w-0 gap-3">
        <QueryState query={jobs}>
          {(rows) =>
            rows.length === 0 ? (
              <p className="text-fg-muted">{t('empty')}</p>
            ) : (
              <ul className="grid grid-cols-[minmax(0,1fr)] gap-3">
                {rows.map((job) => (
                  <Job
                    key={job.id}
                    workspaceId={workspaceId}
                    job={job}
                    onCancel={() => act.mutate(() => studioApi.cancelMediaJob(job.id))}
                    onDelete={() => act.mutate(() => studioApi.removeMediaJob(job.id))}
                    onDownload={(index) =>
                      act.mutate(async () => {
                        const link = await studioApi.mediaLink(job.id, index, false);
                        window.location.assign(link.url);
                      })
                    }
                  />
                ))}
              </ul>
            )
          }
        </QueryState>
      </CardBody>
    </Card>
  );
}

function Job({
  workspaceId,
  job,
  onCancel,
  onDelete,
  onDownload,
}: {
  workspaceId: string;
  job: MediaJobDto;
  onCancel: () => void;
  onDelete: () => void;
  onDownload: (index: number) => void;
}) {
  const t = useTranslations('studio.media');
  const errors = useTranslations('studio.errors');
  const locale = useUiLocale();
  const describe = useStudioError();
  return (
    <li className="grid min-w-0 gap-2 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <p dir="auto" className="min-w-0 flex-1 basis-32 truncate">
          {job.prompt}
        </p>
        <Badge tone={job.status === 'COMPLETE' ? 'success' : job.status === 'FAILED' ? 'danger' : 'neutral'}>
          {t(`status.${job.status}`)}
        </Badge>
        {job.demo && <DemoLabel />}
      </div>
      {active(job) && (
        <div className="flex items-center gap-2">
          <progress className="h-2 min-w-0 flex-1" max={100} value={job.progress} aria-label={t('progress')} />
          <Button variant="secondary" size="sm" onClick={onCancel}>
            <Square aria-hidden="true" />
            {t('cancel')}
          </Button>
        </div>
      )}
      {active(job) && <p className="text-xs text-fg-muted">{t('cancelNote')}</p>}
      {job.errorCode && (
        <p className="text-sm text-danger">
          {errors.has(job.errorCode) ? errors(job.errorCode) : describe({ code: job.errorCode })}
        </p>
      )}
      {/* Whether a hold remains is billing's knowledge; these say what is known here. */}
      {job.status === 'CANCELLED' && <p className="text-xs text-fg-muted">{t('cancelledHold')}</p>}
      {job.errorCode === 'UPSTREAM_TIMEOUT' && <p className="text-xs text-fg-muted">{t('timeoutHold')}</p>}
      {job.text && (
        <p dir="auto" className="rounded-md bg-surface-muted p-2 break-words whitespace-pre-wrap">
          {job.text}
        </p>
      )}
      {job.files.map((file) => (
        <div key={file.index} className="grid min-w-0 gap-1">
          <Preview workspaceId={workspaceId} jobId={job.id} index={file.index} mediaType={file.mediaType} label={job.prompt} />
          <Button variant="ghost" size="sm" className="justify-self-start" onClick={() => onDownload(file.index)}>
            <Download aria-hidden="true" />
            <Ltr>{file.name}</Ltr>
          </Button>
        </div>
      ))}
      {!active(job) && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
          <Ltr>{job.model}</Ltr>
          {job.charged && (
            <span>
              {t('cost')} <Money value={job.charged} locale={locale} precision="cost" />
            </span>
          )}
          <Button variant="ghost" size="icon" className="ms-auto size-8" aria-label={t('delete')} onClick={onDelete}>
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      )}
    </li>
  );
}

/** A short-lived link bound to this session; renewed before it expires. */
function Preview({
  workspaceId,
  jobId,
  index,
  mediaType,
  label,
}: {
  workspaceId: string;
  jobId: string;
  index: number;
  mediaType: string;
  label: string;
}) {
  const link = useQuery({
    queryKey: ['ws', workspaceId, 'studio', 'media-link', jobId, index],
    queryFn: () => studioApi.mediaLink(jobId, index, true),
    staleTime: 4 * 60_000,
    refetchInterval: 4 * 60_000,
  });
  if (!link.data) return null;
  const { url } = link.data;
  if (mediaType.startsWith('image/')) {
    // A signed, per-session URL: next/image could neither fetch nor cache it.
    return <img src={url} alt={label} className="max-h-72 max-w-full justify-self-start rounded-md border border-border" />;
  }
  if (mediaType.startsWith('audio/')) return <audio controls preload="metadata" src={url} className="w-full min-w-0" />;
  if (mediaType.startsWith('video/')) return <video controls preload="metadata" src={url} className="max-w-full justify-self-start rounded-md border border-border" />;
  return null;
}
