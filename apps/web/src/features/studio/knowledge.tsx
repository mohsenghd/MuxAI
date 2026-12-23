'use client';

// Documents assistants can search. Status comes from the server; a document that could not be
// indexed says why.
import { MAX_DOCUMENT_BYTES, type DocumentDto } from '@muxai/contracts';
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
  toast,
} from '@muxai/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Trash2, Upload } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useRef, useState } from 'react';
import { QueryState } from '@/components/page';
import { studioApi } from './api.ts';
import { toFailure, useStudioError } from './errors.ts';

const TONE = { PENDING: 'neutral', PROCESSING: 'neutral', READY: 'success', NEEDS_OCR: 'warning', FAILED: 'danger' } as const;

export function Knowledge({ workspaceId, locked = false }: { workspaceId: string; locked?: boolean }) {
  const t = useTranslations('studio.knowledge');
  const errors = useTranslations('studio.errors');
  const common = useTranslations('common');
  const describe = useStudioError();
  const client = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [shared, setShared] = useState(false);
  const [deleting, setDeleting] = useState<DocumentDto | null>(null);

  const key = ['ws', workspaceId, 'studio', 'documents'];
  const documents = useQuery({
    queryKey: key,
    queryFn: studioApi.documents,
    refetchInterval: (query) =>
      query.state.data?.some((d) => d.status === 'PENDING' || d.status === 'PROCESSING') ? 1_500 : false,
  });

  const act = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onError: (error) => toast.error(describe(toFailure(error))),
    onSettled: () => {
      setDeleting(null);
      void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({ queryKey: ['ws', workspaceId, 'studio', 'context'] });
    },
  });

  const upload = (files: FileList | null) => {
    const list = [...(files ?? [])];
    if (input.current) input.current.value = '';
    if (!list.length) return;
    act.mutate(async () => {
      for (const file of list) {
        if (file.size > MAX_DOCUMENT_BYTES) toast.error(errors('FILE_TOO_LARGE'));
        else await studioApi.uploadDocument(file, shared ? 'WORKSPACE' : 'PRIVATE');
      }
    });
  };

  const download = (document: DocumentDto) =>
    act.mutate(async () => {
      const link = await studioApi.documentLink(document.id);
      window.location.assign(link.url);
    });

  const reason = (code: string) =>
    t.has(`reason.${code}`) ? t(`reason.${code}`) : errors.has(code) ? errors(code) : t('reason.INDEXING_FAILED');

  return (
    <Card>
      <CardHeader title={t('title')} description={t('description')} />
      <CardBody className="grid min-w-0 gap-3">
        {!locked && (
          <div className="flex flex-wrap items-center gap-3">
            <input ref={input} type="file" multiple hidden accept=".pdf,.txt,.md" onChange={(e) => upload(e.target.files)} />
            <Button loading={act.isPending} onClick={() => input.current?.click()}>
              <Upload aria-hidden="true" />
              {t('upload')}
            </Button>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={shared} onChange={(e) => setShared(e.target.checked)} />
              {t('shareOnUpload')}
            </label>
          </div>
        )}
        <QueryState query={documents}>
          {(rows) =>
            rows.length === 0 ? (
              <p className="text-fg-muted">{t('empty')}</p>
            ) : (
              <ul className="grid grid-cols-[minmax(0,1fr)] divide-y divide-border">
                {rows.map((d) => (
                  <li key={d.id} className="grid min-w-0 gap-1 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <bdi className="min-w-0 flex-1 truncate font-medium">{d.name}</bdi>
                      <Badge tone={TONE[d.status]}>{t(`status.${d.status}`)}</Badge>
                      {d.demo && <Badge tone="warning">{t('demo')}</Badge>}
                      <Button variant="ghost" size="icon" className="size-8" aria-label={t('download', { name: d.name })} onClick={() => download(d)}>
                        <Download aria-hidden="true" />
                      </Button>
                      {d.canManage && (
                        <Button variant="ghost" size="icon" className="size-8" aria-label={t('delete', { name: d.name })} onClick={() => setDeleting(d)}>
                          <Trash2 aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-fg-muted">
                      {d.status === 'READY' && <span>{t('chunks', { count: d.chunkCount })}</span>}
                      {d.canManage ? (
                        <label className="flex items-center gap-1.5">
                          <Checkbox
                            checked={d.visibility === 'WORKSPACE'}
                            onChange={(e) => {
                              const visibility = e.target.checked ? 'WORKSPACE' : 'PRIVATE';
                              act.mutate(() => studioApi.shareDocument(d.id, visibility));
                            }}
                          />
                          {t('share')}
                        </label>
                      ) : (
                        <span>{t('share')}</span>
                      )}
                    </div>
                    {d.errorCode && (
                      <p className="flex flex-wrap items-center gap-2 text-sm text-danger">
                        {reason(d.errorCode)}
                        {d.status === 'FAILED' && d.canManage && !locked && (
                          <Button variant="secondary" size="sm" onClick={() => act.mutate(() => studioApi.retryDocument(d.id))}>
                            {t('retry')}
                          </Button>
                        )}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )
          }
        </QueryState>
      </CardBody>
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent title={t('deleteTitle')} description={t('deleteBody', { name: deleting?.name ?? '' })}>
          <AlertDialogCancel asChild>
            <Button variant="secondary">{common('cancel')}</Button>
          </AlertDialogCancel>
          <Button
            variant="danger"
            loading={act.isPending}
            onClick={() => {
              const id = deleting!.id;
              act.mutate(() => studioApi.removeDocument(id));
            }}
          >
            {t('confirmDelete')}
          </Button>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
