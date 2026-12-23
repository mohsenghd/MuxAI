// Studio requests. The shared client covers GET/POST JSON only; Studio also needs PATCH, DELETE,
// file upload and a streamed response, so it has its own thin fetch with the same conventions.
import {
  apiErrorSchema,
  CSRF_HEADER,
  type AssistantDto,
  type AssistantInput,
  type AttachmentDto,
  type DocumentDto,
  type DownloadLinkDto,
  type MediaJobDto,
  type MediaModelDto,
  type MediaOperationName,
  type MediaRequestInput,
  type Visibility,
  type CompareEstimate,
  type CompareEstimateDto,
  type ConversationDetailDto,
  type ConversationDto,
  type CreateConversation,
  type PlaygroundRequest,
  type StudioContextDto,
  type StudioStreamEvent,
  type UpdateConversation,
} from '@muxai/contracts';
import { API_URL, ApiError } from '@/lib/api/client';
import { api } from '@/lib/api/endpoints';
import { createSseParser } from './sse.ts';

/** Held in memory only. */
let csrf: string | null = null;

async function request(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  { body, signal }: { body?: unknown; signal?: AbortSignal } = {},
  retried = false,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') {
    csrf ??= (await api.me()).csrfToken;
    headers[CSRF_HEADER] = csrf;
  }
  const isForm = body instanceof FormData;
  if (body !== undefined && !isForm) headers['content-type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(`${API_URL}/api/studio${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
      credentials: 'include',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, 'NETWORK_ERROR', 'The API could not be reached');
  }
  if (response.ok) return response;
  const parsed = apiErrorSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new ApiError(response.status, `HTTP_${response.status}`, response.statusText);
  const { code, message, details } = parsed.data.error;
  if (code === 'CSRF_INVALID' && !retried) {
    csrf = null;
    return request(method, path, { body, signal }, true);
  }
  throw new ApiError(response.status, code, message, details);
}

async function data<T>(response: Response): Promise<T> {
  return ((await response.json()) as { data: T }).data;
}

const id = encodeURIComponent;

export const studioApi = {
  context: async () => data<StudioContextDto>(await request('GET', '/context')),
  conversations: async (cursor?: string) =>
    (await (await request('GET', `/conversations${cursor ? `?cursor=${id(cursor)}` : ''}`)).json()) as {
      data: ConversationDto[];
      nextCursor: string | null;
    },
  conversation: async (conversationId: string) =>
    data<ConversationDetailDto>(await request('GET', `/conversations/${id(conversationId)}`)),
  create: async (body: CreateConversation) => data<ConversationDto>(await request('POST', '/conversations', { body })),
  update: async (conversationId: string, body: UpdateConversation) =>
    data<ConversationDto>(await request('PATCH', `/conversations/${id(conversationId)}`, { body })),
  remove: async (conversationId: string) => {
    await request('DELETE', `/conversations/${id(conversationId)}`);
  },
  upload: async (conversationId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return data<AttachmentDto>(await request('POST', `/conversations/${id(conversationId)}/attachments`, { body: form }));
  },
  removeAttachment: async (attachmentId: string) => {
    await request('DELETE', `/attachments/${id(attachmentId)}`);
  },
  estimate: async (body: PlaygroundRequest, signal?: AbortSignal) =>
    data<{ maxCost: string }>(await request('POST', '/playground/estimate', { body, signal })),

  compareEstimate: async (body: CompareEstimate, signal?: AbortSignal) =>
    data<CompareEstimateDto>(await request('POST', '/compare/estimate', { body, signal })),

  assistants: async () => data<AssistantDto[]>(await request('GET', '/assistants')),
  saveAssistant: async (assistantId: string | null, body: AssistantInput) =>
    data<AssistantDto>(
      await request(assistantId ? 'PUT' : 'POST', assistantId ? `/assistants/${id(assistantId)}` : '/assistants', { body }),
    ),
  removeAssistant: async (assistantId: string) => {
    await request('DELETE', `/assistants/${id(assistantId)}`);
  },
  documents: async () => data<DocumentDto[]>(await request('GET', '/documents')),
  uploadDocument: async (file: File, visibility: Visibility) => {
    const form = new FormData();
    form.append('file', file);
    return data<DocumentDto>(await request('POST', `/documents?visibility=${visibility}`, { body: form }));
  },
  shareDocument: async (documentId: string, visibility: Visibility) =>
    data<DocumentDto>(await request('PATCH', `/documents/${id(documentId)}`, { body: { visibility } })),
  retryDocument: async (documentId: string) =>
    data<DocumentDto>(await request('POST', `/documents/${id(documentId)}/retry`)),
  documentLink: async (documentId: string) =>
    data<DownloadLinkDto>(await request('GET', `/documents/${id(documentId)}/download`)),
  removeDocument: async (documentId: string) => {
    await request('DELETE', `/documents/${id(documentId)}`);
  },

  mediaModels: async () => data<MediaModelDto[]>(await request('GET', '/media/models')),
  mediaEstimate: async (body: MediaRequestInput, signal?: AbortSignal) =>
    data<{ maxCost: string }>(await request('POST', '/media/estimate', { body, signal })),
  mediaJobs: async (operation: MediaOperationName) =>
    data<MediaJobDto[]>(await request('GET', `/media/jobs?operation=${operation}`)),
  createMediaJob: async (body: MediaRequestInput) =>
    data<MediaJobDto>(await request('POST', '/media/jobs', { body })),
  /** Text fields go before the file, so the server has them when the file arrives. */
  editImage: async (file: File, input: Extract<MediaRequestInput, { type: 'image' }>) => {
    const form = new FormData();
    form.append('model', input.model);
    form.append('prompt', input.prompt);
    form.append('count', String(input.count ?? 1));
    if (input.size) form.append('size', input.size);
    form.append('file', file);
    return data<MediaJobDto>(await request('POST', '/media/image-edits', { body: form }));
  },
  transcribe: async (file: File, model: string, language: '' | 'fa' | 'en') => {
    const form = new FormData();
    form.append('file', file);
    const query = new URLSearchParams({ model, ...(language ? { language } : {}) });
    return data<MediaJobDto>(await request('POST', `/media/transcriptions?${query}`, { body: form }));
  },
  cancelMediaJob: async (jobId: string) => {
    await request('POST', `/media/jobs/${id(jobId)}/cancel`);
  },
  removeMediaJob: async (jobId: string) => {
    await request('DELETE', `/media/jobs/${id(jobId)}`);
  },
  mediaLink: async (jobId: string, index: number, inline: boolean) =>
    data<DownloadLinkDto>(
      await request('GET', `/media/jobs/${id(jobId)}/files/${index}${inline ? '?inline=1' : ''}`),
    ),

  /** Resolves when the stream ends. A refusal before any output throws `ApiError`. */
  stream: async (
    path: string,
    body: unknown,
    signal: AbortSignal,
    onEvent: (event: StudioStreamEvent) => void,
  ): Promise<void> => {
    const response = await request('POST', path, { body, signal });
    if (!response.body) return;
    const feed = createSseParser(onEvent);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      feed(decoder.decode(value, { stream: true }));
    }
  },
};
