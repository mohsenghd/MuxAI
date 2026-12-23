'use client';

import type { AttachmentDto, ChatMessageDto, StudioUsageDto } from '@muxai/contracts';
import { Badge, Button, cn, Ltr } from '@muxai/ui';
import { FileText, ImageIcon, RotateCcw, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useStudioError, type Failure } from './errors.ts';
import { CopyButton, Markdown } from './markdown.tsx';
import { DemoLabel, UsageLine } from './meta.tsx';

export function AttachmentChip({ file, onRemove }: { file: AttachmentDto; onRemove?: () => void }) {
  const t = useTranslations('studio.attachments');
  const unusable = file.status === 'NEEDS_OCR' || file.status === 'FAILED';
  const Icon = file.status === 'IMAGE' ? ImageIcon : FileText;
  return (
    <span
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1 text-xs',
        unusable && 'border-danger bg-danger-soft',
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <bdi className="truncate">{file.name}</bdi>
      {unusable && <span className="text-danger">{t(file.status)}</span>}
      {onRemove && (
        <button type="button" aria-label={t('remove', { name: file.name })} onClick={onRemove} className="rounded-sm p-0.5">
          <X className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </span>
  );
}

export interface ShownMessage {
  role: 'user' | 'assistant';
  text: string;
  reasoning?: string | null;
  status?: ChatMessageDto['status'];
  model?: string | null;
  demo?: boolean;
  usage?: StudioUsageDto | null;
  charged?: string | null;
  failure?: Failure | null;
  attachments?: AttachmentDto[];
}

export function Message({ message, onRegenerate }: { message: ShownMessage; onRegenerate?: (() => void) | undefined }) {
  const t = useTranslations('studio');
  const describe = useStudioError();

  if (message.role === 'user') {
    return (
      <li className="ms-auto grid max-w-[85%] justify-items-end gap-1">
        <span className="sr-only">{t('you')}</span>
        {message.attachments?.map((file) => <AttachmentChip key={file.id} file={file} />)}
        {message.text && (
          <p dir="auto" className="rounded-lg bg-accent-soft px-3 py-2 break-words whitespace-pre-wrap">
            {message.text}
          </p>
        )}
      </li>
    );
  }

  const streaming = message.status === 'STREAMING';
  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
        <span className="sr-only">{t('assistant')}</span>
        {message.model && <Ltr>{message.model}</Ltr>}
        {message.demo && <DemoLabel />}
        {message.status === 'PARTIAL' && <Badge tone="warning">{t('partial')}</Badge>}
      </div>
      {message.reasoning && (
        <details className="text-xs text-fg-muted">
          <summary>{t('reasoning')}</summary>
          <p dir="auto" className="whitespace-pre-wrap">{message.reasoning}</p>
        </details>
      )}
      {message.text ? (
        <Markdown text={message.text} />
      ) : (
        <p className="text-fg-muted">{streaming ? t('thinking') : t('noOutput')}</p>
      )}
      {message.failure && (
        <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
          {describe(message.failure)}
        </p>
      )}
      {!streaming && (
        <>
          <UsageLine
            usage={message.usage ?? null}
            charged={message.charged ?? null}
            always={message.status === 'PARTIAL'}
          />
          <div className="flex flex-wrap gap-1">
            {message.text && <CopyButton text={() => message.text} label={t('copyMessage')} />}
            {onRegenerate && (
              <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-fg-muted" onClick={onRegenerate}>
                <RotateCcw aria-hidden="true" />
                {t('regenerate')}
              </Button>
            )}
          </div>
        </>
      )}
    </li>
  );
}
