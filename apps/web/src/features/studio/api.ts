// Studio requests. The shared client covers GET/POST JSON only; Studio also needs PATCH, DELETE,
// file upload and a streamed response, so it has its own thin fetch with the same conventions.
import {
  apiErrorSchema,
  CSRF_HEADER,
  type AttachmentDto,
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
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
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
