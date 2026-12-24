'use client';

import {
  ATTACHMENT_EXTENSIONS,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type AttachmentDto,
  type StudioContextDto,
  type StudioStreamEvent,
} from '@muxai/contracts';
import { Button, Checkbox, Dialog, DialogContent, EmptyState, ErrorState, Select, SkeletonRows, Textarea, toast } from '@muxai/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { History, MessageSquare, Paperclip, SendHorizontal, Square, VenetianMask } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { studioApi } from './api.ts';
import { toFailure, useStudioError, type Failure } from './errors.ts';
import { AttachmentChip, Message, type ShownMessage } from './message.tsx';
import { firstUsable, ModelSelect, ModelUnavailable } from './model-select.tsx';
import { ConversationList } from './sidebar.tsx';

/** The turn being generated (or just stopped/failed), shown on top of the stored history. */
interface Live {
  /** The history as it was when the turn started, so refetches cannot duplicate rows. */
  base: ShownMessage[];
  /** Null when the last answer is being regenerated. */
  user: ShownMessage | null;
  answer: ShownMessage;
}

const IMAGE_NAME = /\.(png|jpe?g|webp)$/i;

function apply(live: Live, event: StudioStreamEvent): Live {
  const answer = { ...live.answer };
  if (event.type === 'started') Object.assign(answer, { model: event.model, demo: event.demo, omittedMessages: event.omittedMessages });
  if (event.type === 'delta') answer.text += event.text;
  if (event.type === 'reasoning') answer.reasoning = (answer.reasoning ?? '') + event.text;
  if (event.type === 'step') answer.steps = [...(answer.steps ?? []), event.step];
  if (event.type === 'citations') answer.citations = event.citations;
  if (event.type === 'usage') Object.assign(answer, { usage: event.usage, charged: event.charged });
  if (event.type === 'finish') answer.status = event.status;
  if (event.type === 'error') Object.assign(answer, { status: 'ERROR', failure: event });
  return { ...live, answer };
}

const emptyAnswer: ShownMessage = { role: 'assistant', text: '', status: 'STREAMING' };

