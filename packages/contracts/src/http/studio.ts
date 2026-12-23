// HTTP DTOs of AI Studio (`/api/studio/*`). File owner: SOL.
// Session cookie auth; state-changing requests need the CSRF header. Every resource is scoped to
// the workspace AND the user of the session: anyone else's id answers 404.
// Studio always spends the member's subscription allowance, never the workspace wallet.
//
//   GET    /api/studio/context                              -> { data: StudioContextDto }
//   GET    /api/studio/conversations?cursor&limit           -> ApiPage<ConversationDto>
//   POST   /api/studio/conversations                        CreateConversation -> { data: ConversationDto }
//   GET    /api/studio/conversations/:id                    -> { data: ConversationDetailDto }
//   PATCH  /api/studio/conversations/:id                    UpdateConversation -> { data: ConversationDto }
//   DELETE /api/studio/conversations/:id                    -> { data: { id } }  (hard delete, files too)
//   POST   /api/studio/conversations/:id/messages           SendMessage -> SSE
//   POST   /api/studio/conversations/:id/regenerate         Regenerate -> SSE
//   POST   /api/studio/conversations/:id/attachments        multipart "file" -> { data: AttachmentDto }
//   DELETE /api/studio/attachments/:id                      -> { data: { id } }  (unsent only)
//   POST   /api/studio/temporary/messages                   TemporaryChat -> SSE  (nothing is stored)
//   POST   /api/studio/playground/estimate                  PlaygroundRequest -> { data: { maxCost } }
//   POST   /api/studio/playground/run                       PlaygroundRequest -> SSE  (not stored)
//
// SSE: each frame is `event: <type>\ndata: <StudioStreamEvent as JSON>\n\n`. Order:
//   started, then any of delta | reasoning | tool_call, then usage? and exactly one of
//   finish | error. Failures before the first output are NOT streamed: they are ordinary JSON
//   error responses with their HTTP status (codes are the upper-cased gateway codes, with
//   `details.billingCode`, `details.resetAt`, `details.retryAfterSeconds` where they apply).
//   Stop: the client aborts the request; the server keeps what was generated as PARTIAL.
import { z } from 'zod';
import type { ModelDto } from './gateway.ts';
import type { MuxaiMode } from './common.ts';

export const MAX_PROMPT_CHARS = 100_000;
export const MAX_SYSTEM_CHARS = 20_000;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_EXTRACTED_CHARS = 200_000;
export const ATTACHMENT_EXTENSIONS = ['txt', 'md', 'pdf', 'png', 'jpg', 'jpeg', 'webp'] as const;

const modelId = z.string().min(1).max(200);
const prompt = z.string().max(MAX_PROMPT_CHARS);
const systemText = z.string().max(MAX_SYSTEM_CHARS);

export const createConversationSchema = z.object({
  model: modelId,
  title: z.string().trim().max(120).optional(),
  systemInstructions: systemText.optional(),
});
export type CreateConversation = z.infer<typeof createConversationSchema>;

export const updateConversationSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    model: modelId.optional(),
    systemInstructions: systemText.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'nothing to update');
export type UpdateConversation = z.infer<typeof updateConversationSchema>;

export const sendMessageSchema = z
  .object({
    text: prompt,
    attachmentIds: z.array(z.string().min(1).max(64)).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
    model: modelId.optional(),
  })
  .refine((v) => v.text.trim().length > 0 || (v.attachmentIds?.length ?? 0) > 0, 'empty message');
export type SendMessage = z.infer<typeof sendMessageSchema>;

export const regenerateSchema = z.object({ model: modelId.optional() });
export type Regenerate = z.infer<typeof regenerateSchema>;

export const temporaryChatSchema = z.object({
  model: modelId,
  systemInstructions: systemText.optional(),
  /** The whole history, held by the browser only. The last entry is the new user message. */
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant']), text: prompt.min(1) }))
    .min(1)
    .max(400)
    .refine((m) => m[m.length - 1]?.role === 'user', 'the last message must be from the user'),
});
export type TemporaryChat = z.infer<typeof temporaryChatSchema>;

export const playgroundToolSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  description: z.string().max(1_000).optional(),
  /** JSON Schema of the arguments object. */
  parameters: z.record(z.string(), z.unknown()),
});
export type PlaygroundTool = z.infer<typeof playgroundToolSchema>;

export const playgroundResponseFormatSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('json_object') }),
  z.object({ type: z.literal('json_schema'), schema: z.record(z.string(), z.unknown()) }),
]);
export type PlaygroundResponseFormat = z.infer<typeof playgroundResponseFormatSchema>;

export const playgroundRequestSchema = z.object({
  model: modelId,
  system: systemText.optional(),
  prompt: prompt.min(1),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
  responseFormat: playgroundResponseFormatSchema.optional(),
  tools: z.array(playgroundToolSchema).max(16).optional(),
});
export type PlaygroundRequest = z.infer<typeof playgroundRequestSchema>;

export type StudioMessageStatus = 'STREAMING' | 'COMPLETE' | 'PARTIAL' | 'ERROR';
export type AttachmentStatus = 'EXTRACTED' | 'NEEDS_OCR' | 'IMAGE' | 'FAILED';

export interface StudioUsageDto {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** 'estimated' when the provider did not report usage. */
  source: 'provider' | 'estimated' | 'unknown';
}

export interface AttachmentDto {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  status: AttachmentStatus;
  createdAt: string;
}

export interface ChatMessageDto {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  reasoning: string | null;
  status: StudioMessageStatus;
  model: string | null;
  demo: boolean;
  usage: StudioUsageDto | null;
  /** USD string; null when the charge of this answer is not known here (see usage reports). */
  charged: string | null;
  errorCode: string | null;
  /** Older messages that were not sent to the model for this answer (context window). */
  omittedMessages: number;
  finishReason: string | null;
  attachments: AttachmentDto[];
  createdAt: string;
}

export interface ConversationDto {
  id: string;
  title: string;
  model: string;
  systemInstructions: string | null;
  createdAt: string;
  lastMessageAt: string;
}

export interface ConversationDetailDto extends ConversationDto {
  messages: ChatMessageDto[];
  /** Uploaded but not yet sent. */
  pendingAttachments: AttachmentDto[];
}

export type StudioModelDto = Pick<
  ModelDto,
  'id' | 'displayName' | 'capabilities' | 'contextWindow' | 'maxOutputTokens' | 'prices' | 'demo'
>;

export interface StudioAllowanceDto {
  planName: string;
  limit: string;
  consumed: string;
  reserved: string;
  remaining: string;
  resetAt: string;
  expiresAt: string;
}

export interface StudioContextDto {
  mode: MuxaiMode;
  /** Chat models this member may use (workspace, member and plan restrictions applied). */
  models: StudioModelDto[];
  allowance: StudioAllowanceDto | null;
  /** Why `allowance` is null. */
  allowanceUnavailable: 'NO_ACTIVE_SUBSCRIPTION' | 'ALLOWANCE_UNAVAILABLE' | null;
}

export type StudioStreamEvent =
  | {
      type: 'started';
      /** All three ids are null for temporary and playground requests. */
      conversationId: string | null;
      userMessageId: string | null;
      messageId: string | null;
      model: string;
      demo: boolean;
      /** Older history messages not sent because they did not fit the model's context window. */
      omittedMessages: number;
    }
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; usage: StudioUsageDto; charged: string | null }
  | { type: 'finish'; reason: string; status: StudioMessageStatus }
  | { type: 'error'; code: string; message: string; details: Record<string, unknown> };
