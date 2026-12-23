'use client';

import type { ConversationDto } from '@muxai/contracts';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  Button,
  cn,
  Dialog,
  DialogContent,
  Input,
  LoadMore,
  SkeletonRows,
  toast,
} from '@muxai/ui';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { studioApi } from './api.ts';
import { toFailure, useStudioError } from './errors.ts';

export function ConversationList({
  workspaceId,
  selected,
  disabled,
  onSelect,
}: {
  workspaceId: string;
  selected: string | null;
  disabled: boolean;
  onSelect: (id: string | null) => void;
}) {
  const t = useTranslations('studio');
  const common = useTranslations('common');
  const client = useQueryClient();
  const message = useStudioError();
  const key = ['ws', workspaceId, 'studio', 'conversations'];
  const list = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam }) => studioApi.conversations(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = list.data?.pages.flatMap((p) => p.data);
  const [renaming, setRenaming] = useState<ConversationDto | null>(null);
  const [deleting, setDeleting] = useState<ConversationDto | null>(null);
  const [title, setTitle] = useState('');
  const onError = (error: unknown) => void toast.error(message(toFailure(error)));

  const rename = useMutation({
    mutationFn: () => studioApi.update(renaming!.id, { title: title.trim() }),
    onSuccess: async () => {
      setRenaming(null);
      await client.invalidateQueries({ queryKey: key });
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: () => studioApi.remove(deleting!.id),
    onSuccess: async () => {
      if (deleting!.id === selected) onSelect(null);
      setDeleting(null);
      await client.invalidateQueries({ queryKey: key });
    },
    onError,
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (title.trim()) rename.mutate();
  };

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-2">
      <Button variant="secondary" disabled={disabled} onClick={() => onSelect(null)}>
        <Plus aria-hidden="true" />
        {t('newChat')}
      </Button>
      {list.isLoading && <SkeletonRows rows={4} label={common('loading')} />}
      {list.isError && (
        <Button variant="ghost" size="sm" onClick={() => void list.refetch()}>
          {common('retry')}
        </Button>
      )}
      {rows?.length === 0 && <p className="px-2 py-3 text-sm text-fg-muted">{t('noConversations')}</p>}
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-0.5" aria-label={t('conversations')}>
        {rows?.map((c) => {
          const name = c.title || t('untitled');
          return (
            <li
              key={c.id}
              className={cn('flex items-center rounded-md hover:bg-surface-muted', c.id === selected && 'bg-accent-soft')}
            >
              <button
                type="button"
                disabled={disabled}
                aria-current={c.id === selected ? 'true' : undefined}
                className="min-w-0 flex-1 px-2 py-1.5 text-start text-sm disabled:opacity-55"
                onClick={() => onSelect(c.id)}
              >
                <span dir="auto" className="block truncate">
                  {name}
                </span>
              </button>
              <Button
                variant="ghost"
                size="icon"
                className="size-7 text-fg-muted"
                aria-label={t('rename', { title: name })}
                disabled={disabled}
                onClick={() => {
                  setTitle(c.title);
                  setRenaming(c);
                }}
              >
                <Pencil aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="size-7 text-fg-muted"
                aria-label={t('delete', { title: name })}
                disabled={disabled}
                onClick={() => setDeleting(c)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </li>
          );
        })}
      </ul>
      <LoadMore
        hasMore={list.hasNextPage}
        loading={list.isFetchingNextPage}
        onClick={() => void list.fetchNextPage()}
        label={common('loadMore')}
      />

      <Dialog open={renaming !== null} onOpenChange={(open) => !open && setRenaming(null)}>
        <DialogContent title={t('renameTitle')} closeLabel={common('close')}>
          <form onSubmit={submit} className="grid gap-3">
            <Input dir="auto" aria-label={t('renameTitle')} maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />
            <div className="flex justify-end">
              <Button type="submit" loading={rename.isPending} disabled={!title.trim()}>
                {t('save')}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent title={t('deleteTitle')} description={t('deleteBody', { title: deleting?.title || t('untitled') })}>
          <AlertDialogCancel asChild>
            <Button variant="secondary">{common('cancel')}</Button>
          </AlertDialogCancel>
          <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>
            {t('confirmDelete')}
          </Button>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