export function Chat({
  workspaceId,
  context,
  start,
}: {
  workspaceId: string;
  context: StudioContextDto;
  /** A request from the assistants tab to begin a chat; `at` tells two requests apart. */
  start: { assistantId: string; at: number } | null;
}) {
  const t = useTranslations('studio');
  const common = useTranslations('common');
  const describe = useStudioError();
  const client = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [temporary, setTemporary] = useState(false);
  const [chosenAssistant, setChosenAssistant] = useState<string | null>(null);
  const [history, setHistory] = useState<ShownMessage[]>([]);
  const [live, setLive] = useState<Live | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<Failure | null>(null);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<AttachmentDto[]>([]);
  const [uploading, setUploading] = useState(false);
  const [chosenModel, setChosenModel] = useState<string | null>(null);
  const [instructions, setInstructions] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const stopper = useRef<AbortController | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const detailKey = (id: string) => ['ws', workspaceId, 'studio', 'conversation', id];
  const listKey = ['ws', workspaceId, 'studio', 'conversations'];
  const detail = useQuery({
    queryKey: detailKey(selected ?? ''),
    queryFn: () => studioApi.conversation(selected!),
    enabled: selected !== null && !temporary,
    // An answer still being written (another tab, or just stopped) is polled until it is final.
    refetchInterval: (query) => (query.state.data?.messages.some((m) => m.status === 'STREAMING') ? 1_000 : false),
  });
  const assistants = useQuery({
    queryKey: ['ws', workspaceId, 'studio', 'assistants'],
    queryFn: studioApi.assistants,
    enabled: context.tools.includes('assistants'),
  });
  const conversation = temporary ? undefined : detail.data;
  const assistantId = temporary ? null : selected ? (conversation?.assistantId ?? null) : chosenAssistant;
  const assistant = assistants.data?.find((a) => a.id === assistantId);
  const fallback = firstUsable(context.models);
  const model = assistant?.model ?? chosenModel ?? conversation?.model ?? fallback;
  const system = instructions ?? conversation?.systemInstructions ?? '';
  const chosen = context.models.find((m) => m.id === model);
  const vision = chosen?.capabilities.vision ?? false;
  const unavailable = !!chosen?.unavailable;
  // A conversation that began with an assistant cannot continue once the plan lacks assistants;
  // the composer says so before anything is typed.
  const locked =
    !!assistantId &&
    (!context.tools.includes('assistants') ||
      (!!assistant?.tools.includes('knowledge_search') && !context.tools.includes('knowledge')));

  useEffect(() => () => stopper.current?.abort(), []);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'nearest' });
  }, [live?.answer.text, conversation?.messages.length, history.length]);

  const reset = (next: { selected?: string | null; temporary?: boolean; assistant?: string | null }) => {
    setChosenAssistant(next.assistant ?? null);
    setSelected(next.selected ?? null);
    setTemporary(next.temporary ?? false);
    setHistory([]);
    setLive(null);
    setRefusal(null);
    setFiles([]);
    setChosenModel(null);
    setInstructions(null);
    setListOpen(false);
  };

  useEffect(() => {
    if (start) reset({ assistant: start.assistantId });
    // Only a new request resets the chat.
  }, [start?.at]);

  const ensureConversation = async (): Promise<string> => {
    if (selected) return selected;
    const created = await studioApi.create({
      model,
      systemInstructions: system,
      ...(chosenAssistant ? { assistantId: chosenAssistant } : {}),
    });
    setSelected(created.id);
    void client.invalidateQueries({ queryKey: listKey });
    return created.id;
  };

  const attach = async (list: FileList | null) => {
    if (!list?.length) return;
    setUploading(true);
    setRefusal(null);
    try {
      const usable = [...list].filter((file) => vision || !IMAGE_NAME.test(file.name));
      // Said before anything is uploaded: this model would refuse the picture when sending.
      if (usable.length < list.length) setRefusal({ code: 'MODEL_LACKS_VISION' });
      if (!usable.length) return;
      const id = await ensureConversation();
      for (const file of usable) {
        const stored = await studioApi.upload(id, file);
        setFiles((current) => [...current, stored]);
      }
    } catch (error) {
      setRefusal(toFailure(error));
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  // Files uploaded earlier and never sent come back with the conversation.
  const pending = files.length > 0 ? files : (conversation?.pendingAttachments ?? []);

  // The model can be changed after a picture was attached.
  const unreadable = !vision && pending.some((file) => file.status === 'IMAGE');

  const detach = async (file: AttachmentDto) => {
    try {
      await studioApi.removeAttachment(file.id);
      setFiles((current) => current.filter((f) => f.id !== file.id));
      if (selected) await client.invalidateQueries({ queryKey: detailKey(selected) });
    } catch (error) {
      toast.error(describe(toFailure(error)));
    }
  };

  /** Runs one turn and reconciles with what the server stored. */
  const run = async (path: (id: string) => Promise<[string, unknown]>, user: ShownMessage | null) => {
    setRefusal(null);
    setBusy(true);
    const stop = new AbortController();
    stopper.current = stop;
    let current: Live = { base: user ? stored : stored.slice(0, -1), user, answer: { ...emptyAnswer, model } };
    setLive(current);
    let conversationId: string | null = null;
    let started = false;
    try {
      conversationId = temporary ? null : await ensureConversation();
      const [url, body] = await path(conversationId ?? '');
      await studioApi.stream(url, body, stop.signal, (event) => {
        started = true;
        current = apply(current, event);
        setLive(current);
      });
    } catch (error) {
      if (!stop.signal.aborted) {
        if (started) current = apply(current, { type: 'error', ...toFailure(error), message: '', details: toFailure(error).details ?? {} });
        else {
          // Refused before any output: nothing was stored, so give the text back.
          setRefusal(toFailure(error));
          if (user) setText(user.text);
          setLive(null);
          setBusy(false);
          return;
        }
      }
    }
    if (stop.signal.aborted) current = { ...current, answer: { ...current.answer, status: 'PARTIAL' } };

    if (temporary) {
      setHistory((h) => [...(user ? [...h, user] : h.slice(0, -1)), current.answer]);
    } else if (conversationId) {
      setFiles([]);
      // After a stop the server records the partial answer a moment later.
      for (let i = 0; i < 5; i += 1) {
        const fresh = await client.fetchQuery({
          queryKey: detailKey(conversationId),
          queryFn: () => studioApi.conversation(conversationId!),
          staleTime: 0,
        });
        if (!fresh.messages.some((m) => m.status === 'STREAMING')) break;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      void client.invalidateQueries({ queryKey: listKey });
    }
    void client.invalidateQueries({ queryKey: ['ws', workspaceId, 'studio', 'context'] });
    // A failure that produced nothing is not part of the history; keep it visible.
    if (current.answer.failure && !current.answer.text) setRefusal(current.answer.failure);
    setLive(null);
    setBusy(false);
  };

  const send = () => {
    const value = text.trim();
    if (busy || uploading || locked || unreadable || unavailable || !model || (!value && pending.length === 0)) return;
    const user: ShownMessage = { role: 'user', text: value, attachments: pending };
    setText('');
    void run(async (id) => {
      if (temporary) {
        const messages = [...history, user]
          .filter((m) => m.text)
          // The server trims to the model's window; this only keeps the request bounded.
          .slice(-399)
          .map((m) => ({ role: m.role, text: m.text }));
        return ['/temporary/messages', { model, systemInstructions: system, messages }];
      }
      if (instructions !== null) await studioApi.update(id, { systemInstructions: system || null });
      return [`/conversations/${id}/messages`, { text: value, model, attachmentIds: pending.map((f) => f.id) }];
    }, user);
  };

  const regenerate = () => {
    if (temporary) {
      const answer = history.at(-1);
      const before = history.slice(0, -1);
      if (answer?.role !== 'assistant') return;
      void run(
        async () => [
          '/temporary/messages',
          { model, systemInstructions: system, messages: before.filter((m) => m.text).map((m) => ({ role: m.role, text: m.text })) },
        ],
        null,
      );
    } else {
      void run(async (id) => [`/conversations/${id}/regenerate`, { model }], null);
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };

  const stored: ShownMessage[] = temporary
    ? history
    : (conversation?.messages ?? []).map((m) => ({
        ...m,
        failure: m.errorCode ? { code: m.errorCode } : null,
      }));
  const shown = live ? [...live.base, ...(live.user ? [live.user] : []), live.answer] : stored;
  const lastIndex = shown.length - 1;

  const list = (
    <ConversationList
      workspaceId={workspaceId}
      selected={temporary ? null : selected}
      disabled={busy}
      onSelect={(id) => reset({ selected: id })}
    />
  );

  if (context.models.length === 0) return <EmptyState icon={MessageSquare} title={t('noModels')} description={t('noModelsBody')} />;

  return (
    <div className="grid min-w-0 gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
      <aside className="hidden md:block">{list}</aside>
      <Dialog open={listOpen} onOpenChange={setListOpen}>
        <DialogContent title={t('conversations')} closeLabel={common('close')}>
          {list}
        </DialogContent>
      </Dialog>

      <section className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-surface p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" className="md:hidden" onClick={() => setListOpen(true)}>
            <History aria-hidden="true" />
            {t('history')}
          </Button>
          <ModelSelect
            className="h-8 w-full sm:w-auto"
            aria-label={t('model')}
            models={context.models}
            value={model}
            disabled={busy || !!assistant}
            onChange={(e) => setChosenModel(e.target.value)}
          />
          {!temporary && !!assistants.data?.length && (
            <Select
              className="h-8 w-full sm:w-auto"
              aria-label={t('assistantSelect')}
              value={assistantId ?? ''}
              disabled={busy}
              // An assistant applies to a conversation from its start.
              onChange={(e) => reset({ assistant: e.target.value || null })}
            >
              <option value="">{t('noAssistant')}</option>
              {assistants.data.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          )}
          <label className="ms-auto flex items-center gap-2 text-sm">
            <Checkbox checked={temporary} disabled={busy} onChange={(e) => reset({ temporary: e.target.checked })} />
            <VenetianMask className="size-4" aria-hidden="true" />
            {t('temporary')}
          </label>
        </div>
        {temporary && (
          <p role="status" className="rounded-md border border-dashed border-border-strong px-3 py-2 text-xs text-fg-muted">
            {t('temporaryBody')}
          </p>
        )}
        <details className="rounded-md border border-border px-3 py-2">
          <summary className="text-sm font-medium">
            {t('instructions')}
            {system.trim() && <span className="ms-2 text-xs text-accent">{t('instructionsSet')}</span>}
          </summary>
          <Textarea
            dir="auto"
            className="mt-2"
            aria-label={t('instructions')}
            placeholder={t('instructionsHint')}
            value={system}
            disabled={busy}
            onChange={(e) => setInstructions(e.target.value)}
            onBlur={() => {
              if (selected && !temporary && instructions !== null) {
                void studioApi
                  .update(selected, { systemInstructions: instructions.trim() || null })
                  .catch((error: unknown) => toast.error(describe(toFailure(error))));
              }
            }}
          />
        </details>

        <div className="min-h-64 flex-1 overflow-y-auto md:max-h-[55dvh]" aria-busy={busy}>
          {selected && !temporary && detail.isLoading && !live ? (
            <SkeletonRows rows={5} label={common('loading')} />
          ) : detail.isError && !temporary ? (
            <ErrorState
              title={common('loadFailed')}
              description={describe(toFailure(detail.error))}
              retryLabel={common('retry')}
              onRetry={() => void detail.refetch()}
            />
          ) : shown.length === 0 ? (
            <EmptyState icon={MessageSquare} title={t('emptyTitle')} description={t('emptyBody')} />
          ) : (
            <ol className="grid grid-cols-[minmax(0,1fr)] gap-4 py-1" aria-live="polite" aria-relevant="additions">
              {shown.map((message, i) => (
                <Message
                  key={i}
                  message={message}
                  onRegenerate={i === lastIndex && message.role === 'assistant' && !busy && !locked && !unavailable ? regenerate : undefined}
                />
              ))}
            </ol>
          )}
          <div ref={bottom} />
        </div>

        {refusal && (
          <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
            {describe(refusal)}
          </p>
        )}
        {locked && (
          <p id="chat-locked" role="status" className="rounded-md border border-dashed border-border-strong px-3 py-2 text-sm">
            {context.allowance
              ? t(context.tools.includes('assistants') ? 'lockedKnowledge' : 'lockedAssistants')
              : t('lockedNoSeat')}
          </p>
        )}
        <ModelUnavailable model={chosen} id="chat-model-unavailable" />
        {unreadable && (
          <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
            {describe({ code: 'MODEL_LACKS_VISION' })}
          </p>
        )}
        <div className="grid gap-2 border-t border-border pt-3">
          {!busy && pending.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {pending.map((file) => (
                <AttachmentChip key={file.id} file={file} onRemove={() => void detach(file)} />
              ))}
            </div>
          )}
          <Textarea
            dir="auto"
            aria-label={t('composer')}
            placeholder={t('composer')}
            aria-describedby={locked ? 'chat-locked' : unavailable ? 'chat-model-unavailable' : undefined}
            disabled={locked}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              accept={ATTACHMENT_EXTENSIONS.filter((e) => vision || !IMAGE_NAME.test(`.${e}`))
                .map((e) => `.${e}`)
                .join(',')}
              onChange={(e) => void attach(e.target.files)}
            />
            <Button
              variant="secondary"
              size="sm"
              loading={uploading}
              disabled={busy || temporary || locked || pending.length >= MAX_ATTACHMENTS_PER_MESSAGE}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip aria-hidden="true" />
              {t('attach')}
            </Button>
            <span className="text-xs text-fg-muted">{t(temporary ? 'attachTemporary' : vision ? 'attachHint' : 'attachHintNoVision')}</span>
            {busy ? (
              <Button variant="secondary" className="ms-auto" onClick={() => stopper.current?.abort()}>
                <Square aria-hidden="true" />
                {t('stop')}
              </Button>
            ) : (
              <Button className="ms-auto" disabled={uploading || locked || unreadable || unavailable || (!text.trim() && pending.length === 0)} onClick={send}>
                <SendHorizontal aria-hidden="true" className="rtl:-scale-x-100" />
                {t('send')}
              </Button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
