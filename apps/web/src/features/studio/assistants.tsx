'use client';

// Named presets: instructions, model, parameters and read-only tools.
import { assistantInputSchema, type AssistantDto, type AssistantInput, type AssistantTool, type StudioContextDto } from '@muxai/contracts';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Checkbox,
  Dialog,
  DialogContent,
  Field,
  Input,
  Ltr,
  Money,
  normalizeDigits,
  Textarea,
  toast,
} from '@muxai/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquare, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { QueryState } from '@/components/page';
import { useUiLocale } from '@/lib/locale';
import { studioApi } from './api.ts';
import { toFailure, useStudioError } from './errors.ts';
import { firstUsable, ModelSelect, ModelUnavailable } from './model-select.tsx';

export function Assistants({
  workspaceId,
  context,
  onChat,
  locked = false,
}: {
  workspaceId: string;
  context: StudioContextDto;
  locked?: boolean;
  onChat: (assistantId: string) => void;
}) {
  const t = useTranslations('studio.assistants');
  const common = useTranslations('common');
  const describe = useStudioError();
  const locale = useUiLocale();
  const client = useQueryClient();
  const [editing, setEditing] = useState<AssistantDto | 'new' | null>(null);
  const [deleting, setDeleting] = useState<AssistantDto | null>(null);
  const key = ['ws', workspaceId, 'studio', 'assistants'];
  const assistants = useQuery({ queryKey: key, queryFn: studioApi.assistants });
  const remove = useMutation({
    mutationFn: studioApi.removeAssistant,
    onError: (error) => toast.error(describe(toFailure(error))),
    onSettled: () => {
      setDeleting(null);
      void client.invalidateQueries({ queryKey: key });
    },
  });

  return (
    <Card>
      <CardHeader
        title={t('title')}
        description={t('description')}
        actions={
          locked ? undefined : (
            <Button size="sm" disabled={context.models.length === 0} onClick={() => setEditing('new')}>
              <Plus aria-hidden="true" />
              {t('create')}
            </Button>
          )
        }
      />
      <CardBody>
        <QueryState query={assistants}>
          {(rows) =>
            rows.length === 0 ? (
              <p className="text-fg-muted">{t('empty')}</p>
            ) : (
              <ul className="grid grid-cols-[minmax(0,1fr)] divide-y divide-border">
                {rows.map((a) => (
                  <li key={a.id} className="flex min-w-0 flex-wrap items-center gap-2 py-2">
                    <div className="min-w-0 flex-1 basis-40">
                      <p className="flex flex-wrap items-center gap-2 font-medium">
                        <bdi className="truncate">{a.name}</bdi>
                        <Badge tone="neutral">{t(a.visibility === 'WORKSPACE' ? 'workspaceBadge' : 'privateBadge')}</Badge>
                      </p>
                      {a.description && (
                        <p dir="auto" className="text-xs break-words text-fg-muted">
                          {a.description}
                        </p>
                      )}
                      <p className="text-xs text-fg-muted">
                        <Ltr>{a.model}</Ltr>
                        {a.tools.map((tool) => ` · ${t(tool)}`)}
                        {a.maxCostPerRun && (
                          <>
                            {' · '}
                            {t('costLimitShort')} <Money value={a.maxCostPerRun} locale={locale} precision="cost" />
                          </>
                        )}
                      </p>
                    </div>
                    {!locked && (
                      <Button variant="secondary" size="sm" onClick={() => onChat(a.id)}>
                        <MessageSquare aria-hidden="true" />
                        {t('chat')}
                      </Button>
                    )}
                    {a.canManage && (
                      <>
                        {!locked && (
                          <Button variant="ghost" size="icon" className="size-8" aria-label={t('edit', { name: a.name })} onClick={() => setEditing(a)}>
                            <Pencil aria-hidden="true" />
                          </Button>
                        )}
                        <Button variant="ghost" size="icon" className="size-8" aria-label={t('delete', { name: a.name })} onClick={() => setDeleting(a)}>
                          <Trash2 aria-hidden="true" />
                        </Button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )
          }
        </QueryState>
      </CardBody>

      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent title={t(editing === 'new' ? 'createTitle' : 'editTitle')} closeLabel={common('close')}>
          {editing !== null && (
            <AssistantForm
              workspaceId={workspaceId}
              context={context}
              assistant={editing === 'new' ? null : editing}
              onSaved={() => {
                setEditing(null);
                void client.invalidateQueries({ queryKey: key });
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent title={t('deleteTitle')} description={t('deleteBody', { name: deleting?.name ?? '' })}>
          <AlertDialogCancel asChild>
            <Button variant="secondary">{common('cancel')}</Button>
          </AlertDialogCancel>
          <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate(deleting!.id)}>
            {t('confirmDelete')}
          </Button>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

const numberOrNull = (text: string): number | null => (text.trim() ? Number(normalizeDigits(text)) : null);

function AssistantForm({
  workspaceId,
  context,
  assistant,
  onSaved,
}: {
  workspaceId: string;
  context: StudioContextDto;
  assistant: AssistantDto | null;
  onSaved: () => void;
}) {
  const t = useTranslations('studio.assistants');
  const describe = useStudioError();
  const [name, setName] = useState(assistant?.name ?? '');
  const [description, setDescription] = useState(assistant?.description ?? '');
  const [instructions, setInstructions] = useState(assistant?.instructions ?? '');
  const [model, setModel] = useState(() => assistant?.model ?? firstUsable(context.models));
  const [temperature, setTemperature] = useState(assistant?.temperature?.toString() ?? '');
  const [maxTokens, setMaxTokens] = useState(assistant?.maxOutputTokens?.toString() ?? '');
  const [maxSteps, setMaxSteps] = useState(String(assistant?.maxSteps ?? 4));
  const [maxCost, setMaxCost] = useState(assistant?.maxCostPerRun?.replace(/\.?0+$/, '') ?? '');
  const [tools, setTools] = useState<AssistantTool[]>(assistant?.tools ?? []);
  const [documentIds, setDocumentIds] = useState<string[]>(assistant?.documents.map((d) => d.id) ?? []);
  const [shared, setShared] = useState(assistant?.visibility === 'WORKSPACE');
  const hasKnowledge = context.tools.includes('knowledge');
  const documents = useQuery({
    queryKey: ['ws', workspaceId, 'studio', 'documents'],
    queryFn: studioApi.documents,
    enabled: hasKnowledge,
  });
  const canUseTools = context.models.find((m) => m.id === model)?.capabilities.tools ?? false;

  const parsed = assistantInputSchema.safeParse({
    name,
    description,
    instructions,
    model,
    temperature: numberOrNull(temperature),
    maxOutputTokens: numberOrNull(maxTokens),
    maxSteps: numberOrNull(maxSteps) ?? 4,
    // Persian digits are accepted; the schema turns a typed amount into the wire form.
    maxCostPerRun: maxCost.trim() ? normalizeDigits(maxCost) : null,
    tools: canUseTools ? tools : [],
    documentIds: canUseTools && tools.includes('knowledge_search') ? documentIds : [],
    visibility: shared ? 'WORKSPACE' : 'PRIVATE',
  });
  const save = useMutation({
    mutationFn: (input: AssistantInput) => studioApi.saveAssistant(assistant?.id ?? null, input),
    onSuccess: onSaved,
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (parsed.success) save.mutate(parsed.data);
  };
  const toggle = <T,>(list: T[], value: T, on: boolean): T[] => (on ? [...list, value] : list.filter((v) => v !== value));

  return (
    <form onSubmit={submit} className="grid max-h-[70dvh] gap-3 overflow-y-auto p-1">
      <Field id="as-name" label={t('name')}>
        <Input id="as-name" dir="auto" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field id="as-about" label={t('about')}>
        <Input id="as-about" dir="auto" maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <Field id="as-instructions" label={t('instructions')}>
        <Textarea id="as-instructions" dir="auto" className="min-h-24" value={instructions} onChange={(e) => setInstructions(e.target.value)} />
      </Field>
      <Field id="as-model" label={t('model')}>
        <ModelSelect id="as-model" models={context.models} value={model} onChange={(e) => setModel(e.target.value)} />
      </Field>
      <ModelUnavailable model={context.models.find((m) => m.id === model)} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field id="as-temperature" label={t('temperature')} hint={t('temperatureHint')}>
          <Input id="as-temperature" dir="ltr" inputMode="decimal" value={temperature} onChange={(e) => setTemperature(e.target.value)} />
        </Field>
        <Field id="as-tokens" label={t('maxTokens')}>
          <Input id="as-tokens" dir="ltr" inputMode="numeric" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
        </Field>
        <Field id="as-steps" label={t('maxSteps')} hint={t('maxStepsHint')}>
          <Input id="as-steps" dir="ltr" inputMode="numeric" value={maxSteps} onChange={(e) => setMaxSteps(e.target.value)} />
        </Field>
      </div>
      <Field id="as-cost" label={t('costLimit')} hint={t('costLimitHint')}>
        <Input id="as-cost" dir="ltr" inputMode="decimal" value={maxCost} onChange={(e) => setMaxCost(e.target.value)} />
      </Field>
      <fieldset className="grid gap-1">
        <legend className="text-sm font-medium">{t('tools')}</legend>
        {canUseTools ? (
          (['knowledge_search', 'calculator'] as const)
            .filter((tool) => tool !== 'knowledge_search' || hasKnowledge)
            .map((tool) => (
            <label key={tool} className="flex items-center gap-2 text-sm">
              <Checkbox checked={tools.includes(tool)} onChange={(e) => setTools(toggle(tools, tool, e.target.checked))} />
              {t(tool)}
            </label>
          ))
        ) : (
          <p className="text-xs text-fg-muted">{t('noTools')}</p>
        )}
      </fieldset>
      {canUseTools && tools.includes('knowledge_search') && (
        <fieldset className="grid gap-1">
          <legend className="text-sm font-medium">{t('documents')}</legend>
          <p className="text-xs text-fg-muted">{t('allDocuments')}</p>
          {documents.data?.map((d) => (
            <label key={d.id} className="flex min-w-0 items-center gap-2 text-sm">
              <Checkbox
                checked={documentIds.includes(d.id)}
                onChange={(e) => setDocumentIds(toggle(documentIds, d.id, e.target.checked))}
              />
              <bdi className="truncate">{d.name}</bdi>
            </label>
          ))}
        </fieldset>
      )}
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={shared} onChange={(e) => setShared(e.target.checked)} />
        {t('shared')}
      </label>
      <p className="text-xs text-fg-muted">{t('sharedHint')}</p>
      {save.isError && (
        <p role="alert" className="text-sm text-danger">
          {describe(toFailure(save.error))}
        </p>
      )}
      {!parsed.success && name && <p className="text-sm text-danger">{t('invalid')}</p>}
      <div className="flex justify-end">
        <Button type="submit" loading={save.isPending} disabled={!parsed.success}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}
